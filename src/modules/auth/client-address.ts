import type { Request } from 'express';
import { normalizeClientIp } from './services/resend-rate-limit.service.js';

/**
 * Immediate TCP peer. `X-Forwarded-For` is ignored because `trust proxy` is off.
 */
export function clientAddress(request: Request): string {
  if (typeof request.ip === 'string' && request.ip.trim().length > 0) {
    return normalizeClientIp(request.ip);
  }
  const remote = request.socket?.remoteAddress;
  if (typeof remote === 'string' && remote.trim().length > 0) {
    return normalizeClientIp(remote);
  }
  return 'unknown';
}
