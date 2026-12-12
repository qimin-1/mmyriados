import { useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { useTownStore } from '../store/townStore';
import { useWorld } from '../world/useWorld';
import type { WorldState } from '../world/useWorld';
import { TownActors3D } from './TownActors3D';
import { TyndallBeams } from './TyndallBeams';
import { CloudLayer } from './CloudLayer';
import { WeatherParticles } from './WeatherParticles';
import { Fireflies, Lightning } from './SkyLife';
import {
  detectQuality,
  pixelRatioLadder,
  stepResolution,
  type FrameHealth,
  type Quality,
} from './quality';
import { glowTexture } from './textures';
import { GRID_SPREAD } from './townLayout';

/**
 * World scale of the diorama.
 *
 * The kits and the landscape were authored for a board measured in the hundreds of units (a plot
 * is 400 across, a window pane about 9). The town's logical grid is in single digits, so one
 * logical cell is drawn this wide. Everything below is in world units.
 */
const CELL = 400;
const SUN_DISTANCE = 7000;

function CameraController() {
  const controlsRef = useRef<React.ComponentRef<typeof OrbitControls>>(null);
  const focusTarget = useTownStore((s) => s.cameraFocusTarget);
  const clearFocus = useTownStore((s) => s.clearCameraFocus);

  useFrame((_, delta) => {
    if (!focusTarget || !controlsRef.current) return;
    const ctrl = controlsRef.current;
    const tx = focusTarget[0] * GRID_SPREAD * CELL;
    const ty = focusTarget[1];
    const tz = focusTarget[2] * GRID_SPREAD * CELL;
    const step = Math.min(1, delta * 5);
    ctrl.target.x += (tx - ctrl.target.x) * step;
    ctrl.target.y += (ty - ctrl.target.y) * step;
    ctrl.target.z += (tz - ctrl.target.z) * step;
    ctrl.update();

    const dist = Math.hypot(tx - ctrl.target.x, tz - ctrl.target.z);
    if (dist < 12) {
      clearFocus();
    }
  });

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enableDamping
      dampingFactor={0.08}
      minDistance={900}
      maxDistance={14000}
      maxPolarAngle={Math.PI / 2.15}
    />
  );
}

/**
 * Sky dome: gradient, sun, and a cloud deck.
 *
 * Every uniform is written from the live world parameters each frame rather than from a preset,
 * so the sky is a continuous function of the hour and the weather. The clouds are projected onto
 * a flat sheet well above the board, which is what makes them stretch towards the horizon the way
 * a real cloud deck does instead of wrapping the dome.
 */
function SkyDome({ world }: { world: React.RefObject<WorldState> }) {
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
        uniforms: {
          top: { value: new THREE.Color(0x2f6fd0) },
          horizon: { value: new THREE.Color(0xb9d4ee) },
          bottom: { value: new THREE.Color(0x9fb6c8) },
          sunDir: { value: new THREE.Vector3(0, 1, 0) },
          sunTint: { value: new THREE.Color(0xfff4e0) },
          sunGlow: { value: 0.35 },
          sunSize: { value: 0.03 },
          cloudLit: { value: new THREE.Color(0xffffff) },
          cloudShade: { value: new THREE.Color(0x9fb4cc) },
          cloudCover: { value: 0.4 },
          cloudSpeed: { value: 0.004 },
          time: { value: 0 },
          /** 0..1: a lightning flash lighting the clouds from inside. */
          flash: { value: 0 },
        },
        vertexShader: `
          varying vec3 vDir;
          void main() {
            vDir = normalize(position);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: `
          uniform vec3 top;
          uniform vec3 horizon;
          uniform vec3 bottom;
          uniform vec3 sunDir;
          uniform vec3 sunTint;
          uniform float sunGlow;
          uniform float sunSize;
          uniform vec3 cloudLit;
          uniform vec3 cloudShade;
          uniform float cloudCover;
          uniform float cloudSpeed;
          uniform float time;
          uniform float flash;
          varying vec3 vDir;

          float hash(vec2 p) {
            return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
          }
          float noise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(
              mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
              mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
              u.y);
          }
          float fbm(vec2 p) {
            float v = 0.0;
            float a = 0.5;
            for (int i = 0; i < 5; i++) {
              v += a * noise(p);
              p = p * 2.03 + vec2(17.3, 9.1);
              a *= 0.5;
            }
            return v;
          }

          void main() {
            vec3 d = normalize(vDir);
            float h = d.y;
            vec3 c = h > 0.0
              ? mix(horizon, top, pow(clamp(h, 0.0, 1.0), 0.55))
              : mix(horizon, bottom, pow(clamp(-h, 0.0, 1.0), 0.4));
            vec3 sun = normalize(sunDir);
            float toward = max(dot(d, sun), 0.0);
            c += sunTint * (pow(toward, 6.0) * 0.3 + pow(toward, 48.0) * 0.5) * sunGlow;

            if (h > 0.01 && cloudCover > 0.001) {
              vec2 p = d.xz / (h + 0.12) * 1.4 + vec2(time * cloudSpeed, time * cloudSpeed * 0.4);
              float n = fbm(p);
              /*
               * The threshold is expressed around the noise's own mean. A five-octave fbm sums to
               * a value clustered near 0.48, so a threshold of "1 - cover" sat above almost the
               * whole field and the sky was clear at every setting.
               */
              float lo = 0.56 - cloudCover * 0.34;
              float density = smoothstep(lo, lo + 0.2, n);
              // Thicker cloud is darker underneath: sample the field again a step towards the
              // sun and treat the difference as self-shadowing.
              float toward2 = fbm(p + normalize(sun.xz + 1e-4) * 0.14);
              float shade = clamp((n - toward2) * 3.6 + 0.5, 0.0, 1.0);
              vec3 cloud = mix(cloudShade, cloudLit, shade);
              cloud += sunTint * pow(toward, 12.0) * 0.6 * (1.0 - density * 0.6);
              // Lightning lights the cloud from inside, strongest where the cloud is thick.
              cloud += vec3(0.75, 0.82, 1.0) * flash * (0.35 + density * 0.9);
              float fade = smoothstep(0.01, 0.2, h);
              c = mix(c, cloud, density * fade * 0.94);
            }

            float ang = acos(clamp(toward, -1.0, 1.0));
            float disc = 1.0 - smoothstep(sunSize * 0.82, sunSize, ang);
            float corona = pow(toward, 900.0 / max(sunSize * 40.0, 1.0)) * 0.55;
            c = mix(c, vec3(1.0, 0.97, 0.9), clamp(disc + corona * (1.0 - disc), 0.0, 1.0) * step(0.0, h + 0.02));
            gl_FragColor = vec4(c, 1.0);
          }`,
      }),
    [],
  );

  useEffect(() => () => material.dispose(), [material]);

  useFrame((state) => {
    const p = world.current?.params;
    if (!p) return;
    const u = material.uniforms;
    (u.top!.value as THREE.Color).setHex(p.skyTop);
    (u.horizon!.value as THREE.Color).setHex(p.skyHorizon);
    (u.bottom!.value as THREE.Color).setHex(p.skyBottom);
    (u.sunTint!.value as THREE.Color).setHex(p.sunColor);
    (u.cloudLit!.value as THREE.Color).setHex(p.cloudLit);
    (u.cloudShade!.value as THREE.Color).setHex(p.cloudShade);
    u.sunGlow!.value = p.sunHalo;
    u.sunSize!.value = 0.034 * p.sunDisc;
    u.cloudCover!.value = p.cloudCover;
    u.cloudSpeed!.value = p.cloudSpeed;
    u.time!.value = state.clock.elapsedTime;
    const elev = THREE.MathUtils.degToRad(p.sunElevation);
    const az = THREE.MathUtils.degToRad(p.sunAzimuth);
    (u.sunDir!.value as THREE.Vector3).set(
      Math.cos(elev) * Math.sin(az),
      Math.sin(elev),
      Math.cos(elev) * Math.cos(az),
    );
  });

  return (
    <mesh material={material} renderOrder={-10} frustumCulled={false} scale={30000}>
      <sphereGeometry args={[1, 32, 20]} />
    </mesh>
  );
}

function Stars({ world }: { world: React.RefObject<WorldState> }) {
  const geometry = useMemo(() => {
    const count = 900;
    const positions = new Float32Array(count * 3);
    let s = 5;
    const next = () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < count; i += 1) {
      const theta = next() * Math.PI * 2;
      const phi = Math.acos(0.08 + next() * 0.92);
      const rad = 24000;
      positions[i * 3] = rad * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = rad * Math.cos(phi);
      positions[i * 3 + 2] = rad * Math.sin(phi) * Math.sin(theta);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    return geo;
  }, []);

  const material = useMemo(
    () =>
      new THREE.PointsMaterial({
        size: 190,
        map: glowTexture(),
        transparent: true,
        opacity: 0,
        depthWrite: false,
        fog: false,
        blending: THREE.AdditiveBlending,
      }),
    [],
  );

  useEffect(
    () => () => {
      geometry.dispose();
      material.dispose();
    },
    [geometry, material],
  );

  useFrame(() => {
    material.opacity = (world.current?.params.stars ?? 0) * 0.9;
  });

  return <points geometry={geometry} material={material} frustumCulled={false} />;
}

/**
 * Sun, sky fill and shadows.
 *
 * Shadows are the whole point of the lighting: without them the buildings float on the lawn. The
 * shadow camera covers the built area rather than the whole board, or the map resolution spreads
 * so thin that shadows turn into noise.
 */
function Lighting({ world, quality }: { world: React.RefObject<WorldState>; quality: Quality }) {
  /*
   * The light is built once, by hand, with its shadow frustum already correct.
   *
   * Two R3F shortcuts both silently break shadows here: `<orthographicCamera attach="shadow-camera">`
   * never updates the replacement camera's projection matrix, and `<directionalLight castShadow>`
   * resets `shadow.camera` on mount. Either one leaves the shadow pass projecting a 1x1 default
   * view, so the map renders nothing and no shadow ever reaches the ground.
   */
  const sun = useMemo(() => {
    const light = new THREE.DirectionalLight('#ffffff', 1);
    light.castShadow = true;
    const cam = light.shadow.camera;
    cam.left = -3500;
    cam.right = 3500;
    cam.top = 3500;
    cam.bottom = -3500;
    cam.near = 200;
    cam.far = 14000;
    cam.updateProjectionMatrix();
    light.shadow.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
    light.shadow.bias = -0.0004;
    light.shadow.normalBias = 2.2;
    light.shadow.radius = 2.5;
    return light;
    // The map size is the one thing that has to be rebuilt when the tier changes; the rest of the
    // light's configuration is written per frame.
  }, [quality.shadowMapSize]);

  const hemi = useMemo(() => new THREE.HemisphereLight('#ffffff', '#444444', 0.3), []);

  useEffect(
    () => () => {
      sun.shadow.map?.dispose();
      sun.dispose();
      hemi.dispose();
    },
    [sun, hemi],
  );

  // Driven per frame from the live parameters, not from a preset: the sun moves continuously now,
  // and re-running an effect on every hour change would be both slow and unnecessary.
  useFrame(() => {
    const p = world.current?.params;
    if (!p) return;
    const elev = THREE.MathUtils.degToRad(p.sunElevation);
    const az = THREE.MathUtils.degToRad(p.sunAzimuth);
    sun.position.set(
      Math.cos(elev) * Math.sin(az) * SUN_DISTANCE,
      Math.sin(elev) * SUN_DISTANCE,
      Math.cos(elev) * Math.cos(az) * SUN_DISTANCE,
    );
    sun.target.position.set(0, 0, 0);
    sun.target.updateMatrixWorld();
    sun.color.setHex(p.sunColor);
    sun.intensity = p.sunIntensity;

    /*
     * Fill light is deliberately well below the nominal strength. With the hemisphere at full
     * strength plus the environment map, the shadowed side of a building received nearly as much
     * light as the sunlit side: shadows disappeared and the lawn washed out. A strong key and a
     * weak fill is what produces the contrast that reads as "lit scene".
     */
    hemi.color.setHex(p.hemiSky);
    hemi.groundColor.setHex(p.hemiGround);
    hemi.intensity = p.hemiIntensity * 0.3;
  });

  return (
    <>
      <primitive object={hemi} />
      <primitive object={sun} />
    </>
  );
}

/** The metal and glass need something to reflect, or they render black. */
function StudioEnvironment() {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);

  useEffect(() => {
    const pmrem = new THREE.PMREMGenerator(gl);
    const room = new RoomEnvironment();
    const target = pmrem.fromScene(room, 0.04);
    room.dispose();
    pmrem.dispose();

    const previous = scene.environment;
    scene.environment = target.texture;
    scene.environmentIntensity = 0.16;

    return () => {
      scene.environment = previous;
      target.dispose();
    };
  }, [gl, scene]);

  return null;
}

/**
 * Final colour pass: a filmic grade plus a lens vignette.
 *
 * Tone mapping alone leaves the picture technically correct and visually flat — mid-tones are
 * evenly lit and nothing draws the eye. The grade lifts saturation slightly, warms the highlights
 * against cool shadows, and adds a contrast curve, which is what makes it read as a rendered
 * frame rather than a viewport. The vignette is deliberately weak: enough to hold the eye on the
 * board, not enough to darken the corners of the sky.
 */
const GradeShader = {
  name: 'TownGrade',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    saturation: { value: 1.14 },
    contrast: { value: 1.08 },
    vignette: { value: 0.32 },
    warm: { value: new THREE.Vector3(1.04, 1.0, 0.94) },
    cool: { value: new THREE.Vector3(0.95, 1.0, 1.06) },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float saturation;
    uniform float contrast;
    uniform float vignette;
    uniform vec3 warm;
    uniform vec3 cool;
    varying vec2 vUv;
    void main() {
      vec4 texel = texture2D(tDiffuse, vUv);
      vec3 c = texel.rgb;

      float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
      // Split toning: shadows lean cool, highlights lean warm.
      c *= mix(cool, warm, smoothstep(0.15, 0.75, luma));

      c = mix(vec3(luma), c, saturation);
      // Contrast about mid-grey, so the grade does not shift overall exposure.
      c = (c - 0.5) * contrast + 0.5;

      vec2 q = vUv - 0.5;
      float v = 1.0 - vignette * smoothstep(0.25, 0.95, dot(q, q) * 2.2);
      c *= v;

      gl_FragColor = vec4(clamp(c, 0.0, 1.0), texel.a);
    }`,
};

/**
 * Post-processing through three's own composer.
 *
 * `@react-three/postprocessing` was tried first and silently dropped every shadow: its render pass
 * takes over the frame without driving the renderer's shadow map, so the lawn stayed evenly lit no
 * matter how the light was configured. three's `RenderPass` goes through `renderer.render`, which
 * updates the shadow map first, and this is the same pipeline the reference diorama uses.
 */
function PostProcessing({ world, quality }: { world: React.RefObject<WorldState>; quality: Quality }) {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const camera = useThree((s) => s.camera);
  const size = useThree((s) => s.size);

  const composer = useMemo(() => {
    const c = new EffectComposer(gl);
    c.addPass(new RenderPass(scene, camera));
    /*
     * Ambient occlusion is what separates a rendered model from a flat one: it darkens the creases
     * where a building meets the lawn, under eaves and inside window reveals, so the geometry
     * reads as solid even where the sun does not reach. Without it a cast shadow is the only
     * depth cue and the scene looks like cardboard.
     *
     * It is also the single most expensive pass — a full-screen ray march plus a denoise — and it
     * is what a phone cannot afford. On the lower tiers it is left out entirely, which costs some
     * depth in the creases and buys back a stable frame.
     */
    if (quality.ao) {
      const ao = new GTAOPass(scene, camera, size.width, size.height);
      ao.output = GTAOPass.OUTPUT.Default;
      ao.blendIntensity = 1;
      ao.updateGtaoMaterial({
        radius: 120,
        distanceExponent: 1.4,
        thickness: 2,
        scale: 1.3,
        samples: 12,
        distanceFallOff: 1,
        screenSpaceRadius: false,
      });
      ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 });
      c.addPass(ao);
    }

    const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.3, 0.5, 0.9);
    c.addPass(bloom);
    c.addPass(new OutputPass());
    /*
     * Antialiasing comes after tone mapping, where the edges are in display space and the
     * detector can see them. The canvas's own MSAA is bypassed entirely: rendering goes into the
     * composer's float targets, so without this pass every roof edge is stair-stepped.
     */
    c.addPass(new SMAAPass(size.width, size.height));
    c.addPass(new ShaderPass(GradeShader));
    return c;
    /*
     * Built once and resized afterwards, never rebuilt.
     *
     * The passes used to be rebuilt whenever the canvas changed size. On a phone the canvas changes
     * size every time the browser's address bar slides in or out, which happens while the page is
     * being scrolled — so a scroll tore down and reallocated every render target in the middle of
     * the gesture. For the frames in between there was nothing to draw into, and the picture
     * flashed. `setSize` below does the same job without throwing the passes away.
     */
  }, [gl, scene, camera, quality.ao]);
  useEffect(() => {
    composer.setPixelRatio(gl.getPixelRatio());
    composer.setSize(size.width, size.height);
  }, [composer, gl, size]);

  useEffect(
    () => () => {
      composer.dispose();
    },
    [composer],
  );

  // Priority 1 takes over the frame from R3F's own render call.
  useFrame((_, delta) => {
    const p = world.current?.params;
    if (p) {
      for (const pass of composer.passes) {
        if (pass instanceof UnrealBloomPass) {
          pass.strength = p.bloomStrength;
          pass.radius = p.bloomRadius;
          pass.threshold = p.bloomThreshold;
        }
      }
    }
    composer.render(delta);
  }, 1);

  return null;
}

/** Exposure and fog follow the world parameters; the renderer is only reachable through `useThree`. */
function RendererSettings({ world }: { world: React.RefObject<WorldState> }) {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const fog = useMemo(() => new THREE.FogExp2(0xc3d6e8, 0.00002), []);

  useEffect(() => {
    scene.fog = fog;
    return () => {
      scene.fog = null;
    };
  }, [scene, fog]);

  useFrame(() => {
    const p = world.current?.params;
    if (!p) return;
    gl.toneMapping = THREE.ACESFilmicToneMapping;
    gl.toneMappingExposure = p.exposure;
    fog.color.setHex(p.fogColor);
    /*
     * Capped, and the cap is what keeps fog from erasing the town.
     *
     * The camera sits about 5,000 units from the middle of a board several thousand units across,
     * so an exponential fog has already swallowed most of its strength by the time it reaches the
     * nearest building. Anything above roughly 0.00016 turns the middle of the frame into a white
     * wall while the far edge is still clear — which is the opposite of how fog looks. The weather
     * profiles below this cap keep their ordering, so fog is still visibly thicker than rain.
     */
    fog.density = Math.min(p.fogDensity, 0.00016);
  });

  return null;
}

function TownWorld({ quality }: { quality: Quality }) {
  const { ref } = useWorld();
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

  /*
   * The sun direction is handed to the lake so its specular highlight agrees with the shadows.
   * The light has to sit where it does to throw readable shadows; the lake's highlight then has to
   * match, or the water glints in a direction nothing else in the scene is lit from.
   *
   * It is one vector updated in place rather than a value computed per render: the live parameters
   * are replaced every frame, and a `useMemo` that reads a ref never re-runs, so the lake would
   * keep the first frame's sun forever.
   */
  const sunDirection = useMemo(() => new THREE.Vector3(0.4, 0.8, 0.3), []);
  useFrame(() => {
    const p = ref.current?.params;
    if (!p) return;
    const elev = THREE.MathUtils.degToRad(p.sunElevation);
    const az = THREE.MathUtils.degToRad(p.sunAzimuth);
    sunDirection.set(Math.cos(elev) * Math.sin(az), Math.sin(elev), Math.cos(elev) * Math.cos(az));
  });

  return (
    <>
      <RendererSettings world={ref} />
      <StudioEnvironment />
      <SkyDome world={ref} />
      <Stars world={ref} />
      <Lighting world={ref} quality={quality} />
      <TyndallBeams world={ref} />
      <CloudLayer world={ref} extent={5200} enabled={quality.clouds} />
      <WeatherParticles world={ref} extent={5600} height={2600} />
      <Fireflies world={ref} extent={4200} />
      <Lightning world={ref} />

        <TownActors3D
          world={ref}
          quality={quality}
          zones={zones}
        agents={agents}
        activeBridges={activeBridges}
        orbEvents={orbEvents}
        agentPulses={agentPulses}
        circuitTraffic={circuitTraffic}
        pulseMode={pulseMode}
        tabVisible={tabVisible}
        sunDirection={sunDirection}
        onSelectZone={(zoneId) => setInspectorTarget({ kind: 'zone', zoneId })}
        onSelectAgent={(agentId) => {
          void openAgentChat(agentId);
        }}
      />

      <PostProcessing world={ref} quality={quality} />
      <CameraController />
    </>
  );
}

export function TownCanvas3D() {
  /*
   * The quality tier is chosen once, from what the device is. It is read on every render but
   * never changes, so the detection cost is paid once per mount.
   */
  const quality = useMemo(() => detectQuality().quality, []);
  const [tabVisible, setTabVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  );

  /*
   * The resolution starts at the device's native ratio and is lowered only if frames come in late.
   *
   * Capping the ratio in advance is what made phones blurry: a 3× screen was being drawn at 1× and
   * upscaled by the compositor. Starting at native and stepping down on evidence keeps the picture
   * sharp on everything that can keep up, and gives a softer rather than a stuttering scene on the
   * devices that cannot. `pixelRatioLadder` holds the reasoning for the floor.
   */
  const devicePixelRatio =
    typeof window === 'undefined' ? 1 : Math.min(window.devicePixelRatio || 1, 3);
  const ladder = useMemo(
    () => pixelRatioLadder(devicePixelRatio, quality.maxPixelRatio),
    [devicePixelRatio, quality.maxPixelRatio],
  );
  const [dpr, setDpr] = useState<number>(() => ladder[0]!);

  useEffect(() => {
    const onVisibilityChange = () => {
      setTabVisible(document.visibilityState === 'visible');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  return (
    <div className="absolute inset-0 w-full h-full">
      <Canvas
        shadows
        frameloop={tabVisible ? 'always' : 'demand'}
        dpr={dpr}
        camera={{ position: [1500, 2600, 4300], fov: 40, near: 60, far: 60000 }}
        gl={{
          /*
           * No canvas MSAA. Every frame is drawn into the composer's own targets and antialiased
           * by the SMAA pass, so a multisampled default framebuffer would antialias nothing and
           * cost a second full-resolution buffer to hold — which on a phone is exactly the kind of
           * allocation that makes the driver start evicting render targets, and the picture starts
           * flashing black blocks.
           */
          antialias: false,
          powerPreference: 'high-performance',
          preserveDrawingBuffer: quality.preserveDrawingBuffer,
        }}
      >
        <TownWorld quality={quality} />
        <ResolutionWatchdog ladder={ladder} onStep={setDpr} />
      </Canvas>
    </div>
  );
}

/**
 * Watches the frame time and steps the pixel ratio down when the device cannot hold it.
 *
 * It lives inside `Canvas` because `useFrame` only exists there — the first version of this was a
 * hook on the outer component, which threw "Hooks can only be used within the Canvas component"
 * and took the whole scene down.
 *
 * Two consecutive bad windows are needed to step, so a texture upload or a garbage collection
 * cannot cause it, and the ratio never steps back up, so the resolution cannot oscillate.
 */
function ResolutionWatchdog({
  ladder,
  onStep,
}: {
  ladder: number[];
  onStep: (ratio: number) => void;
}) {
  const health = useRef<FrameHealth>({ strikes: 0, ratio: ladder[0]!, step: 0 });
  const sampler = useRef<{ frames: number; total: number }>({ frames: 0, total: 0 });

  useFrame((_, delta) => {
    const s = sampler.current;
    s.frames += 1;
    s.total += delta * 1000;
    // About a second of frames at 60 Hz: long enough that one hitch is not a sample.
    if (s.frames < 60) return;
    const mean = s.total / s.frames;
    s.frames = 0;
    s.total = 0;
    const next = stepResolution(health.current, mean, ladder);
    if (next.ratio !== health.current.ratio) onStep(next.ratio);
    health.current = next;
  });

  return null;
}
