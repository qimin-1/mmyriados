import { describe, expect, it } from 'vitest';

import { ROLE_PROMPT_PREFIX } from './task-executor-support.js';

/**
 * The server keys `prompt_templates` by `role:` + role exactly as stored
 * (`role:MAYOR`, `role:WORKER_NPC`). The old web console once built
 * `role.${role.toLowerCase()}` and silently saved to a key the backend never
 * reads; the old console was removed on 2026-12-15, so what remains to pin is
 * the server's own spelling.
 */
describe('prompt template key agreement', () => {
  it('the server prefix is the colon form', () => {
    expect(ROLE_PROMPT_PREFIX).toBe('role:');
  });
});
