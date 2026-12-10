/**
 * The three 3D markers that say what an agent or a building is waiting for.
 *
 * Split out of `TownActors3D` for the 800-line rail, and because they are one
 * subject: the states that are invisible unless something is drawn for them.
 * Each is tied to a real frame — `WAITING_ASYNC`, `SUSPENDED_HUMAN_ASSIST`,
 * `WAR_ROOM_BUBBLE` — so none of them can appear for a state the town is not in.
 */
import { useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { Html } from '@react-three/drei';
import * as THREE from 'three';

/**
 * The sandglass a worker parked on a background job wears.
 *
 * Two cones point at each other and a thin stream falls between them; the whole
 * thing turns slowly. It is the 3D half of the "⏳ 后台作业" badge: from an overview
 * the nameplate is too small to read, and a turning glass is legible as "this one is
 * waiting, not working".
 */
export function Sandglass() {
  const groupRef = useRef<THREE.Group>(null);
  useFrame((state) => {
    if (groupRef.current) groupRef.current.rotation.y = state.clock.elapsedTime * 0.9;
  });
  return (
    <group ref={groupRef} position={[0, 1.05, 0]}>
      <mesh position={[0, 0.1, 0]} rotation={[Math.PI, 0, 0]}>
        <coneGeometry args={[0.1, 0.16, 12, 1, true]} />
        <meshBasicMaterial color="#a78bfa" transparent opacity={0.85} side={THREE.DoubleSide} />
      </mesh>
      <mesh position={[0, -0.1, 0]}>
        <coneGeometry args={[0.1, 0.16, 12, 1, true]} />
        <meshBasicMaterial color="#a78bfa" transparent opacity={0.85} side={THREE.DoubleSide} />
      </mesh>
      {/* the falling grain */}
      <mesh position={[0, 0, 0]}>
        <cylinderGeometry args={[0.008, 0.008, 0.06, 6]} />
        <meshBasicMaterial color="#e9d5ff" transparent opacity={0.9} />
      </mesh>
    </group>
  );
}

/**
 * The gold beam over a worker blocked on a person.
 *
 * A work that cannot start until a human answers is the only state where the town
 * is stopped by the owner rather than by itself, so the marker is a column that
 * rises above the buildings instead of a badge that can be hidden behind one. It
 * pulses rather than spins: a pulse reads as "attention" from any distance.
 */
export function AssistBeam() {
  const beamRef = useRef<THREE.Mesh>(null);
  useFrame((state) => {
    if (!beamRef.current) return;
    const material = beamRef.current.material as THREE.MeshBasicMaterial;
    material.opacity = 0.28 + Math.sin(state.clock.elapsedTime * 3) * 0.14;
  });
  return (
    <mesh ref={beamRef} position={[0, 2.2, 0]}>
      <cylinderGeometry args={[0.1, 0.1, 3.6, 10, 1, true]} />
      <meshBasicMaterial color="#fcd34d" transparent opacity={0.32} side={THREE.DoubleSide} />
    </mesh>
  );
}

/**
 * The round-table bubble over the citadel while a war room is open.
 *
 * `WAR_ROOM_BUBBLE` used to land only in the tray, which is a list in a corner: from
 * the board there was no sign that the mayor was in session. A translucent sphere
 * over the citadel with the topic on it is that sign. It is a bubble rather than a
 * panel because the discussion is inside the building — the point is that the
 * building is busy, not what was said.
 */
export function WarRoomBubble({ topic, participants }: { topic: string; participants: readonly string[] }) {
  const bubbleRef = useRef<THREE.Mesh>(null);
  useFrame((state) => {
    if (bubbleRef.current) {
      const s = 1 + Math.sin(state.clock.elapsedTime * 1.6) * 0.045;
      bubbleRef.current.scale.set(s, s, s);
    }
  });
  return (
    <group position={[0, 4.6, 0]}>
      <mesh ref={bubbleRef}>
        <sphereGeometry args={[1.15, 20, 20]} />
        <meshBasicMaterial color="#c084fc" transparent opacity={0.16} side={THREE.DoubleSide} />
      </mesh>
      <Html position={[0, 1.5, 0]} center distanceFactor={4200} zIndexRange={[20, 0]}>
        <div className="flex flex-col items-center gap-0.5 pointer-events-none">
          <span className="px-2 py-0.5 rounded-full border border-violet-400/60 bg-violet-950/90 text-[10px] text-violet-100 whitespace-nowrap">
            🗣 {topic}
          </span>
          {participants.length > 0 ? (
            <span className="px-1.5 py-0.5 rounded bg-violet-900/70 text-[9px] text-violet-300 whitespace-nowrap">
              {participants.join(' · ')}
            </span>
          ) : null}
        </div>
      </Html>
    </group>
  );
}
