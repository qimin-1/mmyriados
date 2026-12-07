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

  useEffect(() => {
    void hydrateInitialState();
  }, [hydrateInitialState]);

  useEffect(() => {
    const wsClient = new TownWsClient({
      onFrame: (frame) => applyWsFrame(frame),
      onStatusChange: (connected) => setWsConnected(connected),
    });
    wsClient.connect();
    return () => {
      wsClient.disconnect();
    };
  }, [applyWsFrame, setWsConnected, authUser]);

  return (
    <main className="relative w-screen h-screen overflow-hidden bg-slate-950">
      <TownCanvas3D />
      <TopHudBar />
      <BootstrapWizardModal />
      <HudPanelsModal />
      <BuildingModal />
      <AgentChatModal />
    </main>
  );
}

export default App;
