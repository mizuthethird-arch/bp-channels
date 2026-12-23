import type { Response } from 'express';

/** Answers an error in the shared format, for the statuses service-kit has no code for. */
export function refuse(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}
