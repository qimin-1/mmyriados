/**
 * The vault intake card: the only place a zone's missing secrets are entered.
 *
 * A foundry build that needs credentials parks itself and emits
 * `VAULT_SECRET_REQUIRED {approvalId, zoneId, aliases, summary}`. Nothing on the
 * console listened for it, so the build sat in `SUSPENDED_APPROVAL` with a toast-free
 * silence: the operator saw a stalled task and no reason for it.
 *
 * The card is write-only by construction — the field is `type="password"`, the value
 * is never read back, and it is cleared on success. The vault stores it; this
 * component forgets it.
 */
import { useEffect, useMemo, useState } from 'react';
import { KeyRound, Loader2, X } from 'lucide-react';
import { townApi } from '../api/client';

export interface VaultIntakeRequest {
  readonly approvalId: string;
  readonly zoneId: string;
  readonly aliases: readonly string[];
  readonly summary?: string;
}

interface Props {
  readonly request: VaultIntakeRequest;
  readonly onDone: () => void;
}

export function VaultIntakeModal({ request, onDone }: Props) {
  // One field per alias the manifest declared; a zone can need several.
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // A new request replaces the fields rather than merging: an alias from a previous
    // build must not be submitted again under this one.
    setValues({});
    setError(null);
  }, [request.approvalId]);

  const aliases = useMemo(
    () => (request.aliases.length > 0 ? request.aliases : ['VAULT:UNSPECIFIED']),
    [request.aliases],
  );

  const filled = aliases.every((alias) => (values[alias] ?? '').trim().length > 0);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      for (const alias of aliases) {
        const secretValue = (values[alias] ?? '').trim();
        if (!secretValue) continue;
        const saved = await townApi.upsertVaultSecret({
          secret_alias: alias,
          category: 'GENERIC',
          plaintext_value: secretValue,
          // The requesting zone is the one that needs it; the operator can widen
          // the allow-list from settings afterwards.
          allowed_zone_ids: [request.zoneId],
        });
        if (!saved.ok) {
          throw new Error(`写入 ${alias} 失败`);
        }
      }
      // Approving is what resumes the parked build; storing alone leaves it parked.
      const decided = await townApi.decideApproval(request.approvalId, 'APPROVED');
      if (!decided.ok) {
        throw new Error('密钥已存入，但批准失败');
      }
      // Cleared on success so the value does not linger in component state.
      setValues({});
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-[min(92vw,520px)] rounded-2xl border border-amber-400/40 bg-slate-900 p-4 shadow-2xl">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 shrink-0 text-amber-300" />
          <span className="flex-1 text-sm font-semibold text-amber-100">补录凭证</span>
          <button
            type="button"
            onClick={onDone}
            className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-slate-200"
            title="取消"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 space-y-1 text-[11px] text-slate-400">
          <div className="font-mono text-slate-300">{request.zoneId}</div>
          {request.summary ? <div className="break-words">{request.summary}</div> : null}
        </div>

        <div className="mt-3 space-y-2">
          {aliases.map((alias) => (
            <label key={alias} className="block">
              <span className="font-mono text-[11px] text-amber-300/90">{alias}</span>
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={values[alias] ?? ''}
                onChange={(e) => setValues((prev) => ({ ...prev, [alias]: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-white/10 bg-slate-950/70 px-2.5 py-1.5 font-mono text-[12px] text-slate-100 outline-none focus:border-amber-400/50"
              />
            </label>
          ))}
        </div>

        {error ? <div className="mt-2 text-[11px] text-rose-300">{error}</div> : null}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onDone}
            className="rounded-lg px-3 py-1.5 text-[11px] text-slate-300 hover:bg-white/10"
          >
            稍后
          </button>
          <button
            type="button"
            disabled={busy || !filled}
            onClick={() => void submit()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-1.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30 disabled:opacity-40"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            存入并继续
          </button>
        </div>
      </div>
    </div>
  );
}
