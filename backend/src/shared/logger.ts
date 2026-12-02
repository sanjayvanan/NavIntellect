import pino from 'pino';
import { config } from '../config.js';

/** Access tokens must not reach the logs: older clients pass theirs as /ws?token=... */
export const redactUrl = (url: string) => url.replace(/([?&]token=)[^&#]*/gi, '$1[redacted]');

export const logger = pino({
  serializers: {
    req: (req: { method?: string; url?: string; host?: string; ip?: string }) => ({
      method: req.method, url: req.url && redactUrl(req.url), host: req.host, remoteAddress: req.ip,
    }),
  },
  level: config.LOG_LEVEL,
  ...(config.NODE_ENV !== 'production' && process.stdout.isTTY
    ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' } } }
    : {}),
});
