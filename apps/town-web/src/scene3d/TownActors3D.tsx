import { useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html, Line } from '@react-three/drei';
import type * as THREE from 'three';
import type { ActiveBridge, CyberpulseItem, OrbEvent, TownAgent, TownZone } from '../types/town';
import {
  ORB_COLORS,
  computeParabolicBridgeControlPoint,
  evalQuadraticBezier,
  getAgentOffsetInZone,
  getZoneWorldPos,
} from './townLayout';

interface BuildingActorProps {
  zone: TownZone;
  pulseMode: 'full' | 'minimal';
  onSelect: (zoneId: string) => void;
}

function BuildingActor({ zone, pulseMode, onSelect }: BuildingActorProps) {
  const [hovered, setHovered] = useState(false);
  const beaconRef = useRef<THREE.Mesh>(null);
  const style = zone.ui_schema_json?.building_style;
  const accent = style?.accent_hex ?? '#38bdf8';
  const height = Math.max(2.2, Math.min(8, style?.height_units ?? 3.8));
  const silhouette = style?.silhouette ?? 'module';
  const isSleeping = zone.runtime_status === 'SLEEPING' || zone.runtime_status === 'DISABLED';
  const isUnhealthy = zone.runtime_status === 'UNHEALTHY';
  const bodyColor = isUnhealthy ? '#7f1d1d' : isSleeping ? '#1e293b' : '#0f172a';
  const emissiveColor = isUnhealthy ? '#ef4444' : accent;

  useFrame((state) => {
    if (beaconRef.current && !isSleeping) {
      beaconRef.current.rotation.y = state.clock.elapsedTime * 0.9;
    }
  });

  const progress = zone.async_progress;

  return (
    <group
      position={[zone.grid_x, 0, zone.grid_z]}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(zone.zone_id);
      }}
      onPointerOver={(e) => {
        e.stopPropagation();
        setHovered(true);
        document.body.style.cursor = 'pointer';
      }}
      onPointerOut={() => {
        setHovered(false);
        document.body.style.cursor = 'auto';
      }}
    >
      {/* Base holographic plinth */}
      <mesh position={[0, 0.14, 0]}>
        <cylinderGeometry args={[1.95, 2.25, 0.28, silhouette === 'citadel' ? 8 : 6]} />
        <meshStandardMaterial
          color="#091124"
          emissive={emissiveColor}
          emissiveIntensity={hovered ? 0.65 : 0.25}
          metalness={0.7}
          roughness={0.25}
        />
      </mesh>

      {/* Main architectural silhouette */}
      {silhouette === 'radar' ? (
        <group>
          <mesh position={[0, height * 0.4, 0]}>
            <cylinderGeometry args={[0.45, 0.95, height * 0.8, 8]} />
            <meshStandardMaterial color={bodyColor} metalness={0.65} roughness={0.3} />
          </mesh>
          <mesh ref={beaconRef} position={[0, height * 0.88, 0]} rotation={[0.45, 0, 0]}>
            <coneGeometry args={[1.15, 0.65, 16, 1, true]} />
            <meshStandardMaterial
              color={emissiveColor}
              emissive={emissiveColor}
              emissiveIntensity={0.8}
              wireframe
            />
          </mesh>
        </group>
      ) : silhouette === 'vault' || silhouette === 'citadel' ? (
        <group>
          <mesh position={[0, height * 0.5, 0]}>
            <cylinderGeometry args={[1.25, 1.5, height, 8]} />
            <meshStandardMaterial color={bodyColor} metalness={0.75} roughness={0.25} />
          </mesh>
          <mesh ref={beaconRef} position={[0, height + 0.55, 0]}>
            <octahedronGeometry args={[0.62, 0]} />
            <meshStandardMaterial
              color={emissiveColor}
              emissive={emissiveColor}
              emissiveIntensity={hovered ? 1.4 : 0.9}
            />
          </mesh>
        </group>
      ) : silhouette === 'nexus' ? (
        <group>
          <mesh position={[0, height * 0.45, 0]}>
            <boxGeometry args={[2.1, height * 0.85, 2.1]} />
            <meshStandardMaterial color={bodyColor} metalness={0.7} roughness={0.25} />
          </mesh>
          <mesh ref={beaconRef} position={[0, height * 0.95, 0]} rotation={[Math.PI / 2, 0, 0]}>
            <torusGeometry args={[0.95, 0.1, 10, 24]} />
            <meshStandardMaterial color={emissiveColor} emissive={emissiveColor} emissiveIntensity={1.0} />
          </mesh>
        </group>
      ) : (
        <group>
          <mesh position={[0, height * 0.5, 0]}>
            <boxGeometry args={[2.2, height, 2.2]} />
            <meshStandardMaterial color={bodyColor} metalness={0.65} roughness={0.3} />
          </mesh>
          <mesh position={[0, height + 0.08, 0]}>
            <boxGeometry args={[2.32, 0.14, 2.32]} />
            <meshStandardMaterial
              color={emissiveColor}
              emissive={emissiveColor}
              emissiveIntensity={hovered ? 1.3 : 0.7}
            />
          </mesh>
        </group>
      )}

      {/* Async job exterior charging pillar */}
      {typeof progress === 'number' && progress >= 0 && (
        <group position={[1.55, 0.2, 1.35]}>
          <mesh position={[0, 1.25, 0]}>
            <boxGeometry args={[0.24, 2.5, 0.24]} />
            <meshStandardMaterial color="#1e293b" transparent opacity={0.65} />
          </mesh>
          <mesh position={[0, Math.max(0.15, (progress / 100) * 1.25), 0]}>
            <boxGeometry args={[0.28, Math.max(0.2, (progress / 100) * 2.5), 0.28]} />
            <meshStandardMaterial color="#22d3ee" emissive="#22d3ee" emissiveIntensity={1.2} />
          </mesh>
        </group>
      )}

      {/* Building Floating Nameplate */}
      {(pulseMode === 'full' || hovered) && (
        <Html position={[0, height + 1.35, 0]} center distanceFactor={20} zIndexRange={[20, 0]}>
          <button
            type="button"
            onClick={() => onSelect(zone.zone_id)}
            className="px-2 py-0.5 rounded-full text-[11px] font-medium whitespace-nowrap border transition-colors cursor-pointer bg-slate-950/85 text-slate-100 hover:bg-sky-950/90"
            style={{ borderColor: emissiveColor }}
          >
            {zone.display_name}
            {isSleeping ? ' · 休眠' : ''}
          </button>
        </Html>
      )}
    </group>
  );
}

interface AgentAvatarProps {
  agent: TownAgent;
  position: [number, number, number];
  pulse?: CyberpulseItem;
  pulseMode: 'full' | 'minimal';
  tabVisible: boolean;
  onSelect: (agentId: string) => void;
}

const ROLE_COLORS: Record<string, string> = {
  MAYOR: '#facc15',
  CURATOR: '#a855f7',
  NEXUS_CONDUCTOR: '#c084fc',
  SENTINEL: '#fb923c',
  ZONE_MANAGER: '#f43f5e',
  AUDITOR_MECHANIC: '#22d3ee',
  WORKER_NPC: '#38bdf8',
  MINISTRY_DIRECTOR: '#60a5fa',
  SKILL_HUNTER: '#10b981',
};

function AgentAvatar({ agent, position, pulse, pulseMode, tabVisible, onSelect }: AgentAvatarProps) {
  const ringRef = useRef<THREE.Mesh>(null);
  const bodyRef = useRef<THREE.Group>(null);
  const [hovered, setHovered] = useState(false);

  const isActive =
    agent.lifecycle_state === 'ACTIVE_STEP' ||
    agent.lifecycle_state === 'CONNECTING' ||
    agent.lifecycle_state === 'DISPATCHED' ||
    agent.lifecycle_state === 'VERIFY_PENDING' ||
    (pulse !== undefined && Date.now() - pulse.updatedAt < 4000);

  const color = ROLE_COLORS[agent.role] ?? '#38bdf8';

  useFrame((state) => {
    if (!tabVisible) return;
    if (ringRef.current && isActive) {
      ringRef.current.rotation.z = state.clock.elapsedTime * 2.4;
      const s = 1 + Math.sin(state.clock.elapsedTime * 5) * 0.08;
      ringRef.current.scale.set(s, s, 1);
    }
    if (bodyRef.current) {
      bodyRef.current.position.y = isActive
        ? 0.65 + Math.sin(state.clock.elapsedTime * 4) * 0.09
        : 0.65;
    }
  });

  return (
    <group
      position={position}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(agent.agent_id);
      }}
      onPointerOver={(e) => {
        e.stopPropagation();
        setHovered(true);
        document.body.style.cursor = 'pointer';
      }}
      onPointerOut={() => {
        setHovered(false);
        document.body.style.cursor = 'auto';
      }}
    >
      {/* JARVIS thinking pulse ring */}
      <mesh ref={ringRef} position={[0, 0.08, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[0.45, isActive ? 0.72 : 0.56, 24]} />
        <meshBasicMaterial
          color={isActive ? '#22d3ee' : color}
          transparent
          opacity={isActive ? 0.92 : 0.35}
        />
      </mesh>

      {/* Stylized holographic avatar */}
      <group ref={bodyRef} position={[0, 0.65, 0]}>
        <mesh position={[0, 0, 0]}>
          <capsuleGeometry args={[0.22, 0.42, 6, 12]} />
          <meshStandardMaterial
            color="#0f172a"
            emissive={color}
            emissiveIntensity={hovered || isActive ? 0.9 : 0.4}
            metalness={0.6}
            roughness={0.25}
          />
        </mesh>
        <mesh position={[0, 0.46, 0]}>
          <sphereGeometry args={[0.18, 12, 12]} />
          <meshStandardMaterial color={color} emissive={color} emissiveIntensity={0.8} />
        </mesh>
      </group>

      {(pulseMode === 'full' || hovered || isActive) && (
        <Html position={[0, 1.75, 0]} center distanceFactor={16} zIndexRange={[20, 0]}>
          <div className="flex flex-col items-center gap-0.5 pointer-events-none">
            <span className="px-1.5 py-0.5 rounded bg-slate-950/85 border border-sky-400/40 text-[10px] text-sky-100 whitespace-nowrap">
              {agent.display_name}
            </span>
            {isActive && pulse?.stageText && pulseMode === 'full' && (
              <span className="px-1.5 py-0.5 rounded bg-cyan-950/90 border border-cyan-400/50 text-[9px] text-cyan-200 whitespace-nowrap">
                ⚡ {pulse.stageText} {pulse.rateTps > 0 ? `(${pulse.rateTps.toFixed(1)} t/s)` : ''}
              </span>
            )}
          </div>
        </Html>
      )}
    </group>
  );
}

function ParabolicBridgeMesh({
  bridge,
  zonesById,
}: {
  bridge: ActiveBridge;
  zonesById: Map<string, TownZone>;
}) {
  const fromZone = zonesById.get(bridge.fromZoneId);
  const toZone = zonesById.get(bridge.toZoneId);

  const points = useMemo(() => {
    if (!fromZone || !toZone) return [];
    const p0: [number, number, number] = [fromZone.grid_x, 2.2, fromZone.grid_z];
    const p2: [number, number, number] = [toZone.grid_x, 2.2, toZone.grid_z];
    const p1 = computeParabolicBridgeControlPoint(p0, p2);
    const pts: Array<[number, number, number]> = [];
    const segments = 24;
    for (let i = 0; i <= segments; i += 1) {
      pts.push(evalQuadraticBezier(p0, p1, p2, i / segments));
    }
    return pts;
  }, [fromZone, toZone]);

  if (points.length < 2) return null;

  return (
    <Line
      points={points}
      color={bridge.bridgeColor || '#38bdf8'}
      lineWidth={bridge.plane === 'INSPECTION' ? 2.8 : 2.0}
      transparent
      opacity={0.88}
    />
  );
}

function EnergyOrbActor({
  orb,
  zonesById,
  tabVisible,
}: {
  orb: OrbEvent;
  zonesById: Map<string, TownZone>;
  tabVisible: boolean;
}) {
  const meshRef = useRef<THREE.Mesh>(null);
  const fromZone = zonesById.get(orb.fromZoneId);
  const toZone = zonesById.get(orb.toZoneId);

  const curve = useMemo(() => {
    if (!fromZone || !toZone) return null;
    const p0: [number, number, number] = [fromZone.grid_x, 2.2, fromZone.grid_z];
    const p2: [number, number, number] = [toZone.grid_x, 2.2, toZone.grid_z];
    const p1 = computeParabolicBridgeControlPoint(p0, p2);
    return { p0, p1, p2 };
  }, [fromZone, toZone]);

  useFrame(() => {
    if (!tabVisible || !meshRef.current || !curve) return;
    const elapsed = (Date.now() - orb.createdAt) / 2200;
    const t = Math.min(1, Math.max(0, elapsed));
    const [x, y, z] = evalQuadraticBezier(curve.p0, curve.p1, curve.p2, t);
    meshRef.current.position.set(x, y, z);
  });

  if (!curve) return null;
  const color = ORB_COLORS[orb.orbType] ?? '#38bdf8';

  return (
    <mesh ref={meshRef} position={curve.p0}>
      <sphereGeometry args={[0.32, 12, 12]} />
      <meshStandardMaterial color={color} emissive={color} emissiveIntensity={1.6} />
    </mesh>
  );
}

function CircuitRoads({
  zones,
  circuitTraffic,
  pulseMode,
  tabVisible,
}: {
  zones: TownZone[];
  circuitTraffic: Record<string, number>;
  pulseMode: 'full' | 'minimal';
  tabVisible: boolean;
}) {
  const pulseRef = useRef<THREE.Group>(null);

  useFrame((state) => {
    if (!tabVisible || pulseMode !== 'full' || !pulseRef.current) return;
    pulseRef.current.children.forEach((child, idx) => {
      const t = ((state.clock.elapsedTime * 0.45 + idx * 0.17) % 1);
      const start = child.userData.start as [number, number, number] | undefined;
      const end = child.userData.end as [number, number, number] | undefined;
      if (start && end) {
        child.position.set(
          start[0] + (end[0] - start[0]) * t,
          0.08,
          start[2] + (end[2] - start[2]) * t,
        );
      }
    });
  });

  const citadel = zones.find((z) => z.zone_id === 'zone.citadel') ?? zones[0];
  if (!citadel) return null;
  const origin = getZoneWorldPos(citadel);

  return (
    <group>
      {zones
        .filter((z) => z.zone_id !== citadel.zone_id)
        .map((z) => {
          const dest = getZoneWorldPos(z);
          const traffic = circuitTraffic[z.zone_id] ?? 0.2;
          return (
            <Line
              key={`road-${z.zone_id}`}
              points={[
                [origin[0], 0.04, origin[2]],
                [dest[0], 0.04, dest[2]],
              ]}
              color={traffic > 0.5 ? '#22d3ee' : '#1e3a5f'}
              lineWidth={traffic > 0.5 ? 1.8 : 1.1}
              transparent
              opacity={0.7}
            />
          );
        })}

      {pulseMode === 'full' && (
        <group ref={pulseRef}>
          {zones
            .filter((z) => z.zone_id !== citadel.zone_id)
            .map((z) => {
              const dest = getZoneWorldPos(z);
              return (
                <mesh
                  key={`pulse-dot-${z.zone_id}`}
                  userData={{ start: origin, end: dest }}
                  position={[origin[0], 0.08, origin[2]]}
                >
                  <boxGeometry args={[0.24, 0.06, 0.24]} />
                  <meshBasicMaterial color="#38bdf8" />
                </mesh>
              );
            })}
        </group>
      )}
    </group>
  );
}

export interface TownActors3DProps {
  zones: TownZone[];
  agents: TownAgent[];
  activeBridges: ActiveBridge[];
  orbEvents: OrbEvent[];
  agentPulses: Record<string, CyberpulseItem>;
  circuitTraffic: Record<string, number>;
  pulseMode: 'full' | 'minimal';
  tabVisible: boolean;
  onSelectZone: (zoneId: string) => void;
  onSelectAgent: (agentId: string) => void;
}

export function TownActors3D({
  zones,
  agents,
  activeBridges,
  orbEvents,
  agentPulses,
  circuitTraffic,
  pulseMode,
  tabVisible,
  onSelectZone,
  onSelectAgent,
}: TownActors3DProps) {
  const zonesById = useMemo(() => new Map(zones.map((z) => [z.zone_id, z])), [zones]);

  const agentPlacements = useMemo(() => {
    const countsByZone = new Map<string, number>();
    return agents.map((agent) => {
      const targetZone = zonesById.get(agent.current_zone_id) ?? zonesById.get(agent.home_zone_id) ?? zones[0];
      const zoneId = targetZone?.zone_id ?? 'zone.citadel';
      const idx = countsByZone.get(zoneId) ?? 0;
      countsByZone.set(zoneId, idx + 1);
      const base = targetZone ? getZoneWorldPos(targetZone) : ([0, 0, 0] as [number, number, number]);
      const offset = getAgentOffsetInZone(idx);
      const pos: [number, number, number] = [base[0] + offset[0], 0, base[2] + offset[2]];
      return { agent, pos };
    });
  }, [agents, zones, zonesById]);

  return (
    <group>
      <CircuitRoads
        zones={zones}
        circuitTraffic={circuitTraffic}
        pulseMode={pulseMode}
        tabVisible={tabVisible}
      />

      {zones.map((zone) => (
        <BuildingActor
          key={zone.zone_id}
          zone={zone}
          pulseMode={pulseMode}
          onSelect={onSelectZone}
        />
      ))}

      {agentPlacements.map(({ agent, pos }) => (
        <AgentAvatar
          key={agent.agent_id}
          agent={agent}
          position={pos}
          pulse={agentPulses[agent.agent_id]}
          pulseMode={pulseMode}
          tabVisible={tabVisible}
          onSelect={onSelectAgent}
        />
      ))}

      {activeBridges.map((bridge) => (
        <ParabolicBridgeMesh key={bridge.id} bridge={bridge} zonesById={zonesById} />
      ))}

      {orbEvents.map((orb) => (
        <EnergyOrbActor key={orb.id} orb={orb} zonesById={zonesById} tabVisible={tabVisible} />
      ))}
    </group>
  );
}
