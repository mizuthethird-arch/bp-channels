import { AppError, type createAuth } from '@barpraza/service-kit';
import type { RequestHandler, Response } from 'express';
import type { IsEnabled } from '../infrastructure/flags.js';
import { refuse } from './body.js';

export type Auth = Pick<ReturnType<typeof createAuth>, 'requireStaff' | 'requireService'>;

/** /internal/* is for services on the compose network only: a request that carries a browser cookie is refused. */
export const refuseCookies: RequestHandler = (req, _res, next) => {
  if (req.headers.cookie !== undefined) throw new AppError('forbidden', 'Forbidden');
  next();
};

/** Answers 409 feature_disabled while the flag is off. */
export function requireFlag(isEnabled: IsEnabled, key: string): RequestHandler {
  return async (_req, res: Response, next) => {
    if (await isEnabled(key)) next();
    else refuse(res, 409, 'feature_disabled', 'This feature is turned off');
  };
}
