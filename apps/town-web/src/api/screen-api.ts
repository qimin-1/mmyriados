/**
 * Screen handoff and tap helpers.
 *
 * These two calls are one capability ("act on the owner's screen") and used to sit
 * inline in `client.ts`, which is on the 800-line rail. A pure request builder: the
 * caller supplies `requestJson`, so there is no module cycle.
 */

type RequestJson = <T>(path: string, init?: RequestInit) => Promise<T>;

/** The calls that read or act on the owner's screen, bound to one `requestJson`. */
export function screenApi(requestJson: RequestJson) {
  return {
    /** The task waiting for a person in this zone, or null. */
    getScreenHandoff: (zoneId: string) =>
      requestJson<{ handoff: { taskId: string; agentId: string | null; title: string } | null }>(
        `/api/screen/${encodeURIComponent(zoneId)}/handoff`,
      ),

    /**
     * One tap on a relayed screen, routed to the task waiting for a person.
     *
     * Answers 409 when nothing is parked in that zone: there is no task to act on, and
     * a tap that silently went nowhere is what the sentinel path did.
     */
    postScreenTap: (zoneId: string, body: { x: number; y: number; taskId?: string }) =>
      requestJson<{ ok: boolean; taskId?: string; agentId?: string }>(
        `/api/screen/${encodeURIComponent(zoneId)}/tap`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
  };
}
