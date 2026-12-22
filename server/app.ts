import { randomUUID } from 'node:crypto';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import type { PrismaClient } from './generated/prisma/client.ts';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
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

export function createApp(db: PrismaClient, config: Config, log = console.info, clock: Clock = systemClock,
  genieOptions: Parameters<typeof createGenie>[2] = {}, orderEventsOptions: OrderEventsOptions = {}) {
  const app = express();
  const auth = createAuth(db, config);
  const orderEvents = createOrderEvents(db, auth, clock, orderEventsOptions);
  app.locals.closeOrderStreams = orderEvents.closeAll;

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

  app.get('/health', async (_req, res) => {
    try {
      await Promise.all([
        db.restaurant.findFirst({ select: { id: true } }),
        db.cart.findFirst({ select: { id: true } }),
        db.order.findFirst({ select: { id: true } })
      ]);
      res.json({ status: 'ok' });
    } catch {
      res.status(503).json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Database unavailable.' } });
    }
  });

  app.post('/api/auth/signup', loginLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    sendSession(res, await auth.signup(req.body), 201);
  });
  app.post('/api/auth/login', loginLimit, protectBrowserWrite, jsonOnly, json, async (req, res) => {
    sendSession(res, await auth.login(req.body), 204);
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
    res.json(await viewCart(db, id));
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
  app.use(() => { throw new ApiError(404, 'NOT_FOUND', 'Route not found.'); });
  app.use(errorHandler);
  return app;
}
