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

/** The round-table session currently open, if any. */
export interface ActiveWarRoom {
  readonly warRoomId: string;
  readonly topic: string;
  readonly participants: readonly string[];
  /** When it opened, so the scene can stop drawing it after a plausible session. */
  readonly openedAt: number;
  readonly closedAt: number | null;
}

interface RichFrameState {
  items: RichFrameItem[];
  /**
   * The session the citadel is actually in, as opposed to a tray entry.
   *
   * `WAR_ROOM_BUBBLE` only landed in the tray, which is a list in a corner: from the
   * board there was no sign the mayor was in session. The bubble reads this instead,
   * and `WAR_ROOM_RESOLVED` clears it.
   */
  activeWarRoom: ActiveWarRoom | null;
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


/**
 * `depot://sha256:<hash>[/<file>]` as a URL the depot route serves, or the value unchanged.
 *
 * Kept here rather than duplicated: three call sites needed it (the chat bubble, the depot
 * panel, and this notification card) and each one that re-implemented it got the trimming
 * wrong at least once.
 */
function depotFetchUrl(value: string | null, fallbackName: string): string | null {
  if (!value) return null;
  const match = /^depot:\/\/sha256:([0-9a-f]{64})(?:\/(.*))?$/i.exec(value);
  if (!match) return value;
  const file = match[2] && match[2].length > 0 ? match[2] : fallbackName;
  return `/api/depot/file/${match[1]!}/${encodeURIComponent(file)}`;
}

export const useRichFrames = create<RichFrameState>((set) => {
  const push = (item: RichFrameItem): void => {
    set((s) => ({ items: [item, ...s.items].slice(0, MAX_ITEMS) }));
  };
  const now0 = (): number => Date.now();

  return {
  activeWarRoom: null,
  items: [],

  apply: (type, payload) => {
    const now = Date.now();

    if (type === 'DEPOT_ARTIFACT_READY') {
      const fileName = str(payload['fileName']) ?? 'artifact';
      const mimeType = str(payload['mimeType']);
      const size = formatBytes(payload['byteSize']);
      /*
       * `previewUrl` arrives as `/api/depot/file/<url-encoded depot:// URI>` on some builds and
       * as the bare URI on others; either way the route needs `<hash>/<file>`. Measured in the
       * browser: the "成品" card linked to
       * `/api/depot/file/depot%3A%2F%2Fsha256%3A…%2Fv1-final.png` and answered 404 while the
       * same artifact rendered fine inside the chat bubble.
       */
      const previewUrl = depotFetchUrl(
        str(payload['previewUrl']) ?? str(payload['artifactUri']),
        fileName,
      );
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
      set({
        activeWarRoom: {
          warRoomId: str(payload['warRoomId']) ?? String(now0()),
          topic,
          participants,
          openedAt: now0(),
          closedAt: null,
        },
      });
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
        const mime = str(file['mimeType']) ?? str(file['mime']);
        /*
         * `depot://sha256:<hash>/<file>` is not a URL a browser can fetch.
         *
         * Measured: pasting two PNGs and sending produced
         * `GET /api/depot/file/depot%3A%2F%2Fsha256%3A…%2Fimage.png` → 404 for each, so the
         * notification card's thumbnail was always broken. The chat bubble already converts
         * this form; the card used the raw string.
         */
        const url = depotFetchUrl(
          str(file['url']) ?? str(file['depotUri']) ?? str(file['previewUrl']) ?? str(file['uri']),
          name,
        );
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
  /*
   * A closed session clears the bubble. Left to age out instead, the citadel would
   * keep looking like it was in council long after the table was put away.
   */
  if (type === 'WAR_ROOM_RESOLVED') {
    useRichFrames.setState((s) =>
      s.activeWarRoom === null
        ? s
        : { activeWarRoom: { ...s.activeWarRoom, closedAt: Date.now() } },
    );
    return true;
  }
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