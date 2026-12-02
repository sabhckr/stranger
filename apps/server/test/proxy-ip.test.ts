import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CloseCode } from '@stranger/protocol';
import type { App } from '../src/app.js';
import { hashIpStable } from '../src/identity.js';
import { TestClient, resetState, startTestApp } from './helpers.js';

/**
 * Behind nginx (`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`) or any proxy that
 * appends, the server receives `X-Forwarded-For: <whatever the client sent>, <real client IP>`.
 * Only the entry added by the trusted proxy (the right-most one for a single hop) may be used.
 */
const REAL_CLIENT_IP = '203.0.113.7';
const viaProxy = (spoofed: string) => ({
  'x-forwarded-for': `${spoofed}, ${REAL_CLIENT_IP}`,
});

describe('client IP behind a trusted proxy', () => {
  let app: App;
  let base: string;
  beforeAll(async () => {
    app = await startTestApp({
      TRUST_PROXY: 'true',
      MAX_CONNECTIONS_PER_IP: '2',
      NODE_ID: 'node-proxy',
      IDENTITY_SECRET: 'proxy-test-secret-0123456789abcdef',
    });
    base = `http://127.0.0.1:${app.port}`;
  });
  afterAll(async () => {
    await resetState(app.redis, app.pool);
    await app.stop();
  });
  beforeEach(async () => {
    await resetState(app.redis, app.pool);
  });

  it('a client-supplied X-Forwarded-For entry does not bypass the per-IP connection cap', async () => {
    const c1 = await TestClient.connect(app.port, { headers: viaProxy('198.51.100.1') });
    const c2 = await TestClient.connect(app.port, { headers: viaProxy('198.51.100.2') });
    const c3 = await TestClient.connect(app.port, { headers: viaProxy('198.51.100.3') });
    expect((await c3.waitFor('error')).code).toBe('too_many_connections');
    expect((await c3.closed).code).toBe(CloseCode.TOO_MANY_CONNECTIONS);
    c1.close();
    c2.close();
  });

  it('a client-supplied X-Forwarded-For entry does not bypass an IP ban', async () => {
    await app.bans.ban({
      type: 'ip',
      hash: hashIpStable(REAL_CLIENT_IP, 'proxy-test-secret-0123456789abcdef'),
      reason: 'test ban',
      source: 'admin',
      durationHours: 1,
    });
    const c = await TestClient.connect(app.port, { headers: viaProxy('198.51.100.9') });
    expect((await c.waitFor('banned')).reason).toBe('test ban');
    expect((await c.closed).code).toBe(CloseCode.BANNED);
  });

  it('a client-supplied X-Forwarded-For entry does not bypass the HTTP rate limit', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 125; i++) {
      const res = await fetch(`${base}/healthz`, { headers: viaProxy(`198.51.100.${i}`) });
      statuses.push(res.status);
    }
    expect(statuses).toContain(429);
  });

  it('cannot be used to exhaust another address’s connection slots', async () => {
    // An attacker naming the victim's address in the header must be counted as the attacker.
    const victimIp = '192.0.2.50';
    const a1 = await TestClient.connect(app.port, { headers: viaProxy(victimIp) });
    const a2 = await TestClient.connect(app.port, { headers: viaProxy(victimIp) });
    const victim = await TestClient.connect(app.port, {
      headers: { 'x-forwarded-for': victimIp },
    });
    await victim.hello();
    victim.close();
    a1.close();
    a2.close();
  });
});
