import { createHash, randomBytes } from 'node:crypto';

export function digest(raw: string) {
  return createHash('sha256').update(raw).digest('hex');
}

export function createCredential(ttl: number, now = new Date()) {
  const raw = randomBytes(32).toString('base64url');
  return { raw, data: { digest: digest(raw), expires_at: new Date(now.getTime() + ttl * 1000) } };
}
