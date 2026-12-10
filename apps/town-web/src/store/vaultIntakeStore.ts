/**
 * Holds the one vault intake request the console is currently answering.
 *
 * Kept out of `townStore` for the same reason `toast-alerts` is: that file sits on
 * the 800-line rail, and this is two pieces of state plus one setter. It is a store
 * rather than local state in `App` because the frame arrives in the store's socket
 * handler, several layers away from the component that renders the card.
 */
import { create } from 'zustand';
import type { VaultIntakeRequest } from '../visualizers/VaultIntakeModal';

interface VaultIntakeState {
  /** The request being answered, or null when the card is closed. */
  readonly pending: VaultIntakeRequest | null;
  /** Shows the card; a second request replaces the first rather than stacking. */
  request: (payload: {
    approvalId?: unknown;
    zoneId?: unknown;
    aliases?: unknown;
    summary?: unknown;
  }) => void;
  clear: () => void;
}

export const useVaultIntake = create<VaultIntakeState>((set) => ({
  pending: null,
  request: (payload) => {
    const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId : '';
    const zoneId = typeof payload.zoneId === 'string' ? payload.zoneId : '';
    // Without these two there is nothing to store a secret against and nothing to
    // approve, so the frame cannot be acted on and is ignored.
    if (!approvalId || !zoneId) return;
    const rawAliases = payload.aliases;
    const aliases = Array.isArray(rawAliases)
      ? rawAliases.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      : [];
    set({
      pending: {
        approvalId,
        zoneId,
        aliases,
        ...(typeof payload.summary === 'string' ? { summary: payload.summary } : {}),
      },
    });
  },
  clear: () => set({ pending: null }),
}));
