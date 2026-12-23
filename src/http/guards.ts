import type { createAuth } from '@barpraza/service-kit';
import type { RequestHandler, Response } from 'express';
import type { IsEnabled } from '../infrastructure/flags.js';
import { refuse } from './body.js';

export type Auth = Pick<ReturnType<typeof createAuth>, 'requireStaff' | 'requireService'>;

/** Answers 409 feature_disabled while the flag is off. */
export function requireFlag(isEnabled: IsEnabled, key: string): RequestHandler {
  return async (_req, res: Response, next) => {
    if (await isEnabled(key)) next();
    else refuse(res, 409, 'feature_disabled', 'This feature is turned off');
  };
}
