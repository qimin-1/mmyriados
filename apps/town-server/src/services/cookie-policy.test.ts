import { afterEach, describe, expect, it } from 'vitest';
import { SESSION_TTL_DAYS, sessionCookieSecure } from './cookie-policy.js';

describe('sessionCookieSecure', () => {
  const originalSecure = process.env['TOWN_COOKIE_SECURE'];
  const originalNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    if (originalSecure === undefined) {
      delete process.env['TOWN_COOKIE_SECURE'];
    } else {
      process.env['TOWN_COOKIE_SECURE'] = originalSecure;
    }
    if (originalNodeEnv === undefined) {
      delete process.env['NODE_ENV'];
    } else {
      process.env['NODE_ENV'] = originalNodeEnv;
    }
  });

  it('marks the cookie Secure when the request arrived over HTTPS', () => {
    // The public deployment reaches the server through nginx, which reports
    // X-Forwarded-Proto: https. Fastify exposes it as request.protocol once
    // trustProxy is configured.
    delete process.env['TOWN_COOKIE_SECURE'];
    process.env['NODE_ENV'] = 'development';
    expect(sessionCookieSecure('https')).toBe(true);
  });

  it('does not mark it Secure on plain HTTP', () => {
    // A Secure cookie is discarded by the browser on http://, which would make
    // the LAN login appear to succeed and then silently not stick.
    delete process.env['TOWN_COOKIE_SECURE'];
    process.env['NODE_ENV'] = 'development';
    expect(sessionCookieSecure('http')).toBe(false);
  });

  it('honours an explicit override in both directions', () => {
    process.env['TOWN_COOKIE_SECURE'] = 'false';
    expect(sessionCookieSecure('https')).toBe(false);

    process.env['TOWN_COOKIE_SECURE'] = 'true';
    expect(sessionCookieSecure('http')).toBe(true);
  });

  it('falls back to the production default when the protocol is unknown', () => {
    delete process.env['TOWN_COOKIE_SECURE'];
    process.env['NODE_ENV'] = 'production';
    expect(sessionCookieSecure(undefined)).toBe(true);

    process.env['NODE_ENV'] = 'development';
    expect(sessionCookieSecure(undefined)).toBe(false);
  });
});

describe('SESSION_TTL_DAYS', () => {
  it('stays in a sane range', () => {
    expect(SESSION_TTL_DAYS).toBeGreaterThanOrEqual(1);
    expect(SESSION_TTL_DAYS).toBeLessThanOrEqual(30);
  });
});
