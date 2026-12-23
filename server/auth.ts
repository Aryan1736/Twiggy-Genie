import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from './generated/prisma/client.ts';
import { argon2id, hash, verify } from 'argon2';
import { parseCookie } from 'cookie';
import type { CookieOptions, Request } from 'express';
import { loginInput, signupInput, type ProfileInput } from '../shared/http.ts';
import type { Config } from './config.ts';
import { withUserWrite } from './commerce/user-transaction.ts';
import { createCredential, digest } from './credentials.ts';
import { ApiError, invalidCredentials, unauthenticated } from './errors.ts';
import { profileData, signupProfileData } from './profiles.ts';

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const hashOptions = { type: argon2id, memoryCost: 19 * 1024, timeCost: 2, parallelism: 1 } as const;
const identitySelect = { user: { select: { id: true, kind: true, email: true, profile: true } } } as const;

function authenticatedUser(credential: Prisma.SessionGetPayload<{ select: typeof identitySelect }> | null) {
  const user = credential?.user;
  if (!user?.profile) throw unauthenticated();
  return { ...user, profile: user.profile };
}

export function createAuth(db: PrismaClient, config: Config) {
  const production = config.NODE_ENV === 'production';
  const cookieName = production ? '__Host-twiggy_session' : 'twiggy_session';
  const cookieOptions: CookieOptions = { httpOnly: true, sameSite: 'lax', secure: production, path: '/' };
  const accountPrincipals = new WeakSet<object>();

  function sessionDigest(req: Request) {
    const value = parseCookie(req.get('cookie') ?? '')[cookieName];
    if (!value || !tokenPattern.test(value)) throw unauthenticated();
    return digest(value);
  }

  async function authenticate(req: Request) {
    const authorization = req.get('authorization');
    if (authorization !== undefined) {
      const user = await verifyBearer(authorization);
      if (user.kind !== 'evaluation') throw unauthenticated();
      return user;
    }
    return authenticateAccount(req);
  }

  async function authenticateAccount(req: Request) {
    const principal = authenticatedUser(await db.session.findUnique({
      where: { digest: sessionDigest(req), expires_at: { gt: new Date() } }, select: identitySelect
    }));
    if (principal.kind !== 'account') throw unauthenticated();
    accountPrincipals.add(principal);
    return principal;
  }

  // Reuse this verifier for MCP. An invalid explicit bearer must never fall back to a cookie.
  async function verifyBearer(authorization: string) {
    const raw = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization)?.[1];
    if (!raw) throw unauthenticated();
    return authenticatedUser(await db.bearerToken.findUnique({
      where: { digest: digest(raw), expires_at: { gt: new Date() } }, select: identitySelect
    }));
  }

  async function authenticateWithCredential(req: Request): Promise<{
    user: ReturnType<typeof authenticatedUser>;
    credential: { kind: 'session' | 'bearer'; digest: string };
  }> {
    const authorization = req.get('authorization');
    if (authorization !== undefined) {
      const raw = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization)?.[1];
      if (!raw) throw unauthenticated();
      const tokenDigest = digest(raw);
      const user = authenticatedUser(await db.bearerToken.findUnique({
        where: { digest: tokenDigest, expires_at: { gt: new Date() } }, select: identitySelect
      }));
      if (user.kind !== 'evaluation') throw unauthenticated();
      return { user, credential: { kind: 'bearer', digest: tokenDigest } };
    }
    const tokenDigest = sessionDigest(req);
    const user = authenticatedUser(await db.session.findUnique({
      where: { digest: tokenDigest, expires_at: { gt: new Date() } }, select: identitySelect
    }));
    if (user.kind !== 'account') throw unauthenticated();
    accountPrincipals.add(user);
    return { user, credential: { kind: 'session', digest: tokenDigest } };
  }

  async function isCredentialActive(credential: { kind: 'session' | 'bearer'; digest: string }, userId: string) {
    const now = new Date();
    if (credential.kind === 'session') {
      const row = await db.session.findUnique({
        where: { digest: credential.digest, expires_at: { gt: now } },
        select: { user_id: true }
      });
      return row?.user_id === userId;
    }
    const row = await db.bearerToken.findUnique({
      where: { digest: credential.digest, expires_at: { gt: now } },
      select: { user_id: true }
    });
    return row?.user_id === userId;
  }

  return {
    authenticate, authenticateAccount, authenticateWithCredential, isCredentialActive, verifyBearer, cookieName, cookieOptions,
    async issueAccountMcp(principal: Awaited<ReturnType<typeof authenticateAccount>>) {
      if (!accountPrincipals.has(principal)) throw unauthenticated();
      const token = createCredential(90);
      const user_id = principal.id;
      await withUserWrite(db, user_id, async tx => {
        await tx.bearerToken.deleteMany({ where: { user_id, expires_at: { lte: new Date() } } });
        if (await tx.bearerToken.count({ where: { user_id } }) >= 4) {
          throw new ApiError(429, 'RATE_LIMITED', 'Too many active Genie connections.');
        }
        await tx.bearerToken.create({ data: { user_id, ...token.data } });
      });
      return {
        token: token.raw,
        revoke: () => db.bearerToken.deleteMany({ where: { user_id, digest: token.data.digest } })
      };
    },
    async signup(body: unknown) {
      const input = signupInput.parse(body);
      const session = createCredential(config.SESSION_TTL_SECONDS);
      const password_hash = await hash(input.password, hashOptions);
      try {
        await db.user.create({ data: {
          kind: 'account', email: input.email, password_hash,
          profile: { create: signupProfileData(input.profile) },
          sessions: { create: session.data }
        }, select: { id: true } });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ApiError(409, 'REGISTRATION_FAILED', 'Unable to register with those credentials.');
        }
        throw error;
      }
      return session.raw;
    },
    async login(body: unknown) {
      const input = loginInput.parse(body);
      const user = await db.user.findUnique({
        where: { email: input.email }, select: { id: true, password_hash: true }
      });
      if (!user?.password_hash) {
        await hash(input.password, hashOptions);
        throw invalidCredentials();
      }
      if (!await verify(user.password_hash, input.password)) throw invalidCredentials();
      const session = createCredential(config.SESSION_TTL_SECONDS);
      await db.session.create({ data: { ...session.data, user_id: user.id } });
      return session.raw;
    },
    async demo() {
      const now = new Date();
      const maxActiveDemoAccounts = 200;
      const demoEmailFilter = { startsWith: 'demo-', endsWith: '@demo.twiggy.local' };
      const demoSessionTtl = Math.min(config.SESSION_TTL_SECONDS, 86_400);
      await db.session.deleteMany({
        where: { expires_at: { lte: now }, user: { kind: 'account', email: demoEmailFilter } }
      });
      const activeDemoCount = await db.user.count({
        where: { kind: 'account', email: demoEmailFilter, sessions: { some: { expires_at: { gt: now } } } }
      });
      if (activeDemoCount >= maxActiveDemoAccounts) {
        throw new ApiError(429, 'RATE_LIMITED', 'Too many active demo sessions right now. Try again later.');
      }
      const session = createCredential(demoSessionTtl);
      const email = `demo-${randomUUID()}@demo.twiggy.local`;
      const password_hash = await hash(randomBytes(32).toString('base64url'), hashOptions);
      await db.user.create({ data: {
        kind: 'account', email, password_hash,
        profile: { create: signupProfileData({ city: 'Bengaluru', diet: 'nonveg', allergens: [] }) },
        sessions: { create: session.data }
      }, select: { id: true } });
      return session.raw;
    },
    async logout(req: Request) {
      await db.session.deleteMany({ where: { digest: sessionDigest(req) } });
    },
    async issueEvalToken(input: ProfileInput) {
      const token = createCredential(config.EVAL_TOKEN_TTL_SECONDS);
      await db.user.create({ data: {
        kind: 'evaluation', profile: { create: profileData(input) },
        bearer_tokens: { create: token.data }
      }, select: { id: true } });
      return token.raw;
    }
  };
}
