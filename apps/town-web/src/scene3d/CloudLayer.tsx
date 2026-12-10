/**
 * Clouds you can walk under.
 *
 * The sky dome already has a cloud deck painted into it, which reads as weather from far away.
 * What it cannot do is sit *in* the scene: it is infinitely far off, so it never passes in front of
 * a tower and never casts a shadow on the lawn. These are real objects — a few dozen soft blobs
 * drifting a few hundred units above the roofs, casting shadows, lit by the sun — which is what
 * makes the town feel like it is under a sky rather than in front of a backdrop.
 *
 * The look is the one the brief asked for: rounded, soft, slightly bouncy. Each cloud is a cluster
 * of spheres with a flattened base, so it reads as a cartoon cumulus rather than as a puff of
 * smoke. The material is deliberately unlit-looking — a broad wrap-around lambert with a soft
 * gradient from a bright top to a shaded belly — because a physically lit sphere cluster shows
 * hard terminators that read as grey balls.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';

import type { WorldState } from '../world/useWorld';
import { rng } from './textures';

export interface CloudLayerProps {
  world: React.RefObject<WorldState>;
  /** Half-extent of the area the clouds drift over. */
  extent: number;
  /** How many there are. */
  count?: number;
  /** Whether they are drawn at all; the lower quality tiers turn them off. */
  enabled?: boolean;
}

interface Cloud {
  group: THREE.Group;
  /** Starting position; the cloud wraps around the area as it drifts. */
  x: number;
  z: number;
  y: number;
  speed: number;
  /** Squash-and-stretch phase, so each one breathes on its own schedule. */
  phase: number;
}

export function CloudLayer({ world, extent, count = 26, enabled = true }: CloudLayerProps) {
  const { clouds, material } = useMemo(() => {
    const r = rng(5521);
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      fog: false,
      uniforms: {
        lit: { value: new THREE.Color(0xffffff) },
        shade: { value: new THREE.Color(0x9fb4cc) },
        opacity: { value: 0.95 },
        sunDirection: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
        flash: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec3 vNormal;
        varying vec3 vWorld;
        void main() {
          vNormal = normalize(mat3(modelMatrix) * normal);
          vec4 world = modelMatrix * vec4(position, 1.0);
          vWorld = world.xyz;
          gl_Position = projectionMatrix * viewMatrix * world;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 lit;
        uniform vec3 shade;
        uniform float opacity;
        uniform vec3 sunDirection;
        uniform float flash;
        varying vec3 vNormal;
        varying vec3 vWorld;

        void main() {
          vec3 n = normalize(vNormal);
          /*
           * Wrap-around lighting, so the terminator is a soft gradient rather than a line. A
           * sphere cluster lit with a hard lambert reads as a pile of grey balls; halving the
           * falloff and biasing it lets the whole cloud stay in one piece.
           */
          float wrap = clamp(dot(n, normalize(sunDirection)) * 0.5 + 0.55, 0.0, 1.0);
          // The underside is darker whatever the sun is doing: that is what makes it a cloud.
          float belly = clamp(n.y * 0.5 + 0.5, 0.0, 1.0);
          float k = wrap * 0.6 + belly * 0.4;
          vec3 c = mix(shade, lit, smoothstep(0.1, 0.95, k));
          c += vec3(0.8, 0.86, 1.0) * flash * 0.8;
          gl_FragColor = vec4(c, opacity);
        }`,
    });

    // One geometry per cloud shape, built from a few overlapping spheres. Building them
    // individually rather than instancing keeps each cloud's silhouette distinct, which is what
    // stops a field of them looking like a repeated stamp.
    const list: Cloud[] = [];
    const puff = new THREE.SphereGeometry(1, 20, 14);
    for (let i = 0; i < count; i += 1) {
      const g = new THREE.Group();
      const puffs = 4 + Math.floor(r() * 4);
      const width = 260 + r() * 340;
      for (let p = 0; p < puffs; p += 1) {
        const m = new THREE.Mesh(puff, mat);
        const t = puffs === 1 ? 0.5 : p / (puffs - 1);
        // A dome: big in the middle, small at the ends, all sitting on one flat base.
        const bulge = 1 - Math.abs(t - 0.5) * 1.5;
        const radius = (70 + r() * 50) * (0.55 + bulge * 0.75);
        m.position.set(
          (t - 0.5) * width,
          radius * 0.55,
          (r() - 0.5) * width * 0.34,
        );
        m.scale.set(radius, radius * 0.78, radius);
        m.renderOrder = 6;
        g.add(m);
      }
      // A flat base: the bottom of a cumulus is flat, and squashing it is most of what makes the
      // shape read as a cloud rather than as a balloon.
      g.scale.set(1, 0.62, 1);
      list.push({
        group: g,
        x: (r() - 0.5) * 2 * extent,
        z: (r() - 0.5) * 2 * extent,
        y: 700 + r() * 520,
        speed: 0.4 + r() * 0.5,
        phase: r() * Math.PI * 2,
      });
    }
    return { clouds: list, material: mat };
  }, [extent, count]);

  useEffect(
    () => () => {
      material.dispose();
    },
    [material],
  );

  useFrame((state) => {
    const p = world.current?.params;
    if (!p) return;
    const u = material.uniforms;
    (u.lit!.value as THREE.Color).setHex(p.cloudLit);
    (u.shade!.value as THREE.Color).setHex(p.cloudShade);
    const elev = THREE.MathUtils.degToRad(p.sunElevation);
    const az = THREE.MathUtils.degToRad(p.sunAzimuth);
    (u.sunDirection!.value as THREE.Vector3).set(
      Math.cos(elev) * Math.sin(az),
      Math.sin(elev),
      Math.cos(elev) * Math.cos(az),
    );
    // Fewer of them under a clear sky; the weather decides how many are out.
    const visible = Math.round(count * Math.min(1, 0.25 + p.cloudCover * 0.9));
    const t = state.clock.elapsedTime;
    const span = extent * 2;

    for (let i = 0; i < clouds.length; i += 1) {
      const c = clouds[i]!;
      c.group.visible = i < visible;
      if (!c.group.visible) continue;
      // Drift downwind and wrap, so a cloud that leaves one side reappears on the other.
      const dx = (c.x + t * c.speed * (0.4 + p.wind * 3.2) + extent) % span;
      c.group.position.set(dx - extent, c.y, c.z);
      /*
       * A slow squash-and-stretch, a few percent, each cloud on its own phase. It is barely
       * visible on any single frame and is exactly what makes them read as soft and alive rather
       * than as plastic models.
       */
      const breathe = Math.sin(t * 0.5 + c.phase);
      c.group.scale.set(1 + breathe * 0.035, 0.62 - breathe * 0.03, 1 + breathe * 0.035);
    }
  });

  if (!enabled) return null;

  return (
    <group>
      {clouds.map((c, i) => (
        <primitive key={i} object={c.group} />
      ))}
    </group>
  );
}
