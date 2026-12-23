import { timingSafeEqual } from 'node:crypto';
import { AppError } from '@barpraza/service-kit';
import type { Request, RequestHandler } from 'express';

export interface CsrfOptions {
  allowedOrigins: readonly string[];
  cookieName: string;
}

/** Returns the value of one cookie of the request, or an empty string. */
export function readCookie(req: Request, name: string): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [cookieName, ...value] = part.trim().split('=');
    if (cookieName === name) return value.join('=');
  }
  return '';
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Refuses with 403 csrf unless the Origin is allowed and X-CSRF-Token equals the CSRF cookie. */
export function requireCsrf(options: CsrfOptions): RequestHandler {
  return (req, _res, next) => {
    const cookie = readCookie(req, options.cookieName);
    const header = req.get('x-csrf-token') ?? '';
    const origin = req.get('origin') ?? '';
    if (cookie === '' || !sameText(cookie, header) || !options.allowedOrigins.includes(origin)) {
      throw new AppError('csrf', 'Request blocked');
    }
    next();
  };
}
