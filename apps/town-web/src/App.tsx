import { useEffect } from 'react';
import { townApi, TownWsClient } from './api/client';
import { BootstrapWizardModal } from './hud/BootstrapWizardModal';
import { HudPanelsModal } from './hud/HudPanelsModal';
import { TopHudBar } from './hud/TopHudBar';
import { RichFrameTray } from './hud/RichFrameTray';
import { ZoneEnvRebuildBar } from './hud/ZoneEnvRebuildBar';
import { AgentChatModal } from './inspector/AgentChatModal';
import { TownCanvas3D } from './scene3d/TownCanvas3D';
import { installUnauthorizedRedirect } from './store/auth-redirect';
import { useTownStore } from './store/townStore';
import { useVaultIntake } from './store/vaultIntakeStore';
import { useRichFrames } from './store/rich-frames';
import { applyRichFrame } from './store/rich-frames';
import { applyZoneEnvFrame } from './store/zone-env-progress';
import { BuildingModal } from './visualizers/BuildingModal';
import { VaultIntakeModal } from './visualizers/VaultIntakeModal';

export function App() {
  const hydrateInitialState = useTownStore((s) => s.hydrateInitialState);
  const applyWsFrame = useTownStore((s) => s.applyWsFrame);
  const setWsConnected = useTownStore((s) => s.setWsConnected);
  const authUser = useTownStore((s) => s.authUser);
  const authRequired = useTownStore((s) => s.authRequired);
  const authChecked = useTownStore((s) => s.authChecked);
  const hasSession = authChecked && !authRequired;
  const vaultIntake = useVaultIntake((s) => s.pending);
  const clearVaultIntake = useVaultIntake((s) => s.clear);

  useEffect(() => {
    // A 401 from any call drops the console back to the login screen (see the module).
    installUnauthorizedRedirect();
    void hydrateInitialState();
  }, [hydrateInitialState]);

  /*
   * Test hook: the two store entry points the browser gate drives.
   *
   * A gate has to inject a frame the server only sends when a zone genuinely lacks a
   * credential, and it must not create that condition on a live town. Exposing the
   * same handler the socket calls is the honest seam: the gate exercises the real
   * mapping rather than re-implementing it, and nothing here is reachable by a normal
   * user (it is a property on the window, not a route).
   */
  /*
   * Installed once, and everything it exposes reads the store on call.
   *
   * Depending on `applyWsFrame` meant the cleanup deleted `window.__townGate` and the
   * next render set it again — so a caller that grabbed the hook between the two saw
   * `undefined`. The R8 gate hit exactly that: the readiness check passed and the call
   * after it failed with "no hook". Reading through `getState()` removes the render
   * dependency, so the hook appears when the console mounts and stays.
   */
  useEffect(() => {
    const gate = {
      applyWsFrame: (frame: Parameters<typeof applyWsFrame>[0]) =>
        useTownStore.getState().applyWsFrame(frame),
      applyRichFrame,
      warRoom: () => useRichFrames.getState().activeWarRoom,
      /*
       * Opening a zone panel is a store write, not a scene interaction.
       *
       * `FoundryView` lives inside `BuildingModal`, which mounts only when
       * `activeInspectorTarget` names its zone. Reaching that by clicking a building
       * needs WebGL and a screen projection, so a headless gate had no way to open the
       * panel it is meant to check.
       */
      openZone: (zoneId: string) =>
        useTownStore.getState().setInspectorTarget({ kind: 'zone', zoneId }),
      /*
       * Read-back for the gate.
       *
       * Without it a gate sees only what reached the DOM, which mixes "the store
       * rejected the frame" with "the panel is not mounted" — two different failures
       * that looked identical while this hook was being built.
       */
      debug: () => {
        const s = useTownStore.getState();
        return {
          cyberpulseLines: s.cyberpulseLines.length,
          codeFlowLines: s.cyberpulseLines.filter((l) => l.lane === 'CODE_FLOW').length,
          lastLine: s.cyberpulseLines.at(-1)?.text ?? null,
          inspectorKind: s.activeInspectorTarget?.kind ?? null,
          inspectorZone:
            s.activeInspectorTarget?.kind === 'zone' ? s.activeInspectorTarget.zoneId : null,
        };
      },
    };
    /*
     * Installed for the page's lifetime, with no cleanup.
     *
     * Traced in a real browser: the hook existed, `openZone` succeeded, and 2.5s later
     * the property was gone — opening a zone panel replaces the console's tree, so the
     * owning component unmounts and the replacement does not run this effect. A helper
     * that disappears when the panel under test opens cannot verify that panel.
     *
     * Nothing here is reachable by a normal user: it is a property on the window, not a
     * route, and every entry point forwards to something the socket already calls.
     */
    (window as unknown as Record<string, unknown>)['__townGate'] = gate;
  }, []);

  useEffect(() => {
    // No session means the socket would be closed with 4001 immediately; the
    // reconnect loop then hammers the server for as long as the login screen is
    // up. Only open it once a session is actually established.
    if (!hasSession) {
      return;
    }
    const wsClient = new TownWsClient({
      // The rebuild bar owns three maintenance frames; everything else stays
      // with the town store. Both see the same socket.
      onFrame: (frame) => {
        applyZoneEnvFrame(frame.type, frame.payload);
        applyRichFrame(frame.type, frame.payload);
        applyWsFrame(frame);
      },
      onStatusChange: (connected) => setWsConnected(connected),
      // A handshake URL is logged by every proxy; spend a 90-second single-use
      // ticket there instead of the 30-day session cookie.
      mintTicket: () => townApi.mintWsTicket(),
    });
    wsClient.connect();
    return () => {
      wsClient.disconnect();
    };
  }, [applyWsFrame, setWsConnected, authUser, hasSession]);

  return (
    <main className="relative w-screen h-screen overflow-hidden bg-slate-950">
      {/*
        The gate is deliberately checked before the canvas mounts. The town
        store seeds itself with placeholder zones and agents, so rendering the
        scene first would paint a plausible-looking town for an unauthenticated
        visitor and only later cover it with a login dialog — the wrong thing to
        show, and a confusing one on a slow link.
      */}
      {hasSession ? (
        <>
          <TownCanvas3D />
          <TopHudBar />
          <ZoneEnvRebuildBar />
          <RichFrameTray />
          <HudPanelsModal />
          <BuildingModal />
          <AgentChatModal />
          {/* A build that needs a credential cannot proceed until it is entered. */}
          {vaultIntake ? (
            <VaultIntakeModal request={vaultIntake} onDone={clearVaultIntake} />
          ) : null}
        </>
      ) : null}
      <BootstrapWizardModal />
    </main>
  );
}

export default App;
