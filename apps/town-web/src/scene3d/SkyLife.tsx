/**
 * Fireflies and lightning: the two things in the night sky that are not steady.
 *
 * Fireflies hover near the ground and blink out of phase with each other. Lightning is a single
 * flash that lights the whole scene for a moment and then is gone. Neither belongs in the falling
 * particle system — one does not fall and the other is not a particle field — so both live here.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';

import type { WorldState } from '../world/useWorld';
import { rng } from './textures';

/** The colour the fog is pulled towards while a flash is in the air. */
const flashFog = new THREE.Color(0xcfd8f0);

export interface FirefliesProps {
  /** The live world, read per frame. */
  world: React.RefObject<WorldState>;
  /** Half-extent of the area they cover. */
  extent: number;
}

const FIREFLY_COUNT = 900;

export function Fireflies({ world, extent }: FirefliesProps) {
  const { geometry, material } = useMemo(() => {
    const r = rng(4401);
    const positions = new Float32Array(FIREFLY_COUNT * 3);
    const seeds = new Float32Array(FIREFLY_COUNT * 3);
    for (let i = 0; i < FIREFLY_COUNT; i += 1) {
      positions[i * 3] = (r() - 0.5) * 2 * extent;
      // Low: fireflies live in the grass and round the trees, not up in the air.
      positions[i * 3 + 1] = 8 + r() * 70;
      positions[i * 3 + 2] = (r() - 0.5) * 2 * extent;
      seeds[i * 3] = r();
      seeds[i * 3 + 1] = r();
      seeds[i * 3 + 2] = r();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('seed', new THREE.BufferAttribute(seeds, 3));

    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      fog: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        time: { value: 0 },
        amount: { value: 0 },
        pixelRatio: { value: 1 },
        viewportHeight: { value: 900 },
      },
      vertexShader: `
        attribute vec3 seed;
        uniform float time;
        uniform float amount;
        uniform float pixelRatio;
        uniform float viewportHeight;
        varying float vGlow;
        void main() {
          vec3 p = position;
          // A slow wander in a small box, so each one stays roughly where it is but never still.
          float t = time * (0.25 + seed.y * 0.3);
          p.x += sin(t + seed.x * 6.283) * 46.0;
          p.y += sin(t * 1.3 + seed.z * 6.283) * 14.0;
          p.z += cos(t * 0.9 + seed.x * 4.0) * 46.0;

          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          float px = 26.0 * projectionMatrix[1][1] * viewportHeight * 0.5 / max(-mv.z, 1.0);
          gl_PointSize = clamp(px * pixelRatio, 1.5, 40.0);

          // Each one blinks on its own schedule, and only some of them are out at a time: a
          // field where every firefly glows constantly reads as a string of fairy lights.
          float cycle = fract(time * (0.22 + seed.z * 0.2) + seed.x);
          float lit = smoothstep(0.0, 0.12, cycle) * smoothstep(0.62, 0.3, cycle);
          vGlow = lit * step(seed.y, amount);
        }`,
      fragmentShader: `
        varying float vGlow;
        void main() {
          if (vGlow <= 0.002) discard;
          float d = length(gl_PointCoord - 0.5);
          float core = 1.0 - smoothstep(0.0, 0.16, d);
          float halo = 1.0 - smoothstep(0.1, 0.5, d);
          vec3 c = mix(vec3(0.75, 0.95, 0.35), vec3(1.0, 1.0, 0.75), core);
          gl_FragColor = vec4(c, (core * 0.9 + halo * 0.35) * vGlow);
        }`,
    });
    return { geometry: geo, material: mat };
  }, [extent]);

  useEffect(
    () => () => {
      geometry.dispose();
      material.dispose();
    },
    [geometry, material],
  );

  useEffect(() => {
    geometry.setDrawRange(0, 0);
  }, [geometry]);

  useFrame((state) => {
    const amount = world.current?.params.fireflies ?? 0;
    const u = material.uniforms;
    u.amount!.value = amount;
    u.time!.value = state.clock.elapsedTime;
    u.pixelRatio!.value = state.gl.getPixelRatio();
    u.viewportHeight!.value = state.size.height;
    geometry.setDrawRange(0, Math.round(FIREFLY_COUNT * Math.min(1, Math.max(0, amount))));
  });

  return <points geometry={geometry} material={material} frustumCulled={false} renderOrder={7} />;
}

export interface LightningProps {
  /** The live world, read per frame so the flash follows the storm. */
  world: React.RefObject<WorldState>;
  /** Called with the flash intensity 0..1 on every frame, so the sky can brighten with it. */
  onFlash?: (intensity: number) => void;
}

/**
 * A lightning flash.
 *
 * The flash is an ambient light, not a bolt mesh: a bolt drawn from a fixed point would strike the
 * same place every time and look like a prop. A real strike is over in a few frames, so what the
 * eye actually registers is the whole scene going white-blue and the shadows jumping. The flash is
 * double-stroked — a bright pulse, a dip, then a second weaker pulse — which is what makes it read
 * as lightning rather than as a lamp being switched.
 */
export function Lightning({ world, onFlash }: LightningProps) {
  const lightRef = useRef<THREE.AmbientLight>(null);
  const state = useRef({ nextAt: 0, flashAt: -1, power: 0, rand: rng(7731) });
  const scene = useThree((s) => s.scene);

  useFrame((s) => {
    const st = state.current;
    const now = s.clock.elapsedTime;
    const light = lightRef.current;
    if (!light) return;
    const rate = world.current?.params.lightning ?? 0;

    if (rate > 0.001 && now >= st.nextAt) {
      st.flashAt = now;
      st.power = 0.55 + st.rand() * 0.45;
      // Between 2.5 and 9 seconds, scaled by how stormy it is. The seeded generator rather than
      // Math.random: lightning that strikes at the same moments on every load makes a screenshot
      // reproducible, and nothing here needs to be unpredictable.
      st.nextAt = now + (2.5 + st.rand() * 6.5) / Math.max(rate, 0.15);
    }

    let intensity = 0;
    if (st.flashAt >= 0) {
      const t = now - st.flashAt;
      if (t > 0.9) {
        st.flashAt = -1;
      } else {
        // First stroke, a dip, then a weaker second stroke.
        const first = Math.exp(-t * 26);
        const second = t > 0.16 ? Math.exp(-(t - 0.16) * 18) * 0.7 : 0;
        intensity = Math.min(1, first + second) * st.power;
      }
    }

    light.intensity = intensity * 6;
    // The flash also has to reach the sky, or the clouds stay dark while the ground is white.
    const fog = scene.fog as THREE.FogExp2 | null;
    if (fog && intensity > 0.01) {
      fog.color.lerp(flashFog, intensity * 0.5);
    }
    onFlash?.(intensity);
  });

  return <ambientLight ref={lightRef} color="#bcd0ff" intensity={0} />;
}
