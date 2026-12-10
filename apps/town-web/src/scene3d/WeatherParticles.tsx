/**
 * Everything that falls out of the sky, or drifts through the air.
 *
 * One shader, five behaviours. Rain is a fast streak, snow a slow tumbling flake, petals and
 * leaves a lazy flutter, fireflies a hover that blinks. Rather than five particle systems, the
 * motion is described by a few uniforms: fall speed, how much the wind pushes it sideways, how far
 * it wanders, and how long the streak is. Switching weather is then a change of uniforms, and the
 * same GPU buffer serves every kind.
 *
 * All of it is done in the vertex shader. A CPU-side particle loop over 20,000 points would cost
 * a frame's worth of JavaScript every frame; here each particle's position is a closed-form
 * function of time, so the cost is one uniform update per frame.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';

import type { PrecipKind } from '../world/worldTypes';
import type { WorldState } from '../world/useWorld';

export interface WeatherParticlesProps {
  /** The live world, read per frame so the particles follow the weather and the wind. */
  world: React.RefObject<WorldState>;
  /** Half-extent of the volume the particles fill, in world units. */
  extent: number;
  /** How high the volume starts. */
  height: number;
}

/**
 * Per-kind behaviour. These are the differences between a raindrop and a petal.
 *
 * `streak` is in world units: rain is drawn as a line as long as it travels in a frame, which is
 * what makes it read as rain rather than as falling dots. Everything else is a round sprite.
 */
interface Motion {
  /** World units per second, downward. */
  fall: number;
  /** How far the wind carries it sideways, in world units per second at wind = 1. */
  drift: number;
  /** Amplitude of the sideways wander, in world units. */
  sway: number;
  /** How fast the wander oscillates. */
  swaySpeed: number;
  /** Sprite size in world units. */
  size: number;
  /** Length of the motion streak; 0 means a round sprite. */
  streak: number;
  /** Point size multiplier for the camera's perspective. */
  perspective: number;
  color: string;
  opacity: number;
  /** 0..1: how much the sprite's own brightness pulses over time. Fireflies blink. */
  blink: number;
  /** 0..1: additive glow instead of normal blending. Fireflies and snow glint. */
  additive: number;
}

const MOTION: Record<PrecipKind, Motion> = {
  none: {
    fall: 0,
    drift: 0,
    sway: 0,
    swaySpeed: 0,
    size: 0,
    streak: 0,
    perspective: 0,
    color: '#ffffff',
    opacity: 0,
    blink: 0,
    additive: 0,
  },
  rain: {
    // Fast and nearly straight: real rain falls at about 9 m/s and a board 5 km across turns that
    // into a streak that crosses the frame in a second.
    fall: 5200,
    drift: 2600,
    sway: 0,
    swaySpeed: 0,
    size: 7,
    streak: 150,
    perspective: 1,
    color: '#c8dcf0',
    opacity: 0.34,
    blink: 0,
    additive: 0.35,
  },
  snow: {
    fall: 620,
    drift: 1500,
    sway: 120,
    swaySpeed: 0.7,
    size: 13,
    streak: 0,
    perspective: 1,
    color: '#ffffff',
    opacity: 0.85,
    blink: 0.15,
    additive: 0.2,
  },
  petal: {
    // Slow enough to follow, with a wide wander: blossom drifts, it does not fall.
    fall: 300,
    drift: 1900,
    sway: 320,
    swaySpeed: 0.45,
    size: 12,
    streak: 0,
    perspective: 1,
    color: '#ffd0e0',
    opacity: 0.8,
    blink: 0,
    additive: 0,
  },
  leaf: {
    fall: 380,
    drift: 2100,
    sway: 280,
    swaySpeed: 0.55,
    size: 13,
    streak: 0,
    perspective: 1,
    color: '#d9792a',
    opacity: 0.85,
    blink: 0,
    additive: 0,
  },
};

const MAX_PARTICLES = 24000;

/**
 * How much of the buffer each source uses at full amount.
 *
 * Precipitation fills the sky, so it uses the whole buffer. The ambient drift — petals, leaves —
 * is a garnish: a few thousand flakes read as "blossom in the air", while the full 24,000 bury
 * the town they are meant to decorate.
 */
const FILL: Record<'precip' | 'ambient', number> = { precip: 1, ambient: 0.14 };

/**
 * The GPU buffer and shader for one field, built once per volume size.
 *
 * Each field has its own buffer so the two can have different volumes — the ambient drift stays
 * low, near the trees, while precipitation fills the whole sky.
 */
function useParticleResources(
  extent: number,
  height: number,
): { geometry: THREE.BufferGeometry; material: THREE.ShaderMaterial } {
  return useMemo(() => {
    const positions = new Float32Array(MAX_PARTICLES * 3);
    const seeds = new Float32Array(MAX_PARTICLES * 3);
    let s = 9173;
    const next = (): number => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < MAX_PARTICLES; i += 1) {
      positions[i * 3] = (next() - 0.5) * 2 * extent;
      positions[i * 3 + 1] = next() * height;
      positions[i * 3 + 2] = (next() - 0.5) * 2 * extent;
      // Three independent randoms per particle: phase, speed variation and size variation.
      seeds[i * 3] = next();
      seeds[i * 3 + 1] = next();
      seeds[i * 3 + 2] = next();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('seed', new THREE.BufferAttribute(seeds, 3));
    // The volume is drawn around the camera's target, so culling by its own bounds would be wrong.
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, height / 2, 0), extent * 2.5);

    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      fog: false,
      blending: THREE.NormalBlending,
      uniforms: {
        time: { value: 0 },
        amount: { value: 0 },
        fall: { value: 0 },
        drift: { value: 0 },
        sway: { value: 0 },
        swaySpeed: { value: 0 },
        size: { value: 0 },
        streak: { value: 0 },
        perspective: { value: 1 },
        color: { value: new THREE.Color('#ffffff') },
        opacity: { value: 0 },
        blink: { value: 0 },
        additive: { value: 0 },
        extent: { value: extent },
        height: { value: height },
        pixelRatio: { value: 1 },
        viewportHeight: { value: 900 },
      },
      vertexShader: `
        attribute vec3 seed;
        uniform float time;
        uniform float amount;
        uniform float fall;
        uniform float drift;
        uniform float sway;
        uniform float swaySpeed;
        uniform float size;
        uniform float streak;
        uniform float perspective;
        uniform float extent;
        uniform float height;
        uniform float pixelRatio;
        uniform float viewportHeight;
        varying float vAlpha;
        varying float vSeed;
        varying float vStreak;

        void main() {
          // Only the first "amount" of the buffer is drawn, so a light drizzle and a downpour cost
          // the same on the CPU and differ only in how much of the buffer the draw call covers.
          vSeed = seed.x;
          vec3 p = position;

          // Fall: wrap in the volume's height so a particle that reaches the ground reappears at
          // the top. Each particle has its own speed, so the field never looks like one sheet.
          float speed = fall * (0.75 + seed.y * 0.5);
          p.y = height - mod(position.y + time * speed, height);

          // Wind: the whole field slides sideways, wrapping at the volume edge.
          float push = drift * (0.7 + seed.z * 0.6);
          p.x = mod(p.x + time * push + extent, extent * 2.0) - extent;

          // Wander: a sine in two axes, phase-shifted per particle, so petals and flakes drift
          // rather than dropping straight.
          float phase = seed.x * 6.2831853;
          p.x += sin(time * swaySpeed * (0.6 + seed.y) + phase) * sway;
          p.z += cos(time * swaySpeed * (0.5 + seed.z) + phase * 1.7) * sway;

          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;

          // Size in pixels: world size projected through the camera, so particles shrink with
          // distance the way real ones do. The cap is deliberately small — the camera can be as
          // close as 900 units, and at that range a flake sized for the overview becomes a
          // screen-filling disc that buries the town.
          float px = size * (0.6 + seed.z * 0.8) * projectionMatrix[1][1] * viewportHeight * 0.5 / max(-mv.z, 1.0);
          gl_PointSize = clamp(px * pixelRatio, 1.0, 9.0);

          // Fade out near the top and bottom of the volume so nothing pops in or out, and fade
          // the particles that are furthest from the camera.
          float edge = smoothstep(0.0, height * 0.12, p.y) * smoothstep(height, height * 0.82, p.y);
          vAlpha = edge * step(seed.y, amount);
          vStreak = streak;
        }`,
      fragmentShader: `
        uniform vec3 color;
        uniform float opacity;
        uniform float blink;
        uniform float additive;
        uniform float time;
        varying float vAlpha;
        varying float vSeed;
        varying float vStreak;

        void main() {
          if (vAlpha <= 0.001) discard;
          vec2 q = gl_PointCoord - 0.5;
          // A streak is a tall thin ellipse; a flake is a soft disc.
          float w = vStreak > 0.0 ? 5.0 : 1.0;
          float d = length(vec2(q.x * w, q.y));
          float mask = 1.0 - smoothstep(0.18, 0.5, d);
          if (mask <= 0.001) discard;

          float pulse = 1.0 - blink * (0.5 + 0.5 * sin(time * 3.0 + vSeed * 40.0));
          float a = opacity * mask * vAlpha * pulse;
          // Additive particles brighten what is behind them; the rest tint it.
          vec3 c = color * (1.0 + additive * 0.8);
          gl_FragColor = vec4(c, a * (1.0 - additive * 0.35));
        }`,
    });

    return { geometry: geo, material: mat };
  }, [extent, height]);
}

export function WeatherParticles({ world, extent, height }: WeatherParticlesProps) {

  /*
   * Two fields are drawn at once: what the weather is throwing down, and what the season drifts
   * through the air. They are different kinds — rain and petals never appear together — so they
   * are separate point clouds sharing the same shader.
   */
  return (
    <>
      <ParticleField world={world} source="precip" extent={extent} height={height} />
      <ParticleField world={world} source="ambient" extent={extent} height={height * 0.55} />
    </>
  );
}

/**
 * One field of particles, driven from the live world.
 *
 * The kind and amount are read per frame rather than passed as props, because the scene has to
 * follow a transition: a shower easing in should bring the rain with it, not pop it on when the
 * store changes.
 */
function ParticleField({
  world,
  source,
  extent,
  height,
}: {
  world: React.RefObject<WorldState>;
  source: 'precip' | 'ambient';
  extent: number;
  height: number;
}) {
  const { geometry, material } = useParticleResources(extent, height);
  const lastKind = useRef<PrecipKind>('none');

  useEffect(
    () => () => {
      geometry.dispose();
      material.dispose();
    },
    [geometry, material],
  );

  useFrame((state) => {
    const p = world.current?.params;
    if (!p) return;
    const kind = source === 'precip' ? p.precipKind : p.ambientKind;
    const amount = source === 'precip' ? p.precipAmount : p.ambientAmount;
    const u = material.uniforms;

    // The motion table only changes when the kind does, so the uniforms are rewritten on a change
    // rather than every frame.
    if (kind !== lastKind.current) {
      lastKind.current = kind;
      const m = MOTION[kind];
      (u.color!.value as THREE.Color).set(m.color);
      u.opacity!.value = m.opacity;
      u.fall!.value = m.fall;
      u.size!.value = m.size;
      u.streak!.value = m.streak;
      u.sway!.value = m.sway;
      u.swaySpeed!.value = m.swaySpeed;
      u.blink!.value = m.blink;
      u.additive!.value = m.additive;
      // Blending is a material-level setting, so it cannot be a uniform.
      material.blending = m.additive > 0.5 ? THREE.AdditiveBlending : THREE.NormalBlending;
      material.needsUpdate = true;
    }

    u.amount!.value = amount;
    u.drift!.value = MOTION[kind].drift * p.wind;
    u.time!.value = state.clock.elapsedTime;
    u.pixelRatio!.value = state.gl.getPixelRatio();
    u.viewportHeight!.value = state.size.height;
    u.extent!.value = extent;
    u.height!.value = height;

    // The draw range is what makes `amount` cost nothing extra: a drizzle draws a slice of the
    // buffer, a storm draws all of it.
    const fill = FILL[source];
    geometry.setDrawRange(0, Math.round(MAX_PARTICLES * fill * Math.min(1, Math.max(0, amount))));
  });

  return <points geometry={geometry} material={material} frustumCulled={false} renderOrder={8} />;
}
