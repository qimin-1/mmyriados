import { useEffect } from 'react';

import { useRichFrames, type RichFrameKind } from '../store/rich-frames';

/**
 * The strip that shows artifacts, war-room sessions and chat attachments.
 *
 * Literal labels only: a kind tag, the item's own name, and one line of fact
 * (size, mime, participants). No sentence explains what the strip is for.
 */

const KIND_LABEL: Record<RichFrameKind, string> = {
  ARTIFACT: '成品',
  WAR_ROOM: '圆桌',
  ATTACHMENT: '附件',
};

const KIND_COLOR: Record<RichFrameKind, string> = {
  ARTIFACT: 'text-emerald-300 border-emerald-500/40',
  WAR_ROOM: 'text-amber-300 border-amber-500/40',
  ATTACHMENT: 'text-sky-300 border-sky-500/40',
};

export function RichFrameTray() {
  const items = useRichFrames((s) => s.items);
  const dismiss = useRichFrames((s) => s.dismiss);
  const prune = useRichFrames((s) => s.prune);

  useEffect(() => {
    if (items.length === 0) return undefined;
    const timer = window.setInterval(() => prune(), 10_000);
    return () => window.clearInterval(timer);
  }, [items.length, prune]);

  if (items.length === 0) return null;

  return (
    <div className="pointer-events-none fixed bottom-3 right-3 z-40 flex w-72 flex-col gap-2">
      {items.map((item) => (
        <div
          key={item.id}
          className={`pointer-events-auto rounded-xl border bg-slate-950/85 p-2 shadow-lg backdrop-blur ${KIND_COLOR[item.kind]}`}
        >
          <div className="flex items-start gap-2">
            {item.imageHref ? (
              <img
                src={item.imageHref}
                alt={item.title}
                className="h-12 w-12 shrink-0 rounded-lg object-cover"
              />
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="rounded border border-current/40 px-1 text-[10px] leading-4">
                  {KIND_LABEL[item.kind]}
                </span>
                <span className="truncate text-xs text-slate-100">{item.title}</span>
              </div>
              {item.detail ? (
                <div className="truncate text-[10px] text-slate-400">{item.detail}</div>
              ) : null}
              {item.href ? (
                <a
                  href={item.href}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[10px] underline decoration-dotted text-slate-300"
                >
                  {item.href}
                </a>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => dismiss(item.id)}
              className="shrink-0 rounded px-1 text-[11px] text-slate-500 hover:text-slate-200"
            >
              ×
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}