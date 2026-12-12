import { useCallback, useEffect, useState } from 'react';
import { Download, Package, Pin, Trash2 } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';

/**
 * Depot shelf: SHA-256 addressed artifacts produced by zones.
 *
 * Downloads go through the API so the 0444 read-only母本 is never exposed as a
 * static path; pinning marks an artifact as permanent so cleanup skips it.
 */
interface DepotArtifact {
  uri: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  producerZoneId: string;
  isPinned: boolean;
  createdAt: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}


/** `depot://sha256:<hash>/<file>` as a URL the depot route can serve; null when unrecognised. */
function depotHref(uri: string, name: string): string {
  const match = /^depot:\/\/sha256:([0-9a-f]{64})(?:\/(.*))?$/i.exec(uri);
  if (!match) return '#';
  const file = match[2] && match[2].length > 0 ? match[2] : name;
  return `/api/depot/file/${match[1]!}/${encodeURIComponent(file)}`;
}

export function DepotDossierView() {
  const addToast = useTownStore((s) => s.addToast);
  const [artifacts, setArtifacts] = useState<DepotArtifact[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await townApi.getDepot();
      const rows = (res.artifacts ?? []) as Array<Record<string, unknown>>;
      setArtifacts(
        rows.map((row) => ({
          uri: String(row['artifact_uri'] ?? row['uri'] ?? ''),
          fileName: String(row['file_name'] ?? 'artifact'),
          mimeType: String(row['mime_type'] ?? 'application/octet-stream'),
          byteSize: Number(row['byte_size'] ?? 0),
          producerZoneId: String(row['producer_zone_id'] ?? ''),
          isPinned: Boolean(row['is_pinned']),
          createdAt: String(row['created_at'] ?? ''),
        })),
      );
    } catch {
      addToast({ title: '驿站读取失败', message: '请检查 /api/depot', level: 'error' });
    } finally {
      setLoading(false);
    }
  }, [addToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const cleanup = async () => {
    setBusy(true);
    try {
      await townApi.cleanupDepot();
      await load();
      addToast({ title: '已清理过期临时件', message: '珍藏件不受影响', level: 'info' });
    } catch {
      addToast({ title: '清理失败', message: '稍后重试', level: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="flex items-center justify-between p-3 rounded-2xl bg-slate-900/75 border border-purple-500/30">
        <div className="flex items-center gap-2 text-purple-200">
          <Package className="w-4 h-4 text-purple-400" />
          <span>内容寻址货架（SHA-256 · 0444 只读）</span>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void cleanup()}
          className="px-2.5 py-1.5 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 flex items-center gap-1 cursor-pointer disabled:opacity-40"
        >
          <Trash2 className="w-3 h-3" />
          <span>清理过期件</span>
        </button>
      </div>

      {loading ? (
        <div className="p-6 rounded-2xl bg-slate-900/60 border border-slate-800 text-slate-400">
          读取中…
        </div>
      ) : artifacts.length === 0 ? (
        <div className="p-6 rounded-2xl bg-slate-900/60 border border-slate-800 text-slate-400">
          货架为空。区域产出成品后会自动入架。
        </div>
      ) : (
        <ul className="space-y-2">
          {artifacts.map((artifact) => (
            <li
              key={artifact.uri}
              className="flex items-center justify-between gap-3 p-3 rounded-2xl bg-slate-900/70 border border-slate-800"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  {artifact.isPinned && <Pin className="w-3 h-3 text-amber-300" />}
                  <span className="font-semibold text-slate-100 truncate">
                    {artifact.fileName}
                  </span>
                </div>
                <div className="text-[10px] text-slate-500 font-mono truncate">
                  {artifact.uri}
                </div>
                <div className="text-[10px] text-slate-400">
                  {formatBytes(artifact.byteSize)} · {artifact.mimeType} ·{' '}
                  {artifact.producerZoneId || 'unknown zone'}
                </div>
              </div>
              <a
                /*
                 * `artifact_uri` is `depot://sha256:<hash>/<file>`; the route resolves its
                 * wildcard under `data/depot` and keys the row by the first segment, so the
                 * scheme has to be stripped. Measured: the encoded full URI answered 404 on
                 * every artifact, which made every download in this panel dead.
                 */
                href={depotHref(artifact.uri, artifact.fileName)}
                download={artifact.fileName}
                className="shrink-0 px-2.5 py-1.5 rounded-xl bg-sky-500/20 border border-sky-400/40 text-sky-100 flex items-center gap-1"
              >
                <Download className="w-3 h-3" />
                <span>下载</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
