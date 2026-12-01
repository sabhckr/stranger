import { createHmac, timingSafeEqual } from 'node:crypto';

/** Stable, non-reversible identifier for a browser-generated client id. */
export function hashClientId(clientId: string, secret: string): string {
  return createHmac('sha256', secret).update(`client:${clientId}`).digest('hex');
}

/** Stable IP hash, only ever stored inside ban records. */
export function hashIpStable(ip: string, secret: string): string {
  return createHmac('sha256', secret).update(`ip:${ip}`).digest('hex');
}

/** Daily-rotating IP hash for rate limiting and connection caps (keys expire within 24 h). */
export function hashIpDaily(ip: string, secret: string, now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  return createHmac('sha256', secret).update(`ip:${day}:${ip}`).digest('hex').slice(0, 32);
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export interface TurnCredentials {
  username: string;
  credential: string;
  ttl: number;
  expiresAt: number;
}

/**
 * Time-limited TURN credentials as implemented by coturn's `use-auth-secret` / `static-auth-secret`
 * (draft-uberti-behave-turn-rest-00): username = "<unix expiry>:<label>", password = base64(HMAC-SHA1).
 */
export function mintTurnCredentials(
  secret: string,
  ttlSeconds: number,
  label = 'stranger',
  now: number = Date.now(),
): TurnCredentials {
  const expiresAt = Math.floor(now / 1000) + ttlSeconds;
  const username = `${expiresAt}:${label}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential, ttl: ttlSeconds, expiresAt };
}

/**
 * Extract the client IP. X-Forwarded-For is honoured only behind trusted proxies, and only the
 * entries those proxies appended are trusted: proxies append to the header, so everything to the
 * left of the last `trustedHops` entries was supplied by the client and can be forged.
 * `trustedHops` is the number of proxies in front of the server (1 for a single nginx/LB).
 */
export function clientIpFrom(
  headers: Record<string, string | string[] | undefined>,
  socketAddress: string | undefined,
  trustProxy: boolean,
  trustedHops = 1,
): string {
  if (trustProxy && trustedHops > 0) {
    const xff = headers['x-forwarded-for'];
    const entries = (Array.isArray(xff) ? xff.join(',') : (xff ?? ''))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const client = entries[Math.max(0, entries.length - trustedHops)];
    if (client) return client;
  }
  return socketAddress ?? '0.0.0.0';
}
