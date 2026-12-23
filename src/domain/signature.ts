import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_AGE_SECONDS = 300;
const FORMAT = /^t=(\d{1,12}),\s?v1=([0-9a-f]{64})$/;

const macOf = (secret: string, time: number, body: string) =>
  createHmac('sha256', secret)
    .update(`${String(time)}.${body}`)
    .digest();

/** The value of a signature header: the time in seconds and an HMAC over that time and the exact body. */
export function sign(secret: string, body: string, now: Date): string {
  const time = Math.floor(now.getTime() / 1000);
  return `t=${String(time)},v1=${macOf(secret, time, body).toString('hex')}`;
}

/** True when the header signs this body and its time is at most five minutes away. */
export function isSignedBy(secret: string, body: string, header: string, now: Date): boolean {
  const [, time, mac] = FORMAT.exec(header) ?? [];
  if (time === undefined || mac === undefined) return false;
  if (Math.abs(now.getTime() / 1000 - Number(time)) > MAX_AGE_SECONDS) return false;
  return timingSafeEqual(macOf(secret, Number(time), body), Buffer.from(mac, 'hex'));
}
