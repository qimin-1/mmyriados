import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html, Line } from '@react-three/drei';
import * as THREE from 'three';
import type { ActiveBridge, CyberpulseItem, OrbEvent, TownAgent, TownZone } from '../types/town';
import { AssistBeam, Sandglass, WarRoomBubble } from './TownStateMarkers';
import { useRichFrames } from '../store/rich-frames';
import type { WorldState } from '../world/useWorld';
import type { Quality } from './quality';
import { buildDistrict, buildShared, type KitShared } from './buildings';
import { buildLandscape, type Landscape } from './landscape';
import { kitForZone, seedForZone } from './kitBridge';
import {
  ORB_COLORS,
  computeParabolicBridgeControlPoint,
  evalQuadraticBezier,
  getAgentOffsetInZone,
  getZoneWorldPos,
} from './townLayout';

/**
 * World scale of the diorama: one logical grid cell is this many world units.
 *
 * The kits and landscape were authored for plots 400 units across; the town's grid cells are
 * single digits apart, so they are spread and then scaled up into the range the kits expect.
 */
export const CELL = 400;
const PLOT = 340;

/** World position of a zone on the diorama board. */
function worldPos(zone: Pick<TownZone, 'grid_x' | 'grid_z'>): [number, number, number] {
  const p = getZoneWorldPos(zone);
  return [p[0] * CELL, 0, p[2] * CELL];
}

/**
 * Compact nameplate text.
 *
 * Zones created through the foundry store the whole wish sentence as their display name
 * ("Foundry Wish: 做一个统计文本的命令行工具：接收一个字符串参数 text…"), so an unclamped plate
 * stretches across the district. The full text stays on the hover plate and in the inspector.
 */
function shortName(displayName: string): string {
  const head = displayName.split('·')[0]?.trim() || displayName;
  const withoutPrefix = head.replace(/^Foundry Wish:\s*/i, '');
  const text = withoutPrefix.length > 0 ? withoutPrefix : head;
  return text.length <= 12 ? text : `${text.slice(0, 11)}…`;
}

interface BuildingActorProps {
  zone: TownZone;
  shared: KitShared;
  pulseMode: 'full' | 'minimal';
  /** The live world, so the windows follow the light without a re-render per frame. */
  world: React.RefObject<WorldState>;
  onSelect: (zoneId: string) => void;
}

function BuildingActor({ zone, shared, pulseMode, world, onSelect }: BuildingActorProps) {
  const [hovered, setHovered] = useState(false);
  const style = zone.ui_schema_json?.building_style;
  const accent = style?.accent_hex ?? '#38bdf8';
  const isSleeping = zone.runtime_status === 'SLEEPING' || zone.runtime_status === 'DISABLED';
  const isUnhealthy = zone.runtime_status === 'UNHEALTHY';

  const built = useMemo(
    () => buildDistrict(kitForZone(zone), PLOT, seedForZone(zone), shared),
    [zone.zone_id, shared],
  );

  /*
   * A kit is a plain THREE.Group handed to `<primitive>`. R3F applies props to the object it is
   * given and never walks inside it, so nothing in the kit's subtree is registered with the
   * shadow pass — which is why buildings cast no shadow while the landscape's trees did.
   *
   * This has to run after the group is mounted: flags set while the kit is still being built are
   * overwritten when R3F applies its own props.
   */
  useLayoutEffect(() => {
    built.group.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
    });
  }, [built]);

  // Lit windows follow the light; a sleeping zone keeps them dark. Read per frame rather than from
  // a prop: the glow eases through dusk, and a prop would make every building re-render each time
  // the hour moved.
  useFrame(() => {
    const glow = world.current?.params.windowGlow ?? 0;
    const level = isSleeping ? 0 : glow;
    for (const m of built.windowMats) m.emissiveIntensity = level;
  });

  useEffect(
    () => () => {
      built.group.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.geometry instanceof THREE.BufferGeometry) mesh.geometry.dispose();
      });
    },
    [built],
  );

  const pos = worldPos(zone);
  const progress = zone.async_progress;

  return (
    <group
      position={pos}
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
      <primitive object={built.group} />

      {/* Status ring on the ground: the one cue that survives at overview distance. */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 2, 0]}>
        <ringGeometry args={[PLOT * 0.62, PLOT * 0.66, 64]} />
        <meshBasicMaterial
          color={isUnhealthy ? '#ef4444' : accent}
          transparent
          opacity={isSleeping ? 0.12 : hovered ? 0.85 : 0.4}
          depthWrite={false}
        />
      </mesh>

      {/* Async job progress pillar beside the building */}
      {typeof progress === 'number' && progress >= 0 && (
        <group position={[PLOT * 0.42, 0, PLOT * 0.42]}>
          <mesh position={[0, 60, 0]}>
            <boxGeometry args={[16, 120, 16]} />
            <meshStandardMaterial color="#334155" transparent opacity={0.5} />
          </mesh>
          <mesh position={[0, Math.max(8, (progress / 100) * 60), 0]}>
            <boxGeometry args={[20, Math.max(16, (progress / 100) * 120), 20]} />
            <meshStandardMaterial color="#22d3ee" emissive="#22d3ee" emissiveIntensity={1.6} />
          </mesh>
        </group>
      )}

      {(hovered || (pulseMode === 'full' && !isSleeping)) && (
        <Html position={[0, built.height + 90, 0]} center distanceFactor={4200} zIndexRange={[20, 0]}>
          <button
            type="button"
            onClick={() => onSelect(zone.zone_id)}
            className="px-2 py-0.5 rounded-full text-[11px] font-medium whitespace-nowrap border transition-colors cursor-pointer bg-white/92 on-accent hover:bg-white shadow-sm backdrop-blur-sm"
            style={{ borderColor: accent }}
          >
            {hovered ? zone.display_name : shortName(zone.display_name)}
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

/**
 * Scale of the avatar relative to the kit-authored world units.
 *
 * The figure is modelled about 1 unit tall and a plot is 340 units across. At the old scale of 26
 * it stood 26 units high next to buildings 200 to 700 units tall, and from the overview camera
 * 5,000 units away that is about six pixels — too small to see, which is why the townsfolk
 * vanished when the scene moved to the diorama kits.
 *
 * 70 puts a figure at about a fifth of a small building's height. That is a caricature, not a
 * literal scale, and it is the same trade the buildings themselves make: the point is that the
 * people are legible from the overview.
 *
 * The figure is also scaled up further with camera distance in `AgentAvatar`, so zooming out to
 * frame the whole board does not shrink the people back into specks.
 */
const AVATAR = 70;

/**
 * The state badge an agent wears, if any (spec 2.1 / 4.2 / 8.3 #8).
 *
 * Every one of these states was previously indistinguishable from IDLE in the scene:
 * a worker waiting behind a full slot, one parked on async work, one stopped by budget,
 * one waiting for approval, and one awaiting verification all stood there looking the
 * same. The badge is the whole difference between "the town is idle" and "the town is
 * blocked on you".
 */
function stateBadge(
  agent: { lifecycle_state?: string; waiting_for_zone_id?: string | null; queued_since?: string | null },
  queuePosition: number | undefined,
): { label: string; tone: string } | null {
  switch (agent.lifecycle_state) {
    case 'SUSPENDED_QUOTA':
      return { label: '⏸ 配额暂停', tone: 'border-amber-400/60 bg-amber-950/85 text-amber-200' };
    case 'SUSPENDED_APPROVAL':
      return { label: '🖊 待批示', tone: 'border-rose-400/60 bg-rose-950/85 text-rose-200' };
    case 'SUSPENDED_HUMAN_ASSIST':
      return { label: '🆘 待人工', tone: 'border-amber-300/70 bg-amber-900/85 text-amber-100' };
    case 'WAITING_ASYNC':
      return { label: '⏳ 后台作业', tone: 'border-violet-400/60 bg-violet-950/85 text-violet-200' };
    case 'VERIFY_PENDING':
      return { label: '🟢 待验货', tone: 'border-emerald-400/60 bg-emerald-950/85 text-emerald-200' };
    case 'DISPATCHED':
      // Queued at a door: the position is the useful number, not the state name.
      if (agent.waiting_for_zone_id) {
        return {
          label: queuePosition !== undefined ? `⏸ 排队 #${String(queuePosition)}` : '⏸ 排队',
          tone: 'border-sky-400/60 bg-sky-950/85 text-sky-200',
        };
      }
      return null;
    default:
      return null;
  }
}

function AgentAvatar({
  agent,
  position,
  pulse,
  pulseMode,
  tabVisible,
  onSelect,
  queuePosition,
}: AgentAvatarProps & { queuePosition?: number }) {
  const ringRef = useRef<THREE.Mesh>(null);
  const bodyRef = useRef<THREE.Group>(null);
  const rootRef = useRef<THREE.Group>(null);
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
    const t = state.clock.elapsedTime;
    if (ringRef.current && isActive) {
      ringRef.current.rotation.z = t * 2.4;
      const s = 1 + Math.sin(t * 5) * 0.08;
      ringRef.current.scale.set(s, s, 1);
    }
    if (bodyRef.current) {
      bodyRef.current.position.y = isActive
        ? 0.65 + Math.sin(t * 4) * 0.09
        : 0.65;
    }
    /*
     * Hold a minimum apparent size as the camera pulls back.
     *
     * A figure scaled only in world units shrinks to nothing when the whole board is framed, which
     * is the one view where the people matter most — it is where you see who is where. So the
     * scale grows with distance beyond a reference point, at a rate below linear: the figure
     * still recedes, but never below about twelve pixels.
     */
    if (rootRef.current) {
      const dist = state.camera.position.distanceTo(
        new THREE.Vector3(position[0], position[1], position[2]),
      );
      const boost = Math.min(2.6, Math.max(1, dist / 2600));
      const s = AVATAR * boost;
      rootRef.current.scale.setScalar(s);
    }
  });

  return (
    <group
      ref={rootRef}
      position={position}
      scale={AVATAR}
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
      <mesh ref={ringRef} position={[0, 0.08, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[0.45, isActive ? 0.72 : 0.56, 24]} />
        <meshBasicMaterial
          color={isActive ? '#22d3ee' : color}
          transparent
          opacity={isActive ? 0.92 : 0.5}
        />
      </mesh>

      {/*
        A sandglass over a worker parked on a background job (spec §2.1).
        The nameplate says "⏳ 后台作业"; the glass says it to someone reading the
        board rather than the label — and it turns, because the job is still running.
      */}
      {agent.lifecycle_state === 'WAITING_ASYNC' ? <Sandglass /> : null}
      {/*
        A gold beam for a worker blocked on a person (spec §8.3 #8).
        This is the one state where nothing moves until the owner acts, so it is the
        one that has to be visible from any camera angle and above the buildings.
      */}
      {agent.lifecycle_state === 'SUSPENDED_HUMAN_ASSIST' ? <AssistBeam /> : null}

      <group ref={bodyRef} position={[0, 0.65, 0]}>
        {/*
          A figure, not a capsule. At overview distance a capsule reads as a pill; two legs, a
          torso, two arms and a head read as a person, which is the whole point of drawing them.
          The model is about one unit tall and stands with its feet at the group origin.
        */}
        {/* legs */}
        <mesh position={[-0.09, -0.3, 0]} castShadow>
          <capsuleGeometry args={[0.075, 0.26, 4, 8]} />
          <meshStandardMaterial color="#1e293b" roughness={0.7} />
        </mesh>
        <mesh position={[0.09, -0.3, 0]} castShadow>
          <capsuleGeometry args={[0.075, 0.26, 4, 8]} />
          <meshStandardMaterial color="#1e293b" roughness={0.7} />
        </mesh>
        {/* torso, in the role's colour */}
        <mesh position={[0, 0.04, 0]} castShadow>
          <capsuleGeometry args={[0.17, 0.24, 6, 12]} />
          <meshStandardMaterial
            color="#f8fafc"
            emissive={color}
            emissiveIntensity={hovered || isActive ? 0.8 : 0.35}
            metalness={0.1}
            roughness={0.4}
          />
        </mesh>
        {/* arms */}
        <mesh position={[-0.24, 0.02, 0]} rotation={[0, 0, 0.22]} castShadow>
          <capsuleGeometry args={[0.055, 0.22, 4, 8]} />
          <meshStandardMaterial color="#e2e8f0" roughness={0.6} />
        </mesh>
        <mesh position={[0.24, 0.02, 0]} rotation={[0, 0, -0.22]} castShadow>
          <capsuleGeometry args={[0.055, 0.22, 4, 8]} />
          <meshStandardMaterial color="#e2e8f0" roughness={0.6} />
        </mesh>
        {/* head */}
        <mesh position={[0, 0.4, 0]} castShadow>
          <sphereGeometry args={[0.15, 14, 14]} />
          <meshStandardMaterial color={color} emissive={color} emissiveIntensity={0.6} />
        </mesh>
      </group>

      {(hovered || isActive || stateBadge(agent, queuePosition) !== null) && (
        <Html position={[0, 1.75, 0]} center distanceFactor={4200} zIndexRange={[20, 0]}>
          <div className="flex flex-col items-center gap-0.5 pointer-events-none">
            <span className="px-1.5 py-0.5 rounded bg-white/92 border border-slate-300 text-[10px] on-accent whitespace-nowrap shadow-sm">
              {agent.display_name}
            </span>
            {(() => {
              const badge = stateBadge(agent, queuePosition);
              if (!badge) return null;
              return (
                <span
                  className={`px-1.5 py-0.5 rounded border text-[9px] whitespace-nowrap ${badge.tone}`}
                >
                  {badge.label}
                </span>
              );
            })()}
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
    const a = worldPos(fromZone);
    const b = worldPos(toZone);
    const p0: [number, number, number] = [a[0], 240, a[2]];
    const p2: [number, number, number] = [b[0], 240, b[2]];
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
      lineWidth={bridge.plane === 'INSPECTION' ? 3.4 : 2.4}
      transparent
      opacity={0.9}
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
    const a = worldPos(fromZone);
    const b = worldPos(toZone);
    const p0: [number, number, number] = [a[0], 240, a[2]];
    const p2: [number, number, number] = [b[0], 240, b[2]];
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
      <sphereGeometry args={[46, 16, 16]} />
      <meshStandardMaterial color={color} emissive={color} emissiveIntensity={2.4} />
    </mesh>
  );
}

/**
 * Circuit roads: a line from the citadel to every other zone, with a pulse travelling along it.
 *
 * These are the town's data links, not decoration — they were dropped when the scene was rebuilt
 * around the diorama kits and their absence is what made the town look disconnected.
 */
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
      const t = (state.clock.elapsedTime * 0.35 + idx * 0.17) % 1;
      const start = child.userData.start as [number, number, number] | undefined;
      const end = child.userData.end as [number, number, number] | undefined;
      if (start && end) {
        child.position.set(
          start[0] + (end[0] - start[0]) * t,
          14,
          start[2] + (end[2] - start[2]) * t,
        );
      }
    });
  });

  const citadel = zones.find((z) => z.zone_id === 'zone.citadel') ?? zones[0];
  if (!citadel) return null;
  const origin = worldPos(citadel);
  const others = zones.filter((z) => z.zone_id !== citadel.zone_id);

  return (
    <group>
      {others.map((z) => {
        const dest = worldPos(z);
        const traffic = circuitTraffic[z.zone_id] ?? 0.2;
        return (
          <Line
            key={`road-${z.zone_id}`}
            points={[
              [origin[0], 6, origin[2]],
              [dest[0], 6, dest[2]],
            ]}
            color={traffic > 0.5 ? '#22d3ee' : '#3b82f6'}
            lineWidth={traffic > 0.5 ? 3 : 2}
            transparent
            opacity={traffic > 0.5 ? 0.85 : 0.5}
          />
        );
      })}

      {pulseMode === 'full' && (
        <group ref={pulseRef}>
          {others.map((z) => {
            const dest = worldPos(z);
            return (
              <mesh
                key={`pulse-${z.zone_id}`}
                userData={{ start: origin, end: dest }}
                position={[origin[0], 14, origin[2]]}
              >
                <sphereGeometry args={[16, 12, 12]} />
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
  /** The live world, read per frame so the town follows the season and the weather. */
  world: React.RefObject<WorldState>;
  /** How much rendering the device can afford. */
  quality: Quality;
  zones: TownZone[];
  agents: TownAgent[];
  activeBridges: ActiveBridge[];
  orbEvents: OrbEvent[];
  agentPulses: Record<string, CyberpulseItem>;
  circuitTraffic: Record<string, number>;
  pulseMode: 'full' | 'minimal';
  tabVisible: boolean;
  /** Sun direction, so the lake's highlight agrees with the shadows. */
  sunDirection: THREE.Vector3;
  onSelectZone: (zoneId: string) => void;
  onSelectAgent: (agentId: string) => void;
}

export function TownActors3D({
  world,
  quality,
  zones,
  agents,
  activeBridges,
  orbEvents,
  agentPulses,
  circuitTraffic,
  pulseMode,
  tabVisible,
  sunDirection,
  onSelectZone,
  onSelectAgent,
}: TownActors3DProps) {
  const shared = useMemo(() => buildShared(), []);
  const zonesById = useMemo(() => new Map(zones.map((z) => [z.zone_id, z])), [zones]);
  /*
   * The round-table session, drawn over the citadel while it is open.
   *
   * Read from the rich-frame store rather than through props: the frame already lands
   * there, and threading a new prop through the canvas would duplicate the same state.
   * A closed session stops drawing immediately — a bubble that outlives the meeting
   * says the mayor is still in council when the decision is already made.
   */
  const warRoom = useRichFrames((s) => s.activeWarRoom);
  const citadel = zonesById.get('zone.citadel');

  /*
   * The landscape is rebuilt only when the set of plot positions changes: it scatters a few
   * thousand trees and places the lake relative to the plots, which is far too much work to redo
   * on every WebSocket frame.
   */
  const plotKey = useMemo(
    () =>
      zones
        .map((z) => `${z.zone_id}:${z.grid_x}:${z.grid_z}`)
        .sort()
        .join('|'),
    [zones],
  );

  const landscape = useMemo<Landscape>(() => {
    const plots = zones.map((z) => {
      const p = worldPos(z);
      return { x: p[0], z: p[2] };
    });
    /*
     * Size the board from the plots themselves. A fixed size silently fails the moment the town
     * grows: the outer zones end up standing on thin air beyond the lawn, which is exactly what
     * happened the first time round.
     */
    const reach = plots.reduce((m, p) => Math.max(m, Math.abs(p.x), Math.abs(p.z)), 0);
    const span = Math.max(3600, Math.ceil((reach * 2 + PLOT * 2.4) / 400) * 400);
    return buildLandscape(span, PLOT, 7, plots, quality.treeDensity);
    // plotKey carries exactly what buildLandscape reads, so it is the whole dependency.
  }, [plotKey, quality.treeDensity]);

  const agentPlacements = useMemo(() => {
    const countsByZone = new Map<string, number>();
    return agents.map((agent) => {
      const targetZone =
        zonesById.get(agent.current_zone_id) ?? zonesById.get(agent.home_zone_id) ?? zones[0];
      const zoneId = targetZone?.zone_id ?? 'zone.citadel';
      const idx = countsByZone.get(zoneId) ?? 0;
      countsByZone.set(zoneId, idx + 1);
      const base = targetZone ? worldPos(targetZone) : ([0, 0, 0] as [number, number, number]);
      const offset = getAgentOffsetInZone(idx);
      const pos: [number, number, number] = [
        base[0] + offset[0] * CELL,
        0,
        base[2] + offset[2] * CELL,
      ];
      return { agent, pos };
    });
  }, [agents, zones, zonesById]);

  /*
   * The frame hook is registered after every `useMemo` it could read, and moved here from the
   * middle of the component for that reason.
   *
   * R3F's `useFrame` subscribes during render, and a subscription can fire before the render
   * function has finished — which means any `const` declared below it is still in its temporal
   * dead zone when the callback runs. The failure is not a null reference but a "cannot access
   * before initialization" thrown from inside a sibling `useMemo`, which is hard to read back to
   * this cause. Keeping the frame hooks at the end of the component removes the whole class.
   */
  useFrame((state) => {
    landscape.update(state.clock.elapsedTime);
    /*
     * The landscape is driven from the live parameters rather than from props, so it eases along
     * with everything else: a shower soaks the road gradually and a season change yellows the lawn
     * over a few seconds instead of snapping.
     */
    const p = world.current?.params;
    if (!p) return;
    landscape.setReflect(p.waterReflect);
    landscape.setLight(p.waterLight);
    landscape.setSky(p.skyTop, p.skyHorizon);
    landscape.setSun(sunDirection, `#${p.sunColor.toString(16).padStart(6, '0')}`);
    landscape.setFoliage(p.leafA, p.leafB, p.leafC, p.conifer);
    landscape.setTurfTint(p.turfTint, p.turfTintAmount);
    landscape.setWetness(p.wetness);
    landscape.setSnow(p.snowCover);
    landscape.setFrozen(p.waterFrozen);
    landscape.setWind(p.wind);
  });

  return (
    <group>
      <primitive object={landscape.group} />

      <CircuitRoads
        zones={zones}
        circuitTraffic={circuitTraffic}
        pulseMode={pulseMode}
        tabVisible={tabVisible}
      />

      {warRoom && warRoom.closedAt === null && citadel ? (
        <group position={worldPos(citadel)}>
          <WarRoomBubble topic={warRoom.topic} participants={warRoom.participants} />
        </group>
      ) : null}

      {zones.map((zone) => (
        <BuildingActor
          key={zone.zone_id}
          zone={zone}
          shared={shared}
          pulseMode={pulseMode}
          world={world}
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
          /*
           * The door position comes from the same list the gateway orders by: earlier
           * `queued_since` means a lower number. `#N` is what tells the owner whether
           * a stalled zone is about to unblock or whether nobody has moved for an hour.
           */
          queuePosition={
            agent.waiting_for_zone_id
              ? agentPlacements
                  .filter((p2) => p2.agent.waiting_for_zone_id === agent.waiting_for_zone_id)
                  .sort((a, b) =>
                    String(a.agent.queued_since ?? '').localeCompare(String(b.agent.queued_since ?? '')),
                  )
                  .findIndex((p2) => p2.agent.agent_id === agent.agent_id) + 1
              : undefined
          }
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
