/**
 * Maps a vault-resolved IM credential into the option key each adapter reads.
 *
 * The channel config only stores `secretAlias`, so the saved form never carries a
 * credential. `buildImChannels` used to put every resolved value under
 * `options.webhookUrl`, which is the webhook providers' key but not Telegram's or
 * Bark's: a fully configured Telegram/Bark channel stayed "not configured" until
 * someone pasted the token into plain-text options. The mapping belongs here so
 * the boot path and the save-and-test path cannot diverge.
 */
import type { ImChannelKind } from '@ai-town/zone-gateway';

export function withResolvedImSecret(
  kind: ImChannelKind,
  resolvedSecret: string,
  storedOptions?: Record<string, string>,
): Record<string, string> {
  const base = { ...(storedOptions ?? {}) };
  if (kind === 'TELEGRAM') return { ...base, botToken: resolvedSecret };
  if (kind === 'BARK') return { ...base, deviceKey: resolvedSecret };
  return { ...base, webhookUrl: resolvedSecret };
}
