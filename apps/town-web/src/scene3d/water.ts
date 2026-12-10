/**
 * The lake's surface.
 *
 * The first version used three's `Water`, which re-renders the whole scene from a mirrored camera
 * and samples that image with a ripple distortion. Two things were wrong with it. It looked like
 * a mirror: a flat pane with a sharp reflection in it, which is what a mirror does and what a
 * lake does not. And it cost a second full scene render every frame, which is most of what made
 * the console stutter on a phone.
 *
 * This is a different model. There is no mirror pass at all. The surface is shaded from what is
 * actually there:
 *
 *   - Depth. The shoreline function is reproduced in the shader, so every pixel knows how far it
 *     is from the shore. Shallow water is a clear turquoise you can see the bed through; the
 *     middle is deep and dark. That gradient is most of what makes water read as water.
 *   - A soft sky. Reflection is a blend of the sky's own zenith and horizon colours by view
 *     angle, not a photograph of the scene. There is nothing sharp in it to mirror.
 *   - Broad, slow swell. The normals come from a few low-frequency waves, so the highlights are
 *     wide and lazy rather than glitter.
 *   - A soft edge. The water fades out at the shore instead of ending at a polygon edge.
 *
 * It is also far cheaper: one draw call, no extra render target.
 */
import * as THREE from 'three';

/** The shoreline wobble, as GLSL. Must match `shoreRadius` in `landscapeGeometry.ts`. */
const SHORE_GLSL = /* glsl */ `
  float shoreRadius(float a, float base) {
    return base * (1.0
      + 0.20 * sin(a * 2.0 + 0.6)
      + 0.11 * sin(a * 3.0 + 1.9)
      + 0.07 * sin(a * 5.0 + 4.1)
      + 0.04 * sin(a * 9.0 + 0.3));
  }`;

export interface WaterSurface {
  mesh: THREE.Mesh;
  uniforms: Record<string, THREE.IUniform>;
}

export interface WaterOptions {
  /** The lake's base radius, before the shoreline wobble. */
  base: number;
  /**
   * The surface geometry, already laid flat and facing up.
   *
   * It is built by `shoreGeometry` rather than here, so the water uses the same outline code path
   * as the beach and the bed. Building it separately produced a mirrored outline — the shape is
   * drawn in XY and laid flat by a rotation that maps y to -z, and getting that sign wrong puts
   * the water somewhere the beach is not.
   */
  geometry: THREE.BufferGeometry;
  /** Height of the surface. */
  y: number;
  /** Where the lake sits on the board. */
  centre: THREE.Vector2;
}

export function buildWaterSurface(opts: WaterOptions): WaterSurface {
  const uniforms: Record<string, THREE.IUniform> = {
    time: { value: 0 },
    base: { value: opts.base },
    /** Deep-water colour, and the colour shallow water fades towards. */
    deep: { value: new THREE.Color('#0b3a52') },
    shallow: { value: new THREE.Color('#3fa8b0') },
    /** Sky colours for the soft reflection. */
    skyTop: { value: new THREE.Color('#2f6fd0') },
    skyHorizon: { value: new THREE.Color('#b9d4ee') },
    sunDirection: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
    sunColor: { value: new THREE.Color('#ffffff') },
    /** 0..1: how much sky reaches the surface. Night turns it down. */
    skyAmount: { value: 0.5 },
    /** Overall brightness. The shader is unlit, so the board dims it at night. */
    light: { value: 1 },
    /** 0..1: frozen. Ice stops the swell and turns the surface pale and matte. */
    frozen: { value: 0 },
    /** Ripple scale in world units. */
    size: { value: 1 },
  };

  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms,
    vertexShader: /* glsl */ `
      varying vec2 vLocal;
      varying vec3 vWorld;
      void main() {
        // The geometry arrives already laid flat, so its local xz is the horizontal position the
        // shoreline function is parameterised in — the angle and radius are both read from it.
        vLocal = position.xz;
        vec4 world = modelMatrix * vec4(position, 1.0);
        vWorld = world.xyz;
        gl_Position = projectionMatrix * viewMatrix * world;
      }`,
    fragmentShader: /* glsl */ `
      uniform float time;
      uniform float base;
      uniform vec3 deep;
      uniform vec3 shallow;
      uniform vec3 skyTop;
      uniform vec3 skyHorizon;
      uniform vec3 sunDirection;
      uniform vec3 sunColor;
      uniform float skyAmount;
      uniform float light;
      uniform float frozen;
      uniform float size;

      varying vec2 vLocal;
      varying vec3 vWorld;
      ${SHORE_GLSL}

        /*
         * A broad, slow swell. Four waves at different headings, wavelengths and speeds, which is
         * enough to stop the surface reading as a single scrolling texture while staying gentle
         * enough that the highlights stay wide. The headings are deliberately non-orthogonal: two
         * waves crossing at right angles produce a regular lattice, which shows up as a visible
         * dot grid in the highlights.
         */
        float swell(vec2 p, float t) {
          float h = 0.0;
          h += sin(dot(p, vec2(0.019, 0.011)) + t * 0.55) * 0.55;
          h += sin(dot(p, vec2(-0.013, 0.022)) - t * 0.42) * 0.45;
          h += sin(dot(p, vec2(0.031, -0.017)) + t * 0.71) * 0.30;
          h += sin(dot(p, vec2(0.007, 0.036)) - t * 0.33) * 0.22;
          return h;
        }

      void main() {
        vec2 p = vWorld.xz * size;

        // Depth from the shore, using the same outline the geometry was built from.
        float ang = atan(vLocal.y, vLocal.x);
        float shoreR = shoreRadius(ang, base);
        float r = length(vLocal);
        /*
         * 0 at the shore, 1 in the middle.
         *
         * The measurement starts a little inside the edge rather than at it. A shape's own
         * triangles reach exactly to the shore radius, so a depth measured from there is zero over
         * most of the fan-shaped interior and the water is only visible in a small patch at the
         * centre — which looks like no water at all. Inset by 8% so the fade covers the outer rim
         * and the whole body is drawn.
         */
        float depth = clamp(1.0 - r / (shoreR * 0.92), 0.0, 1.0);

        // The swell flattens as the water freezes, and its normal with it.
        float e = 14.0;
        float h0 = swell(p, time);
        float hx = swell(p + vec2(e, 0.0), time);
        float hz = swell(p + vec2(0.0, e), time);
        float strength = 0.85 * (1.0 - frozen * 0.9);
        vec3 n = normalize(vec3((h0 - hx) * strength, 1.0, (h0 - hz) * strength));

        vec3 view = normalize(cameraPosition - vWorld);

        /*
         * Fresnel, but gentler than the physical curve. Real water goes almost fully reflective
         * at a grazing angle, which at this camera's shallow pitch would turn the whole lake into
         * sky. The exponent is low enough that the body colour still shows through at the far
         * shore, which is where the depth gradient is most visible.
         */
        float fres = pow(1.0 - clamp(dot(view, n), 0.0, 1.0), 2.6);

        // Body: shallow is bright and clear, deep is dark. The bed shows through the shallows.
        vec3 body = mix(shallow, deep, smoothstep(0.0, 0.62, depth));

        // A soft sky, not a mirror: the reflection is the sky's own gradient by view angle.
        vec3 sky = mix(skyHorizon, skyTop, clamp(view.y * 1.6 + 0.25, 0.0, 1.0));
        vec3 c = mix(body, sky, fres * clamp(skyAmount, 0.0, 1.0) * 0.85);

        /*
         * Sun glitter with a wide lobe. A tight lobe gives single-pixel sparkle, which reads as
         * glitter on a mirror; a wide one gives a broad sheen that slides across the swell, which
         * is what low sunlight on water looks like.
         */
        // GLSL ES reserves the names half and reflect, and three reports shader errors only in a
        // development build, so a local named after either fails silently in production.
        vec3 halfway = normalize(sunDirection + view);
        /*
         * A broad sheen rather than glitter. The lobe is wide and the whole term is capped well
         * below white: a tight lobe gives single-pixel sparkle that reads as glitter on a mirror,
         * and an uncapped one blows out into hard white patches wherever the swell lines up.
         */
        float sheen = pow(max(dot(n, halfway), 0.0), 24.0);
        c += sunColor * min(sheen, 1.0) * 0.26 * (1.0 - frozen * 0.8) * step(0.02, skyAmount);

        /*
         * Light on the shallows, where the bed is close enough to catch it. It has to follow the
         * swell rather than being a pattern of its own: a separate grid of sines laid over the
         * water shows up as a regular dot lattice, which looks like a texture and not like light.
         * So it reads the same height field, banded by the wave crest.
         */
        float ripple = smoothstep(0.35, 1.0, h0 * 0.5 + 0.5);
        c += sunColor * ripple * 0.07 * (1.0 - depth) * (1.0 - frozen);

        // Ice is pale, matte and faintly blue.
        c = mix(c, vec3(0.78, 0.86, 0.92) * (0.55 + 0.45 * light), frozen * 0.82);

        /*
         * Fade out at the shore rather than ending at a polygon edge. A hard edge is what makes
         * a lake look like a blue sticker; a soft one makes the water look like it is sitting in
         * the ground.
         */
        float alpha = smoothstep(0.0, 0.10, depth) * mix(0.80, 0.96, depth);
        alpha = mix(alpha, 0.95, frozen);

        gl_FragColor = vec4(c * light, alpha);      }`,
  });

  const mesh = new THREE.Mesh(opts.geometry, material);
  mesh.position.set(opts.centre.x, opts.y, opts.centre.y);
  mesh.renderOrder = 2;
  return { mesh, uniforms };
}
