import type { StaffIdentity } from '@barpraza/service-kit';
import type { Request, Response } from 'express';
import type { Actor } from '../application/actor.js';
import { readCookie } from './csrf.js';

/**
 * The staff member behind a request. Call it only after requireStaff() verified the token: it reads the
 * staff member id (stf) and display name (name) that identity puts in that same token.
 */
export function actorOf(req: Request, res: Response, staffCookie: string): Actor {
  const staff = res.locals.staff as StaffIdentity;
  const payload = String(readCookie(req, staffCookie).split('.')[1]);
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { stf?: unknown; name?: unknown };
  return {
    venueId: staff.venueId,
    staffId: typeof claims.stf === 'string' ? claims.stf : staff.userId,
    name: typeof claims.name === 'string' ? claims.name.slice(0, 120) : '',
    requestId: String(res.locals.requestId),
  };
}
