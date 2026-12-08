import { useEffect } from 'react';
import { TownWsClient } from './api/client';
import { BootstrapWizardModal } from './hud/BootstrapWizardModal';
import { HudPanelsModal } from './hud/HudPanelsModal';
import { TopHudBar } from './hud/TopHudBar';
import { AgentChatModal } from './inspector/AgentChatModal';
import { TownCanvas3D } from './scene3d/TownCanvas3D';
import { useTownStore } from './store/townStore';
import { BuildingModal } from './visualizers/BuildingModal';

export function App() {
  const hydrateInitialState = useTownStore((s) => s.hydrateInitialState);
  const applyWsFrame = useTownStore((s) => s.applyWsFrame);
  const setWsConnected = useTownStore((s) => s.setWsConnected);
  const authUser = useTownStore((s) => s.authUser);
  const authRequired = useTownStore((s) => s.authRequired);
  const authChecked = useTownStore((s) => s.authChecked);
  const hasSession = authChecked && !authRequired;

  useEffect(() => {
    void hydrateInitialState();
  }, [hydrateInitialState]);

  useEffect(() => {
    // No session means the socket would be closed with 4001 immediately; the
    // reconnect loop then hammers the server for as long as the login screen is
    // up. Only open it once a session is actually established.
    if (!hasSession) {
      return;
    }
    const wsClient = new TownWsClient({
      onFrame: (frame) => applyWsFrame(frame),
      onStatusChange: (connected) => setWsConnected(connected),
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
          <HudPanelsModal />
          <BuildingModal />
          <AgentChatModal />
        </>
      ) : null}
      <BootstrapWizardModal />
    </main>
  );
}

export default App;
