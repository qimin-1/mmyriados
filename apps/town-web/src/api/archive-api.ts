/**
 * Archive and library reads.
 *
 * Split out of `client.ts` when the new archive endpoints pushed it past the
 * 800-line rail. Every function here is a plain GET, so it needs nothing from
 * the rest of the town client except the shared fetch wrapper.
 */
import type {
  ArchiveEventRecord,
  DossierNodeRecord,
  LibraryMemoryRecord,
  PlaybookRecord,
  ResidentHistoryPayload,
} from '../types/town';
import { requestJson } from './request';

export const archiveApi = {
  /**
   * One level of the 5-level dossier tree.
   *
   * The declaration used to read `{ nodes }`, a field the route has never
   * returned — `browseArchiveTree` answers `{ currentNode, children,
   * linkedEvents }` — so the tree rendered "暂无子卷宗" at every level while the
   * database held 18 nodes. Both sides agree now.
   */
  getTree: (parentId?: string | null) => {
    const qs = parentId ? `?parent_id=${encodeURIComponent(parentId)}` : '';
    return requestJson<{
      currentNode: DossierNodeRecord | null;
      children: DossierNodeRecord[];
      linkedEvents: ArchiveEventRecord[];
    }>(`/api/archives/tree${qs}`);
  },

  getEvents: (limit = 60) =>
    requestJson<{ events: ArchiveEventRecord[] }>(`/api/archives/events?limit=${String(limit)}`),

  getResidentHistory: (agentId: string) =>
    requestJson<ResidentHistoryPayload>(
      `/api/archives/resident/${encodeURIComponent(agentId)}`,
    ),
};

export const libraryApi = {
  getPlaybooks: () => requestJson<{ playbooks: PlaybookRecord[] }>('/api/library/playbooks'),

  patchPlaybook: (id: string, body: Record<string, unknown>) =>
    requestJson<{ playbook: PlaybookRecord }>(
      `/api/library/playbooks/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    ),

  uploadDoc: (body: { title: string; content: string; scopeZoneId?: string }) =>
    requestJson<{ ok: boolean }>('/api/library/docs/upload', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getMemories: (limit = 120, namespace?: string) => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (namespace) qs.set('namespace', namespace);
    return requestJson<{ memories: LibraryMemoryRecord[] }>(
      `/api/library/memories?${qs.toString()}`,
    );
  },
};
