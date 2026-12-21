import { randomUUID } from 'node:crypto';
import type { PrismaClient } from './generated/prisma/client.ts';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { evalInput, profilePatch, restaurantId } from '../shared/http.ts';
import { createAuth } from './auth.ts';
import type { Config } from './config.ts';
import { blockReason, etaMinutes, restaurantForAgent } from './domain/policy.ts';
import { ApiError, errorHandler } from './errors.ts';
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

export function createApp(db: PrismaClient, config: Config, log = console.info) {
  const app = express();
  const auth = createAuth(db, config);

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

  app.get('/health', async (_req, res) => {
    try {
      await db.restaurant.findFirst({ select: { id: true } });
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
  app.get('/api/me', async (req, res) => {
    const user = await auth.authenticate(req);
    res.json({ id: user.id, kind: user.kind, ...(user.email ? { email: user.email } : {}), profile: profileDto(user.profile) });
  });
  app.patch('/api/me/profile', (req, res, next) => {
    if (req.get('authorization') === undefined) return protectBrowserWrite(req, res, next);
    next();
  }, jsonOnly, json, async (req, res) => {
    const user = await auth.authenticate(req);
    res.json({ profile: profileDto(await updateProfile(db, user.id, profilePatch.parse(req.body))) });
  });
  app.get('/api/restaurants/:id/menu', async (req, res) => {
    const { profile } = await auth.authenticate(req);
    const restaurant = await db.restaurant.findUnique({
      where: { id: restaurantId.parse(req.params.id) },
      include: { dishes: { orderBy: { id: 'asc' } } }
    });
    if (!restaurant) throw new ApiError(404, 'NOT_FOUND', 'Restaurant not found.');
    if (restaurant.city !== profile.city) throw new ApiError(422, 'OUTSIDE_CITY', 'Restaurant is outside your city.');
    if (!restaurant.is_open) throw new ApiError(409, 'CLOSED', 'Restaurant is closed.');
    const policyProfile = profileDto(profile);
    const dishes = restaurant.dishes.filter(dish =>
      !blockReason(policyProfile, restaurant, dish) && (profile.budget === null || dish.price <= profile.budget)
    ).map(dish => {
      const { id, restaurant_id, name, veg_type, jain_friendly, allergens, price, prep_minutes, rating, spice_level } = dish;
      return { id, restaurant_id, name, veg_type, jain_friendly, allergens, price,
        prep_minutes, rating, spice_level, eta_minutes: etaMinutes(restaurant, profile, prep_minutes) };
    });
    res.json({ restaurant: restaurantForAgent(restaurant), dishes });
  });
  app.use(() => { throw new ApiError(404, 'NOT_FOUND', 'Route not found.'); });
  app.use(errorHandler);
  return app;
}
