import { create } from 'zustand';

/**
 * Rich frames that had no consumer.
 *
 * Three frames the server has always published were dropped on the floor:
 * `DEPOT_ARTIFACT_READY` (a zone produced a file — the frame carries a preview
 * URL), `WAR_ROOM_BUBBLE` (a round-table session just opened) and
 * `CHAT_ATTACHMENT` (an attachment reached a message on another tab or phone).
 * The chat panel and the 3D scene each own their own pieces of this data, so
 * this store keeps a small, uniform list and one component renders it.
 *
 * Kept out of `townStore` because that store is at the 800-line rail and this is
 * transient notification state, not town state.
 */
export type RichFrameKind = 'ARTIFACT' | 'WAR_ROOM' | 'ATTACHMENT';

export interface RichFrameItem {
  readonly id: string;
  readonly kind: RichFrameKind;
  /** Literal label: the file name, the meeting topic, the attachment name. */
  readonly title: string;
  /** One line of supporting fact: size/mime, participants, chat mode. */
  readonly detail: string | null;
  /** Direct link when the frame named one (images render as a thumbnail). */
  readonly href: string | null;
  readonly imageHref: string | null;
  readonly createdAt: number;
}

/** How long an entry stays in the tray. */
const LINGER_MS = 60_000;
/** Hard cap; the tray is a notification strip, not a log. */
const MAX_ITEMS = 8;

interface RichFrameState {
  items: RichFrameItem[];
  apply: (type: string, payload: Record<string, unknown>) => void;
  dismiss: (id: string) => void;
  prune: () => void;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function formatBytes(bytes: unknown): string {
  const n = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0;
  if (n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export const useRichFrames = create<RichFrameState>((set) => {
  const push = (item: RichFrameItem): void => {
    set((s) => ({ items: [item, ...s.items].slice(0, MAX_ITEMS) }));
  };

  return {
  items: [],

  apply: (type, payload) => {
    const now = Date.now();

    if (type === 'DEPOT_ARTIFACT_READY') {
      const fileName = str(payload['fileName']) ?? 'artifact';
      const mimeType = str(payload['mimeType']);
      const size = formatBytes(payload['byteSize']);
      const previewUrl = str(payload['previewUrl']);
      push({
        id: `artifact:${str(payload['artifactUri']) ?? fileName}:${now}`,
        kind: 'ARTIFACT',
        title: fileName,
        detail: [str(payload['producerZoneId']), size, mimeType].filter(Boolean).join(' · '),
        href: previewUrl,
        imageHref: mimeType?.startsWith('image/') ? previewUrl : null,
        createdAt: now,
      });
      return;
    }

    if (type === 'WAR_ROOM_BUBBLE') {
      const topic = str(payload['topic']) ?? '圆桌';
      const raw = payload['participants'];
      const participants = Array.isArray(raw) ? raw.map(String) : [];
      push({
        id: `war-room:${str(payload['warRoomId']) ?? now}`,
        kind: 'WAR_ROOM',
        title: topic,
        detail: participants.length > 0 ? participants.join(' · ') : null,
        href: null,
        imageHref: null,
        createdAt: now,
      });
      return;
    }

    if (type === 'CHAT_ATTACHMENT') {
      const raw = payload['attachments'];
      if (!Array.isArray(raw)) return;
      for (const entry of raw) {
        const file = (entry ?? {}) as Record<string, unknown>;
        const name = str(file['fileName']) ?? str(file['name']) ?? '附件';
        const mime = str(file['mimeType']);
        const url = str(file['url']) ?? str(file['depotUri']) ?? str(file['previewUrl']);
        push({
          id: `attachment:${name}:${now}:${Math.random().toString(36).slice(2, 6)}`,
          kind: 'ATTACHMENT',
          title: name,
          detail: [str(payload['mode']), mime].filter(Boolean).join(' · '),
          href: url,
          imageHref: mime?.startsWith('image/') ? url : null,
          createdAt: now,
        });
      }
    }
  },

  dismiss: (id) => set((s) => ({ items: s.items.filter((i) => i.id !== id) })),

  prune: () => {
    const cutoff = Date.now() - LINGER_MS;
    set((s) => {
      const kept = s.items.filter((i) => i.createdAt >= cutoff);
      return kept.length === s.items.length ? s : { items: kept };
    });
  },
  };
});

/**
 * Feeds one websocket frame into the tray.
 *
 * Returns true when the frame belonged here so the caller's dispatch stays
 * readable. Never throws: a malformed frame must not break the socket.
 */
export function applyRichFrame(type: string, payload: Record<string, unknown>): boolean {
  if (
    type !== 'DEPOT_ARTIFACT_READY' &&
    type !== 'WAR_ROOM_BUBBLE' &&
    type !== 'CHAT_ATTACHMENT'
  ) {
    return false;
  }
  useRichFrames.getState().apply(type, payload);
  return true;
}