import {
  invitationToken,
} from '../../../shared/group.ts';

/**
 * Extracts a 256-bit base64url invitation token from a `/groups/join#<token>` URL
 * or hash fragment. Returns null if the path or token format is invalid.
 */
export function parseInvitationFragment(pathname: string, hash: string): string | null {
  if (pathname !== '/groups/join' && pathname !== '/groups/join/') {
    return null;
  }
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const parsed = invitationToken.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Builds the shareable fragment-based invitation URL using the current origin.
 */
export function buildInvitationUrl(origin: string, sharePath: string): string {
  return `${origin}${sharePath}`;
}
