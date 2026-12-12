/**
 * Bridges a 401 from the shared fetch wrapper to the store's logged-out state.
 *
 * Measured: after a session was revoked, every panel showed its own error toast and the
 * console stayed fully rendered but useless — nothing returned the user to the login form.
 *
 * Lives in its own module because `townStore.ts` sits at the 800-line rail and because the
 * API layer must not import the store (that would be circular).
 */
import { setUnauthorizedHandler } from '../api/request';
import { useTownStore } from './townStore';

/** Installs the handler once, at app start. Repeated calls are harmless. */
export function installUnauthorizedRedirect(): void {
  setUnauthorizedHandler(() => {
    useTownStore.setState({ authRequired: true, authUser: null, authChecked: true });
  });
}
