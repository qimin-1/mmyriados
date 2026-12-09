/**
 * The prompt-template key, in one place for the whole web console.
 *
 * The server keys `prompt_templates` by `role:` + the role exactly as stored
 * (`role:MAYOR`, `role:WORKER_NPC`). The inspector once built
 * `role.${role.toLowerCase()}` — a dot and a lowercase name — which matched no
 * row: reads fell back to the persona card and saves wrote to a key the backend
 * never reads, so the prompt tab appeared to work and changed nothing.
 *
 * Pure and dependency-free so it can be unit-tested without a DOM.
 */
export function rolePromptKey(role: string): string {
  return `role:${role}`;
}
