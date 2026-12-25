import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { Request, RequestHandler } from 'express';

/**
 * The limits stop a client that sends requests in a loop from taking the whole BFF. They are not
 * meant to slow anyone down: with the chart's CPU limit, a BFF pod handles about 15,000 small
 * requests a minute.
 *
 * They are high because the users of a project can share one address, when the dashboard's proxy
 * hides theirs. Uploads count apart: the UI sends one request per file, each after the previous
 * one is stored, so a folder of small files makes thousands of them a minute. They must not use
 * up the requests of the other users.
 */
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX = 6_000;
const DEFAULT_UPLOAD_MAX = 30_000;

/** Reads a whole number from the environment. Anything else is reported and not used. */
function readNumber(name: string, defaultValue: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return defaultValue;
  const value = Number(raw);
  if (/^\d+$/.test(raw) && value >= min && value <= max) return value;
  console.warn(
    `WARNING: ${name} must be a whole number from ${min} to ${max}, not "${raw}". Using ${defaultValue}.`,
  );
  return defaultValue;
}

const windowMs = readNumber('RATE_LIMIT_WINDOW_MS', DEFAULT_WINDOW_MS, 1_000, 3_600_000);

function createLimiter(limit: number): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    // Also adds Retry-After to a refusal
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      const namespace = req.params.namespace || 'global';
      // Use req.ip (respects trust proxy) instead of req.socket.remoteAddress,
      // which returns the proxy's IP when behind an ingress controller.
      const clientIp = req.ip || 'unknown';
      return `${ipKeyGenerator(clientIp)}:${namespace}`;
    },
    message: {
      error: 'Too Many Requests',
      detail: 'Rate limit exceeded for this namespace. Please slow down.',
    },
  });
}

const limitRequests = createLimiter(readNumber('RATE_LIMIT_MAX', DEFAULT_MAX, 1, 1_000_000_000));
const limitUploads = createLimiter(
  readNumber('RATE_LIMIT_UPLOAD_MAX', DEFAULT_UPLOAD_MAX, 1, 1_000_000_000),
);

export const rateLimiter: RequestHandler = (req, res, next) => {
  const isUpload = req.method === 'POST' && !!req.is('multipart/form-data');
  return (isUpload ? limitUploads : limitRequests)(req, res, next);
};
