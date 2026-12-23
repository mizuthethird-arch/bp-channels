import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { readCookie } from '../src/http/csrf.js';

const request = (cookie?: string) => ({ headers: { cookie } }) as unknown as Request;

describe('readCookie', () => {
  it('is empty without a Cookie header or without that cookie', () => {
    expect(readCookie(request(), 'a')).toBe('');
    expect(readCookie(request('b=1'), 'a')).toBe('');
  });

  it('keeps an equals sign inside the value', () => {
    expect(readCookie(request('b=1; a=x=y'), 'a')).toBe('x=y');
  });
});
