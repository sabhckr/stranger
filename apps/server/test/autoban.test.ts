import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { hashIpStable } from '../src/identity.js';
import { baseTestEnv } from './env.js';
import { TestClient, resetState, startTestApp } from './helpers.js';

/**
 * The automatic ban fires after REPORT_AUTOBAN_THRESHOLD "distinct reporters". A reporter identity
 * is a client-chosen UUID, so one person can mint as many as they like from a single connection
 * source; those must not count as independent reports.
 */
describe('automatic ban needs independent reporters', () => {
  let app: App;
  beforeAll(async () => {
    app = await startTestApp({
      REPORT_AUTOBAN_THRESHOLD: '3',
      NODE_ID: 'node-autoban',
      // Each test client connects directly, so its X-Forwarded-For value plays the address the
      // trusted proxy would have appended.
      TRUST_PROXY: 'true',
      MAX_CONNECTIONS_PER_IP: '20',
    });
  });
  afterAll(async () => {
    await resetState(app.redis, app.pool);
    await app.stop();
  });
  beforeEach(async () => {
    await resetState(app.redis, app.pool);
  });

  /** Victim meets one reporter after another (pressing Next each time) and is reported by each. */
  async function reportedBy(reporterIps: string[]) {
    const victim = await TestClient.connect(app.port, {
      headers: { 'x-forwarded-for': '192.0.2.10' },
    });
    await victim.hello();
    for (const [i, ip] of reporterIps.entries()) {
      const r = await TestClient.connect(app.port, { headers: { 'x-forwarded-for': ip } });
      await r.hello(); // a fresh random clientId every time
      await r.find('text');
      victim.send(i === 0 ? { type: 'find', mode: 'text', interests: [] } : { type: 'next' });
      await Promise.all([victim.waitFor('matched'), r.waitFor('matched')]);
      r.send({ type: 'report', reason: 'harassment' });
      await r.waitFor('report_ack');
      r.send({ type: 'stop' });
      await r.waitFor('idle');
      if (i < reporterIps.length - 1) await victim.waitFor('partner_left');
      r.close();
    }
    return victim;
  }

  it('does not auto-ban on reports from many identities behind one address', async () => {
    const victim = await reportedBy(['198.51.100.7', '198.51.100.7', '198.51.100.7']);
    await victim.expectNo('banned', 800);
    const reports = await app.pool.query('SELECT count(*)::int AS n FROM reports');
    expect(reports.rows[0].n).toBe(3); // every report is still kept for moderators
    // Each report keeps the reporter's stable (non-rotating) address hash; the privacy policy
    // must say so (it used to claim a stable hash exists only inside ban records).
    const ipHashes = await app.pool.query('SELECT DISTINCT reporter_ip_hash FROM reports');
    expect(ipHashes.rows).toEqual([
      { reporter_ip_hash: hashIpStable('198.51.100.7', baseTestEnv.IDENTITY_SECRET!) },
    ]);
    const bans = await app.pool.query('SELECT count(*)::int AS n FROM bans');
    expect(bans.rows[0].n).toBe(0);
    victim.close();
  });

  it('still auto-bans on reports from distinct addresses', async () => {
    const victim = await reportedBy(['198.51.100.1', '198.51.100.2', '198.51.100.3']);
    const banned = await victim.waitFor('banned');
    expect(banned.expiresAt).toBeGreaterThan(Date.now());
  });
});
