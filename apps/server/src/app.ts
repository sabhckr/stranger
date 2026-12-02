import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import { createRedis } from './redis/client.js';
import { createPool } from './db/pool.js';
import { Matchmaker } from './matchmaking/matchmaker.js';
import { Relay } from './session/relay.js';
import { Presence } from './session/presence.js';
import { BanService } from './safety/bans.js';
import { BlockService } from './safety/blocks.js';
import { ReportService } from './safety/reports.js';
import { ModerationService } from './safety/moderation.js';
import { Gateway } from './ws/gateway.js';
import { registerRoutes } from './http/routes.js';
import { registerStatic } from './http/static.js';

export interface App {
  fastify: FastifyInstance;
  gateway: Gateway;
  redis: Redis;
  pool: pg.Pool;
  matchmaker: Matchmaker;
  bans: BanService;
  blocks: BlockService;
  reports: ReportService;
  /** Bound port after start(). */
  port: number;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export async function buildApp(config: Config, log: Logger): Promise<App> {
  const redis = createRedis(config.REDIS_URL, `${config.NODE_ID}:main`);
  const sub = createRedis(config.REDIS_URL, `${config.NODE_ID}:sub`);
  // ioredis reconnects on its own; log outages instead of printing "Unhandled error event".
  for (const [name, client] of [
    ['redis', redis],
    ['redis-sub', sub],
  ] as const) {
    client.on('error', (err: Error) =>
      log.warn({ err: err.message, client: name }, 'redis connection error'),
    );
    client.on('reconnecting', () => log.info({ client: name }, 'redis reconnecting'));
  }
  const pool = createPool(config.DATABASE_URL);

  const matchmaker = new Matchmaker(redis, {
    fallbackMs: config.MATCH_FALLBACK_MS,
    rematchGraceMs: config.MATCH_REMATCH_GRACE_MS,
  });
  const bans = new BanService(pool, redis);
  const blocks = new BlockService(pool, redis);
  const reports = new ReportService(pool);
  const moderation = new ModerationService(
    reports,
    bans,
    {
      autobanThreshold: config.REPORT_AUTOBAN_THRESHOLD,
      autobanWindowHours: config.REPORT_AUTOBAN_WINDOW_HOURS,
      autobanDurationHours: config.AUTOBAN_DURATION_HOURS,
    },
    log,
  );

  // Gateway and relay reference each other; wire via late-bound handlers.
  // eslint-disable-next-line prefer-const -- assigned after the relay that needs it is built
  let gateway: Gateway;
  const relay = new Relay(
    redis,
    sub,
    config.NODE_ID,
    {
      onEvent: (e) => gateway.onRelayEvent(e),
      onMatch: (e) => gateway.onMatch(e),
      onBan: (e) => gateway.onBan(e),
    },
    log,
  );
  const presence = new Presence(redis, config.NODE_ID, () => gateway.localCount());
  gateway = new Gateway({
    config,
    log,
    redis,
    matchmaker,
    relay,
    presence,
    bans,
    blocks,
    moderation,
  });

  const fastify = Fastify({
    loggerInstance: log.child({ component: 'http' }) as unknown as FastifyBaseLogger,
    // Trust only the configured number of proxy hops (not `true`, which takes the left-most,
    // client-supplied X-Forwarded-For entry) so req.ip matches clientIpFrom() in the gateway.
    trustProxy: config.TRUST_PROXY
      ? (_addr: string, hop: number) => hop < config.TRUST_PROXY_HOPS
      : false,
    disableRequestLogging: config.isProduction,
    bodyLimit: 64 * 1024,
  });
  // The API alone needs no CSP; when it also serves the SPA it applies the same policy as infra/nginx.
  const contentSecurityPolicy = config.STATIC_DIR
    ? {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          mediaSrc: ["'self'", 'blob:', 'mediastream:'],
          connectSrc: ["'self'", 'wss:', 'ws:'],
          fontSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          upgradeInsecureRequests: null,
        },
      }
    : false;
  await fastify.register(helmet, {
    contentSecurityPolicy,
    crossOriginResourcePolicy: { policy: 'same-site' },
  });
  await fastify.register(cors, { origin: config.PUBLIC_ORIGINS, credentials: false });
  await fastify.register(rateLimit, { max: 120, timeWindow: '1 minute', redis });
  await registerRoutes(fastify, {
    config,
    redis,
    pool,
    matchmaker,
    presence,
    bans,
    reports,
    relay,
  });
  if (config.STATIC_DIR) {
    const root = await registerStatic(fastify, config.STATIC_DIR);
    log.info({ root }, 'serving static web app');
  }

  const app: App = {
    fastify,
    gateway,
    redis,
    pool,
    matchmaker,
    bans,
    blocks,
    reports,
    port: 0,
    async start() {
      await relay.start();
      gateway.attach(fastify.server, '/ws');
      await fastify.listen({ host: config.HOST, port: config.PORT });
      const address = fastify.server.address();
      app.port = typeof address === 'object' && address ? address.port : config.PORT;
      presence.start();
      gateway.start();
      log.info(
        { host: config.HOST, port: app.port, node: config.NODE_ID },
        'STRANGER server listening',
      );
    },
    async stop() {
      await gateway.stop();
      await presence.stop();
      await relay.stop();
      await fastify.close();
      await Promise.allSettled([redis.quit(), sub.quit(), pool.end()]);
    },
  };
  return app;
}
