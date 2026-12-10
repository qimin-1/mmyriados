/**
 * Tyndall beams: shafts of light visible only when light scatters through haze.
 *
 * Each beam is an open cone aligned with the sun direction, additive-blended and drawn with a
 * shader that fades it at both ends and thins it towards the silhouette — so it reads as lit air
 * rather than as a solid object. The opacity is driven by the time-of-day preset: at noon the sun
 * is overhead and the air is clean, so there is genuinely nothing to see.
 *
 * Split into its own file so the scene components stay within the project's 800-line ceiling.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';

import type { WorldState } from '../world/useWorld';
import { rng } from './textures';

const BEAM_COUNT = 12;
const BOARD = 5600;

interface Beam {
  mesh: THREE.Mesh;
  length: number;
  gx: number;
  gz: number;
}

export interface TyndallBeamsProps {
  /** The live world, read per frame so the beams follow the sun and the haze. */
  world: React.RefObject<WorldState>;
}

export function TyndallBeams({ world }: TyndallBeamsProps) {
  const beams = useMemo<Beam[]>(() => {
    const r = rng(404);
    const out: Beam[] = [];
    for (let i = 0; i < BEAM_COUNT; i += 1) {
      const len = 2600 + r() * 1800;
      const rTop = 40 + r() * 50;
      const rBottom = 130 + r() * 150;
      const geo = new THREE.CylinderGeometry(rTop, rBottom, len, 28, 1, true);
      const mat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
        uniforms: {
          color: { value: new THREE.Color('#fff6dc') },
          opacity: { value: 0 },
          phase: { value: r() * Math.PI * 2 },
          time: { value: 0 },
        },
        vertexShader: `
          varying float vAlong;
          varying vec3 vNormalView;
          varying vec3 vViewDir;
          void main() {
            vAlong = uv.y;
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            vNormalView = normalize(normalMatrix * normal);
            vViewDir = normalize(-mv.xyz);
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: `
          uniform vec3 color;
          uniform float opacity;
          uniform float phase;
          uniform float time;
          varying float vAlong;
          varying vec3 vNormalView;
          varying vec3 vViewDir;
          void main() {
            // Looking through the middle of a cone means more lit haze than at its silhouette.
            float facing = abs(dot(normalize(vNormalView), normalize(vViewDir)));
            float body = pow(facing, 1.6);
            // Bright where the beam enters, gone by the ground.
            float along = smoothstep(0.0, 0.18, vAlong) * pow(1.0 - vAlong, 1.35);
            float shimmer = 0.82 + 0.18 * sin(time * 0.6 + phase + vAlong * 9.0);
            gl_FragColor = vec4(color, opacity * body * along * shimmer);
          }`,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = 5;
      mesh.frustumCulled = false;
      out.push({
        mesh,
        length: len,
        gx: (r() - 0.5) * BOARD * 0.95,
        gz: (r() - 0.5) * BOARD * 0.95,
      });
    }
    return out;
  }, []);

  useEffect(
    () => () => {
      for (const b of beams) {
        b.mesh.geometry.dispose();
        (b.mesh.material as THREE.ShaderMaterial).dispose();
      }
    },
    [beams],
  );

  // Lean along the sun direction and start from the sunward side of the board, so the shafts read
  // as light arriving from the sun rather than as columns standing on the ground.
  useFrame((state) => {
    const p = world.current?.params;
    if (!p) return;
    const opacity = p.rayOpacity;
    const elev = THREE.MathUtils.degToRad(p.sunElevation);
    const az = THREE.MathUtils.degToRad(p.sunAzimuth);
    const dir = new THREE.Vector3(
      Math.cos(elev) * Math.sin(az),
      Math.sin(elev),
      Math.cos(elev) * Math.cos(az),
    ).normalize();
    const up = new THREE.Vector3(0, 1, 0);
    const quaternion = new THREE.Quaternion().setFromUnitVectors(up, dir);

    for (const b of beams) {
      b.mesh.quaternion.copy(quaternion);
      b.mesh.position.set(b.gx, 0, b.gz).addScaledVector(dir, b.length * 0.5);
      const mat = b.mesh.material as THREE.ShaderMaterial;
      (mat.uniforms.color?.value as THREE.Color).setHex(p.rayColor);
      mat.uniforms.opacity!.value = opacity;
      // Nothing to draw means nothing to animate; the meshes are hidden below.
      b.mesh.visible = opacity > 0.001;
    }

    if (opacity <= 0.001) return;
    const t = state.clock.elapsedTime;
    for (const b of beams) {
      (b.mesh.material as THREE.ShaderMaterial).uniforms.time!.value = t;
    }
  });

  return (
    <group>
      {beams.map((b, i) => (
        <primitive key={i} object={b.mesh} />
      ))}
    </group>
  );
}
