import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { Prisma, type PrismaClient } from './generated/prisma/client.ts';
import { databaseSchema } from './db.ts';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { z } from 'zod';
import { evalInput, profilePatch } from '../shared/http.ts';
import { createAuth } from './auth.ts';
import { addItem, clearCart, setItemQuantity, viewCart } from './commerce/cart.ts';
import { getMenu, searchRestaurants } from './commerce/catalogue.ts';
import { placeOrder, previewOrder } from './commerce/checkout.ts';
import { systemClock, type Clock } from './commerce/lifecycle.ts';
import { cancelOrder, trackOrder } from './commerce/orders.ts';
import { createOrderEvents, type OrderEventsOptions } from './commerce/order-events.ts';
import type { Config } from './config.ts';
import { ApiError, errorHandler } from './errors.ts';
import { createChatApi } from './genie/chat.ts';
import { createGenie } from './genie/service.ts';
import { createTools } from './mcp/tools.ts';
import { authenticateMcp, handleMcp } from './mcp/transport.ts';
import { createGroupBasketService } from './group/basket.ts';
import { createGroupCheckoutService } from './group/checkout.ts';
import { createGroupEvents, type GroupEventsOptions } from './group/events.ts';
import { getGroupMenu } from './group/menu.ts';
import { createGroupService, defaultGroupLimits, type GroupLimits } from './group/service.ts';
import { profileDto, updateProfile } from './profiles.ts';

function jsonOnly(req: Request, _res: Response, next: NextFunction) {
  if (!req.is('application/json')) throw new ApiError(415, 'INVALID_INPUT', 'Expected application/json.');
  next();
}

function limitRequests(limit: number) {
  return rateLimit({
    windowMs: 15 * 60 * 1000, limit, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: () => { throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Try again later.'); }
  });
}

const hashedAssetPattern = /^.+-[A-Za-z0-9_-]{8}\.(?:js|mjs|css)$/i;
const spaRoutes = new Set(['/', '/groups/join', '/groups/join/']);
const spaExcludedPrefixes = ['/api', '/mcp', '/health', '/assets'];

export function resolveWebDistDir(): string | null {
  const candidates = [
    path.resolve(import.meta.dirname, '../web/dist'),
    path.resolve(import.meta.dirname, '../../web/dist')
  ];
  return candidates.find(dir => existsSync(path.join(dir, 'index.html'))) ?? null;
}

function mountProductionFrontend(app: express.Express, webDistDir: string) {
  const rootDir = path.resolve(webDistDir);
  const assetsDir = path.join(rootDir, 'assets');
  const indexHtml = path.join(rootDir, 'index.html');
  app.use(express.static(rootDir, {
    index: false,
    fallthrough: true,
    dotfiles: 'ignore',
    setHeaders(res, filePath) {
      const resolved = path.resolve(filePath);
      if (resolved === indexHtml) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (path.dirname(resolved) === assetsDir && hashedAssetPattern.test(path.basename(resolved))) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    }
  }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (spaExcludedPrefixes.some(prefix => req.path === prefix || req.path.startsWith(prefix + '/'))) return next();
    if (!spaRoutes.has(req.path)) return next();
    if (!req.accepts('html')) return next();
    res.set('Cache-Control', 'no-cache');
    res.sendFile(indexHtml, error => {
      if (error) next(error);
    });
  });
}

export function createApp(db: PrismaClient, config: Config, log = console.info, clock: Clock = systemClock,
  genieOptions: Parameters<typeof createGenie>[2] = {}, orderEventsOptions: OrderEventsOptions = {},
  groupLimits: GroupLimits = defaultGroupLimits, groupEventsOptions: GroupEventsOptions = {},
  frontendOptions?: { webDistDir?: string | null }) {
  const app = express();
  const auth = createAuth(db, config);
  const orderEvents = createOrderEvents(db, auth, clock, orderEventsOptions);
  const groups = createGroupService(db, clock, groupLimits);
  const groupBasket = createGroupBasketService(db, clock);
  const groupCheckout = createGroupCheckoutService(db, clock);
  const groupEvents = createGroupEvents(db, auth, clock, groupEventsOptions);
  app.locals.closeOrderStreams = orderEvents.closeAll;
  app.locals.closeGroupStreams = groupEvents.closeAll;
  let draining = false;

  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY_HOPS || false);
  app.use((_req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.set('X-Request-Id', requestId);
    const start = performance.now();
    res.once('finish', () => log(JSON.stringify({
      event: 'request', request_id: requestId, status: res.statusCode,
      duration_ms: Math.round(performance.now() - start)
    })));
    next();
  });
  app.use(helmet());
  app.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const json = express.json({ limit: '16kb', inflate: false });
  const loginLimit = limitRequests(20);
  const demoLimit = limitRequests(10);
  const evalLimit = limitRequests(config.EVAL_RATE_LIMIT);
  const mcpHosts = [new URL(config.APP_ORIGIN).hostname];
  const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];
  const publicMcpHost = hostHeaderValidation(mcpHosts);
  const localMcpHost = hostHeaderValidation([...mcpHosts, ...loopbackHosts]);

  function protectBrowserWrite(req: Request, _res: Response, next: NextFunction) {
    const origin = req.get('origin');
    if (req.get('x-twiggy-csrf') !== '1' || (origin !== undefined && origin !== config.APP_ORIGIN)) {
      throw new ApiError(403, 'CSRF_REJECTED', 'Request origin could not be verified.');
    }
    next();
  }

  function sendSession(res: Response, value: string, status: number) {
    res.cookie(auth.cookieName, value, { ...auth.cookieOptions, maxAge: config.SESSION_TTL_SECONDS * 1000 });
    res.status(status).end();
  }

  function protectAuthenticatedWrite(req: Request, res: Response, next: NextFunction) {
    if (req.get('authorization') === undefined) return protectBrowserWrite(req, res, next);
    next();
  }

  app.get('/live', (_req, res) => {
    if (draining) {
      res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable.' } });
      return;
    }
    res.json({ status: 'ok' });
  });

  app.get('/health', async (_req, res) => {
    try {
      if (!draining) {
        const schema = databaseSchema(db);
        const catalogue = Prisma.raw('"' + schema.replaceAll('"', '""') + '"');
        const [result] = await db.$queryRaw<{ ready: boolean }[]>`
          SELECT EXISTS (
            SELECT 1 FROM ${catalogue}."Restaurant" r
            JOIN ${catalogue}."Dish" d ON d.restaurant_id = r.id
            WHERE r.is_open
          ) AND NOT EXISTS (
            SELECT 1 FROM unnest(ARRAY[${Prisma.join(Object.values(Prisma.ModelName))}]::text[]) AS model(name)
            WHERE to_regclass(format('%I.%I', ${schema}::text, model.name)) IS NULL
          ) AS ready`;
        if (result?.ready && !draining) {
          res.json({ status: 'ok' });
          return;
        }
      }
    } catch {
      // Use the same public response for an unavailable database or an incomplete schema.
    }
    res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable.' } });
  });

  app.post('/api/auth/signup', loginLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    sendSession(res, await auth.signup(req.body), 201);
  });
  app.post('/api/auth/login', loginLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    sendSession(res, await auth.login(req.body), 204);
  });
  app.post('/api/auth/demo', demoLimit, loginLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    z.strictObject({}).parse(req.body);
    sendSession(res, await auth.demo(), 201);
  });
  app.post('/api/auth/logout', protectBrowserWrite, async (req, res) => {
    await auth.logout(req);
    res.clearCookie(auth.cookieName, auth.cookieOptions).status(204).end();
  });
  app.post('/api/eval/token', evalLimit, jsonOnly, json, async (req, res) => {
    const token = await auth.issueEvalToken(evalInput.parse(req.body));
    res.json({ token });
  });
  const chat = createChatApi(createGenie(db, config, { clock, ...genieOptions }), protectBrowserWrite, jsonOnly, json);
  app.locals.drainChat = chat.drain;
  app.locals.drain = () => {
    draining = true;
    orderEvents.drain();
    groupEvents.drain();
    return chat.drain();
  };
  app.use('/api/genie', limitRequests(240), chat.router);
  app.route('/mcp')
    .all(limitRequests(1200), (req, res, next) => {
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
      if (config.NODE_ENV !== 'production') return localMcpHost(req, res, next);
      const hostname = URL.parse('http://' + req.headers.host)?.hostname;
      if (local && hostname && loopbackHosts.includes(hostname) && !mcpHosts.includes(hostname)) {
        res.locals.accountMcpOnly = true;
        return localMcpHost(req, res, next);
      }
      return publicMcpHost(req, res, next);
    }, authenticateMcp(auth.verifyBearer, config.APP_ORIGIN))
    .post(jsonOnly, json, handleMcp(createTools(db, clock)))
    .all((_req, res) => { res.set('Allow', 'POST').status(405).end(); });
  app.get('/api/me', async (req, res) => {
    const user = await auth.authenticate(req);
    res.json({ id: user.id, kind: user.kind, ...(user.email ? { email: user.email } : {}), profile: profileDto(user.profile) });
  });
  app.patch('/api/me/profile', protectAuthenticatedWrite, jsonOnly, json, async (req, res) => {
    const user = await auth.authenticate(req);
    res.json({ profile: profileDto(await updateProfile(db, user.id, profilePatch.parse(req.body))) });
  });
  app.get('/api/restaurants', async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await searchRestaurants(db, id, req.query));
  });
  app.get('/api/restaurants/:id/menu', async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await getMenu(db, id, req.params.id, req.query));
  });
  app.get('/api/cart', async (req, res) => {
    const { id } = await auth.authenticate(req);
    const cart = await viewCart(db, id);
    if (!cart.restaurant_id) {
      res.json(cart);
      return;
    }
    const restaurant = await db.restaurant.findUnique({ where: { id: cart.restaurant_id }, select: { name: true } });
    res.json(restaurant ? { ...cart, restaurant_name: restaurant.name } : cart);
  });
  app.post('/api/cart/items', protectAuthenticatedWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await addItem(db, id, req.body));
  });
  app.patch('/api/cart/items/:dishId', protectAuthenticatedWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await setItemQuantity(db, id, req.params.dishId, req.body));
  });
  app.delete('/api/cart/items/:dishId', protectAuthenticatedWrite, async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await setItemQuantity(db, id, req.params.dishId, { quantity: 0 }));
  });
  app.delete('/api/cart', protectAuthenticatedWrite, async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await clearCart(db, id));
  });
  app.post('/api/cart/preview', protectAuthenticatedWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await previewOrder(db, id, req.body, clock));
  });
  app.post('/api/orders', protectAuthenticatedWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticate(req);
    const result = await placeOrder(db, id, req.body, clock);
    res.status(result.status === 'CONFIRMATION_REQUIRED' ? 202 : 201).json(result);
  });
  app.get('/api/orders/:id', async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await trackOrder(db, id, req.params.id, clock));
  });
  app.get('/api/orders/:id/events', async (req, res) => {
    await orderEvents.handler(req, res, config.APP_ORIGIN);
  });
  app.post('/api/orders/:id/cancel', protectAuthenticatedWrite, async (req, res) => {
    const { id } = await auth.authenticate(req);
    res.json(await cancelOrder(db, id, req.params.id, clock));
  });
  // Group ordering (P13-A): real account sessions only, CSRF + Origin enforced on all writes.
  const groupLimit = limitRequests(240);
  app.post('/api/groups', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.status(201).json(await groups.createGroup(id, req.body));
  });
  app.get('/api/groups', groupLimit, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groups.listGroups(id, req.query));
  });
  app.post('/api/groups/join', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groups.joinGroup(id, req.body));
  });
  app.get('/api/groups/:id', groupLimit, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groups.getGroup(id, req.params.id));
  });
  app.post('/api/groups/:id/invitations', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.status(201).json(await groups.issueInvitation(id, req.params.id, req.body));
  });
  app.post('/api/groups/:id/invitations/revoke', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groups.revokeInvitations(id, req.params.id, req.body));
  });
  app.post('/api/groups/:id/leave', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groups.leaveGroup(id, req.params.id, req.body));
  });
  app.post('/api/groups/:id/members/:memberId/remove', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groups.removeMember(id, req.params.id, req.params.memberId, req.body));
  });
  app.post('/api/groups/:id/cancel', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groups.cancelGroup(id, req.params.id, req.body));
  });
  app.get('/api/groups/:id/basket', groupLimit, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groupBasket.getBasket(id, req.params.id));
  });
  app.get('/api/groups/:id/menu', groupLimit, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await getGroupMenu(db, id, req.params.id));
  });
  app.post('/api/groups/:id/basket/items', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groupBasket.addItem(id, req.params.id, req.body));
  });
  app.patch('/api/groups/:id/basket/items/:dishId', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groupBasket.setItemQuantity(id, req.params.id, req.params.dishId, req.body));
  });
  app.delete('/api/groups/:id/basket/items/:dishId', groupLimit, protectBrowserWrite, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groupBasket.removeItem(id, req.params.id, req.params.dishId, req.query));
  });
  app.post('/api/groups/:id/basket/clear', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groupBasket.clearOwnItems(id, req.params.id, req.body));
  });
  app.post('/api/groups/:id/preview', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groupCheckout.previewGroupOrder(id, req.params.id, req.body));
  });
  app.post('/api/groups/:id/checkout', groupLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    const result = await groupCheckout.placeGroupOrder(id, req.params.id, req.body);
    res.status('status' in result && result.status === 'CONFIRMATION_REQUIRED' ? 202 : 201).json(result);
  });
  app.get('/api/groups/:id/order', groupLimit, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groupCheckout.getGroupOrder(id, req.params.id));
  });
  app.post('/api/groups/:id/order/cancel', groupLimit, protectBrowserWrite, async (req, res) => {
    const { id } = await auth.authenticateAccount(req);
    res.json(await groupCheckout.cancelGroupOrder(id, req.params.id));
  });
  app.get('/api/groups/:id/events', async (req, res) => {
    await groupEvents.handler(req, res, config.APP_ORIGIN);
  });
  const webDistDir = frontendOptions?.webDistDir !== undefined
    ? frontendOptions.webDistDir
    : (config.NODE_ENV === 'production' ? resolveWebDistDir() : null);
  if (webDistDir) mountProductionFrontend(app, webDistDir);
  app.use(() => { throw new ApiError(404, 'NOT_FOUND', 'Route not found.'); });
  app.use(errorHandler);
  return app;
}
