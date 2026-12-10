import { useEffect } from 'react';
import { townApi, TownWsClient } from './api/client';
import { BootstrapWizardModal } from './hud/BootstrapWizardModal';
import { HudPanelsModal } from './hud/HudPanelsModal';
import { TopHudBar } from './hud/TopHudBar';
import { RichFrameTray } from './hud/RichFrameTray';
import { ZoneEnvRebuildBar } from './hud/ZoneEnvRebuildBar';
import { AgentChatModal } from './inspector/AgentChatModal';
import { TownCanvas3D } from './scene3d/TownCanvas3D';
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
  useEffect(() => {
    const gate = {
      applyWsFrame,
      applyRichFrame,
      warRoom: () => useRichFrames.getState().activeWarRoom,
    };
    (window as unknown as Record<string, unknown>)['__townGate'] = gate;
    return () => {
      delete (window as unknown as Record<string, unknown>)['__townGate'];
    };
  }, [applyWsFrame]);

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
