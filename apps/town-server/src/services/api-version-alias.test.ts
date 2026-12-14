/**
 * The version rewrite has to be exact: rewriting too much would make `/api/version`
 * or `/apix/...` hit a handler they do not belong to, and rewriting too little would
 * leave the documented `/api/v1` contract as a 404.
 */
import { describe, expect, it } from 'vitest';

import { rewriteApiVersionUrl } from './api-version-alias.js';

describe('rewriteApiVersionUrl', () => {
  it('maps versioned paths onto the handlers that exist', () => {
    expect(rewriteApiVersionUrl('/api/v1/tasks')).toBe('/api/tasks');
    expect(rewriteApiVersionUrl('/api/v1/campaigns/abc/runs?limit=5')).toBe(
      '/api/campaigns/abc/runs?limit=5',
    );
    expect(rewriteApiVersionUrl('/api/v1')).toBe('/api');
    expect(rewriteApiVersionUrl('/api/v1?x=1')).toBe('/api?x=1');
  });

  it('leaves unrelated paths alone', () => {
    expect(rewriteApiVersionUrl('/api/tasks')).toBe('/api/tasks');
    expect(rewriteApiVersionUrl('/api/v11/tasks')).toBe('/api/v11/tasks');
    expect(rewriteApiVersionUrl('/apix/v1/tasks')).toBe('/apix/v1/tasks');
    expect(rewriteApiVersionUrl('/town/')).toBe('/town/');
    expect(rewriteApiVersionUrl('/')).toBe('/');
    expect(rewriteApiVersionUrl('/ws')).toBe('/ws');
  });
});
