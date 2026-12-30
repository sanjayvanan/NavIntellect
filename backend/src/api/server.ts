import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import type { Redis } from 'ioredis';
import { config } from '../config.js';
import { logger } from '../shared/logger.js';
import { attachUser } from './auth/guard.js';
import { errorHandler } from './errors.js';
import type { ModelClient } from '../ai/copilot.js';
import { geminiEmbedder } from '../ai/gemini.js';
import type { Embedder } from '../ai/knowledge.js';
import { knowledgeRoutes } from './routes/knowledge.js';
import { aiRoutes } from './routes/ai.js';
import { alertRoutes } from './routes/alerts.js';
import { authRoutes } from './routes/auth.js';
import { preferenceRoutes } from './routes/preferences.js';
import { annotationRoutes } from './routes/annotations.js';
import { healthRoutes } from './routes/health.js';
import { shipRoutes } from './routes/ships.js';
import { userRoutes } from './routes/users.js';
import { vesselRoutes } from './routes/vessels.js';
import { watchRoutes } from './routes/watch.js';
import { adminRoutes } from './routes/admin.js';
import { zoneRoutes } from './routes/zones.js';
import { HitCounter, rateLimitRedis, rateLimitStore } from './rateLimit.js';
import { ShipCache } from './shipCache.js';
import type { IngestSupervisor } from './ingestSupervisor.js';
import { fleetRoutes } from './routes/fleet.js';
import { wsRoutes } from './ws.js';

/** `aiModel` and `embedder` replace Gemini (tests); embedder null = keyword-only knowledge search. */
/** `ingest`: lets admins start the ingestor from the dashboard (bin/api.ts passes it; tests do not). */
export async function buildServer(deps: { redis: Redis; subscriber: Redis; aiModel?: ModelClient; embedder?: Embedder | null; ingest?: IngestSupervisor }) {
  const hops = config.TRUST_PROXY;
  const app = Fastify({
    loggerInstance: logger,
    trustProxy: typeof hops === 'number' ? (_address, hop) => hop < hops : hops,
    bodyLimit: 2 * 1024 * 1024, // zones can carry large polygons
  });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: config.CORS_ORIGIN.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    maxAge: 7200, // the map sends Authorization: don't ask permission again for every pan
    allowedHeaders: ['Content-Type', 'Authorization'],
  });
  await app.register(compress, { threshold: 1024 });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  // Before the rate limiter, which counts per signed-in user (people in one office share an address).
  app.decorateRequest('user', null);
  app.addHook('onRequest', attachUser);
  const limitRedis = rateLimitRedis(deps.redis);
  app.addHook('onClose', async () => limitRedis.disconnect());
  const hits = new HitCounter(limitRedis);
  await app.register(rateLimit, {
    max: 600,
    timeWindow: '1 minute',
    store: rateLimitStore(hits),
    keyGenerator: (req) => (req.user ? `u:${req.user.id}` : `ip:${req.ip}`),
  });
  app.setErrorHandler(errorHandler);

  await app.register(healthRoutes, { redis: deps.redis });
  const shipCache = new ShipCache();
  await shipCache.start(deps.subscriber);
  app.addHook('onClose', async () => shipCache.stop());
  await app.register(shipRoutes, { cache: shipCache });
  await app.register(vesselRoutes);
  await app.register(zoneRoutes);
  await app.register(alertRoutes);
  await app.register(watchRoutes, { redis: deps.redis });
  await app.register(adminRoutes, { redis: deps.redis, ingest: deps.ingest });
  await app.register(authRoutes, { hits });
  await app.register(userRoutes);
  await app.register(preferenceRoutes);
  await app.register(fleetRoutes);
  await app.register(annotationRoutes);
  await app.register(aiRoutes, { redis: deps.redis, model: deps.aiModel });
  await app.register(knowledgeRoutes, { redis: deps.redis, embedder: knowledgeEmbedder(deps.embedder) });
  await app.register(wsRoutes, { subscriber: deps.subscriber });

  return app;
}

/** The embedder for the knowledge base: the one given, else Gemini's when a key is set, else none. */
export function knowledgeEmbedder(given?: Embedder | null): Embedder | null {
  if (given !== undefined) return given;
  return config.GEMINI_API_KEY ? geminiEmbedder(config.GEMINI_API_KEY, config.GEMINI_EMBED_MODEL) : null;
}
