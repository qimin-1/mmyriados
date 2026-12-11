/**
 * A socket ticket must not be printed in the log.
 *
 * `/ws/town` carries its single-use ticket in the query string, and Fastify logged the
 * URL verbatim: measured on the live log, `GET:/ws/town?client=web3d&ticket=wst_…` in
 * clear. Anyone who can read the log holds a working ticket until it is redeemed, and
 * log files are routinely shipped to a collector.
 *
 * Header redaction does not cover this — the value is in the URL.
 */
import { describe, expect, it } from 'vitest';

import { redactUrl, serializeRequest } from './log-redaction.js';

describe('redacting a logged URL', () => {
  it('replaces a socket ticket and keeps the rest of the query', () => {
    const out = redactUrl('/ws/town?client=web3d&ticket=wst_secret123');
    expect(out).not.toContain('wst_secret123');
    // The route and the non-secret parameters still say what the request was.
    expect(out).toContain('/ws/town');
    expect(out).toContain('client=web3d');
    expect(out).toContain('ticket=[REDACTED]');
  });

  it('covers every credential-shaped parameter name', () => {
    for (const name of ['ticket', 'token', 'otp', 'code', 'secret', 'key', 'password', 'apiKey']) {
      const out = redactUrl(`/api/x?${name}=sensitive-value`);
      expect(out, name).not.toContain('sensitive-value');
      expect(out, name).toContain('[REDACTED]');
    }
  });

  it('is case-insensitive about the name', () => {
    expect(redactUrl('/api/x?TICKET=abc123')).not.toContain('abc123');
    expect(redactUrl('/api/x?Ticket=abc123')).not.toContain('abc123');
  });

  it('leaves an ordinary query untouched', () => {
    const url = '/api/models?kind=CHAT&limit=20';
    expect(redactUrl(url)).toBe(url);
  });

  it('leaves a URL with no query untouched', () => {
    expect(redactUrl('/api/health')).toBe('/api/health');
  });

  it('does not break on a parameter with no value', () => {
    expect(redactUrl('/api/x?flag&ticket=abc')).toBe('/api/x?flag&ticket=[REDACTED]');
  });
});

describe('the request serializer', () => {
  it('keeps the method and route but hides the credential and auth headers', () => {
    const out = serializeRequest({
      method: 'GET',
      url: '/ws/town?ticket=wst_live_abc',
      headers: {
        authorization: 'Bearer session-token',
        cookie: 'sid=abc',
        'user-agent': 'gate/1.0',
      },
      remoteAddress: '192.0.2.10',
    });

    expect(JSON.stringify(out)).not.toContain('wst_live_abc');
    expect(JSON.stringify(out)).not.toContain('session-token');
    expect(JSON.stringify(out)).not.toContain('sid=abc');
    // The useful parts survive: this line still says what happened.
    expect(out['method']).toBe('GET');
    expect(String(out['url'])).toContain('/ws/town');
    expect(out['user-agent']).toBe('gate/1.0');
  });

  it('omits auth headers entirely when they were absent', () => {
    const out = serializeRequest({ method: 'GET', url: '/api/health', headers: {} });
    expect('authorization' in out).toBe(false);
    expect('cookie' in out).toBe(false);
  });
});
