import { type ComponentRef, useEffect, useRef, useState } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import { Grid, Html, OrbitControls, Stars } from '@react-three/drei';
import { useTownStore } from '../store/townStore';
import { TownActors3D } from './TownActors3D';

function CameraController() {
  const controlsRef = useRef<ComponentRef<typeof OrbitControls>>(null);
  const focusTarget = useTownStore((s) => s.cameraFocusTarget);
  const clearFocus = useTownStore((s) => s.clearCameraFocus);

  useFrame((_, delta) => {
    if (!focusTarget || !controlsRef.current) return;
    const ctrl = controlsRef.current;
    const [tx, ty, tz] = focusTarget;
    const step = Math.min(1, delta * 5);
    ctrl.target.x += (tx - ctrl.target.x) * step;
    ctrl.target.y += (ty - ctrl.target.y) * step;
    ctrl.target.z += (tz - ctrl.target.z) * step;
    ctrl.update();

    const dist = Math.hypot(tx - ctrl.target.x, tz - ctrl.target.z);
    if (dist < 0.08) {
      clearFocus();
    }
  });

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enableDamping
      dampingFactor={0.08}
      minDistance={8}
      maxDistance={52}
      maxPolarAngle={Math.PI / 2.15}
    />
  );
}

function QuadrantFloorPlates({ pulseMode }: { pulseMode: 'full' | 'minimal' }) {
  const quadrants: Array<{
    key: string;
    label: string;
    pos: [number, number, number];
    size: [number, number];
    color: string;
  }> = [
    { key: 'north', label: '北区 · 能源记忆与档案', pos: [0, 0.01, -10.5], size: [22, 8], color: '#0ea5e9' },
    { key: 'west', label: '西区 · 万象感知与生活', pos: [-11.5, 0.01, 4], size: [9, 12], color: '#fb923c' },
    { key: 'east', label: '东区 · 造区技能与审计', pos: [11, 0.01, 3.5], size: [10, 13], color: '#10b981' },
    { key: 'south', label: '南区 · 动态业务大道', pos: [0, 0.01, 11.5], size: [18, 7.5], color: '#a855f7' },
  ];

  return (
    <group>
      <Grid
        position={[0, 0, 0]}
        args={[64, 64]}
        cellSize={1}
        cellThickness={0.5}
        cellColor="#0f2942"
        sectionSize={5}
        sectionThickness={1}
        sectionColor="#164e63"
        fadeDistance={48}
        infiniteGrid
      />

      {quadrants.map((q) => (
        <group key={q.key} position={q.pos}>
          <mesh rotation={[-Math.PI / 2, 0, 0]}>
            <planeGeometry args={q.size} />
            <meshBasicMaterial color={q.color} transparent opacity={0.055} />
          </mesh>
          {pulseMode === 'full' && (
            <Html position={[0, 0.15, q.size[1] / 2 - 0.6]} center distanceFactor={26} zIndexRange={[20, 0]}>
              <span className="px-2 py-0.5 rounded bg-slate-950/75 border border-slate-700/70 text-[10px] tracking-wider text-slate-300 whitespace-nowrap pointer-events-none">
                {q.label}
              </span>
            </Html>
          )}
        </group>
      ))}
    </group>
  );
}

export function TownCanvas3D() {
  const zones = useTownStore((s) => s.zones);
  const agents = useTownStore((s) => s.agents);
  const activeBridges = useTownStore((s) => s.activeBridges);
  const orbEvents = useTownStore((s) => s.orbEvents);
  const agentPulses = useTownStore((s) => s.agentPulses);
  const circuitTraffic = useTownStore((s) => s.circuitTraffic);
  const pulseMode = useTownStore((s) => s.pulseMode);
  const setInspectorTarget = useTownStore((s) => s.setInspectorTarget);
  const openAgentChat = useTownStore((s) => s.openAgentChat);
  const pruneExpiredVisuals = useTownStore((s) => s.pruneExpiredVisuals);

  const [tabVisible, setTabVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  );

  useEffect(() => {
    const onVisibilityChange = () => {
      setTabVisible(document.visibilityState === 'visible');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    if (!tabVisible) return;
    const timer = window.setInterval(() => {
      pruneExpiredVisuals();
    }, 150);
    return () => window.clearInterval(timer);
  }, [tabVisible, pruneExpiredVisuals]);

  return (
    <div className="absolute inset-0 w-full h-full">
      <Canvas
        frameloop={tabVisible ? 'always' : 'demand'}
        dpr={[1, 1.8]}
        camera={{ position: [0, 21, 27], fov: 46, near: 0.5, far: 160 }}
        gl={{ antialias: true, powerPreference: 'high-performance' }}
      >
        <color attach="background" args={['#030712']} />
        <fog attach="fog" args={['#030712', 36, 92]} />

        <ambientLight intensity={0.55} />
        <directionalLight position={[18, 28, 16]} intensity={1.25} color="#bae6fd" />
        <pointLight position={[0, 12, 0]} intensity={1.1} color="#38bdf8" distance={45} />

        <Stars radius={65} depth={30} count={1400} factor={3} saturation={0.2} fade speed={tabVisible ? 0.5 : 0} />
        <QuadrantFloorPlates pulseMode={pulseMode} />

        <TownActors3D
          zones={zones}
          agents={agents}
          activeBridges={activeBridges}
          orbEvents={orbEvents}
          agentPulses={agentPulses}
          circuitTraffic={circuitTraffic}
          pulseMode={pulseMode}
          tabVisible={tabVisible}
          onSelectZone={(zoneId) => setInspectorTarget({ kind: 'zone', zoneId })}
          onSelectAgent={(agentId) => {
            void openAgentChat(agentId);
          }}
        />

        <CameraController />
      </Canvas>
    </div>
  );
}
