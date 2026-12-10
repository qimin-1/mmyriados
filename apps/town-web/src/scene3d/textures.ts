/**
 * Procedural textures.
 *
 * Nothing is downloaded: a miniature city only needs a few repeating patterns, and generating them
 * on a canvas keeps the page self-contained and the textures small. Every colour texture is tagged
 * sRGB; the maps are pure data.
 */
import * as THREE from 'three';

function canvas(size: number): { c: HTMLCanvasElement; g: CanvasRenderingContext2D } {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d');
  if (g === null) throw new Error('2D canvas unavailable');
  return { c, g };
}

function finish(c: HTMLCanvasElement, repeatX = 1, repeatY = 1): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeatX, repeatY);
  t.anisotropy = 8;
  return t;
}

/** Small deterministic generator so the city looks the same on every load. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Window facade: colour, emissive and roughness maps drawn from one layout so lit panes sit
 * exactly on the windows.
 *
 * The pane grid is 6 columns by 8 rows. Larger panes than a naive grid plus real mullions and
 * spandrel bands is what stops a facade reading as a mosaic: at board scale the eye looks for
 * window *shapes*, not for dots.
 *
 * Lit panes are sparse by design. A real building at night is mostly dark with scattered lit
 * rooms, and a facade where every pane glows is the "mosaic" look.
 */
export function facadeTextures(seed: number): {
  map: THREE.CanvasTexture;
  emissiveMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const size = 512;
  const cols = 6;
  const rows = 8;
  const r = rng(seed);

  const { c: colorC, g: cg } = canvas(size);
  const { c: glowC, g: gg } = canvas(size);
  const { c: roughC, g: rg } = canvas(size);

  // wall base: a warm stone with faint panel joints
  cg.fillStyle = '#d2d6dc';
  cg.fillRect(0, 0, size, size);
  gg.fillStyle = '#000000';
  gg.fillRect(0, 0, size, size);
  rg.fillStyle = '#b0b0b0';
  rg.fillRect(0, 0, size, size);

  const cellW = size / cols;
  const cellH = size / rows;

  // vertical panel joints
  for (let col = 0; col <= cols; col += 1) {
    cg.fillStyle = 'rgba(70,78,90,0.28)';
    cg.fillRect(col * cellW - 1, 0, 2, size);
  }
  // horizontal spandrel band per floor: a darker strip under each window row
  for (let row = 0; row < rows; row += 1) {
    const y = row * cellH;
    cg.fillStyle = 'rgba(96,104,118,0.42)';
    cg.fillRect(0, y, size, cellH * 0.16);
    cg.fillStyle = 'rgba(255,255,255,0.16)';
    cg.fillRect(0, y + cellH * 0.16, size, 2);
    // slight tone shift per floor so the wall is not one flat colour
    const shade = Math.floor(r() * 14) - 7;
    cg.fillStyle = shade > 0 ? `rgba(255,255,255,${shade / 255})` : `rgba(0,0,0,${-shade / 255})`;
    cg.fillRect(0, y, size, cellH);
  }

  const padX = cellW * 0.17;
  const padTop = cellH * 0.26;
  const padBottom = cellH * 0.2;

  for (let row = 0; row < rows; row += 1) {
    // A floor shares a lighting state most of the time; a few rooms break the pattern.
    const floorLit = r() < 0.34;
    for (let col = 0; col < cols; col += 1) {
      const x = col * cellW + padX;
      const y = row * cellH + padTop;
      const w = cellW - padX * 2;
      const h = cellH - padTop - padBottom;

      // recessed reveal: a dark shadow line at the top and left of each opening
      cg.fillStyle = 'rgba(30,36,46,0.6)';
      cg.fillRect(x - 2, y - 2, w + 4, h + 4);

      // glass: a deep blue-grey that picks up the sky
      const tint = 46 + Math.floor(r() * 22);
      cg.fillStyle = `rgb(${tint},${tint + 16},${tint + 34})`;
      cg.fillRect(x, y, w, h);
      rg.fillStyle = '#242424';
      rg.fillRect(x, y, w, h);

      // mullion: one vertical bar, splitting the pane in two
      cg.fillStyle = 'rgba(26,30,38,0.85)';
      cg.fillRect(x + w / 2 - 1.5, y, 3, h);
      // sill
      cg.fillStyle = 'rgba(214,220,228,0.9)';
      cg.fillRect(x - 3, y + h, w + 6, 3);

      // Lit rooms are the exception, and they are warm rather than uniform white.
      const lit = floorLit ? r() < 0.62 : r() < 0.1;
      if (lit) {
        const warm = r() < 0.82;
        const a = 0.5 + r() * 0.5;
        gg.fillStyle = warm
          ? `rgba(255,${188 + Math.floor(r() * 34)},${104 + Math.floor(r() * 46)},${a})`
          : `rgba(${176 + Math.floor(r() * 40)},${214 + Math.floor(r() * 30)},255,${a})`;
        gg.fillRect(x, y, w, h);
        // blinds: the upper part of a lit window is often shaded
        if (r() < 0.55) {
          gg.fillStyle = 'rgba(0,0,0,0.45)';
          gg.fillRect(x, y, w, h * (0.25 + r() * 0.35));
        }
        // the mullion stays dark against the light
        gg.fillStyle = 'rgba(0,0,0,0.75)';
        gg.fillRect(x + w / 2 - 1.5, y, 3, h);
      }
    }
  }

  return {
    map: finish(colorC),
    emissiveMap: finish(glowC),
    roughnessMap: finish(roughC),
  };
}

/**
 * Board surface: paved plaza.
 *
 * The board used to be near-black asphalt, which at board scale read as a black floor under the
 * buildings. A light warm stone keeps the miniature legible in every time of day and lets the
 * shadows — which are the actual point of the lighting — show up.
 */
export function groundTexture(): THREE.CanvasTexture {
  const size = 1024;
  const { c, g } = canvas(size);
  g.fillStyle = '#b4afa4';
  g.fillRect(0, 0, size, size);

  const r = rng(77);
  // paving joints: a fine grid of slightly darker lines
  g.strokeStyle = 'rgba(60,58,52,0.16)';
  g.lineWidth = 1;
  const pavers = 48;
  for (let i = 0; i <= pavers; i += 1) {
    const p = (i / pavers) * size;
    g.beginPath();
    g.moveTo(p, 0);
    g.lineTo(p, size);
    g.moveTo(0, p);
    g.lineTo(size, p);
    g.stroke();
  }
  // per-paver tone variation, so the surface is not a single flat fill
  const step = size / pavers;
  for (let x = 0; x < pavers; x += 1) {
    for (let y = 0; y < pavers; y += 1) {
      const v = 150 + Math.floor(r() * 44);
      g.fillStyle = `rgba(${v + 6},${v + 2},${v - 8},0.34)`;
      g.fillRect(x * step + 1, y * step + 1, step - 2, step - 2);
    }
  }
  // grain
  for (let i = 0; i < 5200; i += 1) {
    const x = r() * size;
    const y = r() * size;
    const v = 120 + Math.floor(r() * 60);
    g.fillStyle = `rgba(${v},${v},${v - 6},0.22)`;
    g.fillRect(x, y, 1 + r() * 2, 1 + r() * 2);
  }
  return finish(c, 2, 2);
}

/** Soft round sprite for light beams, lens glows and stars. */
export function glowTexture(): THREE.CanvasTexture {
  const size = 256;
  const { c, g } = canvas(size);
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.25, 'rgba(255,255,255,0.55)');
  grad.addColorStop(0.6, 'rgba(255,255,255,0.14)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/**
 * Lawn: colour, plus a normal map that gives the grass blades a direction to catch the light.
 *
 * A flat green plane reads as a billiard table no matter how good the lighting is. The colour map
 * carries clumps and worn patches at two scales; the normal map is derived from a height field so
 * the low sun rakes across the blades and produces grain instead of a uniform fill.
 *
 * Two colour maps are produced, not one. The blade detail is only legible close up — tiled at the
 * size that looks right from the overview camera it turns into noise, because the eye can no
 * longer resolve individual strokes. So the fine map is for the near lawn and `broad` is a
 * low-frequency version for the ground beyond the board, which is always seen from far away.
 */
export function turfTextures(): {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  broad: THREE.CanvasTexture;
} {
  const size = 1024;
  const r = rng(907);
  const { c: colorC, g: cg } = canvas(size);
  const { g: hg } = canvas(size);
  const { c: roughC, g: rg } = canvas(size);
  const { c: broadC, g: bg } = canvas(size);

  cg.fillStyle = '#5a8f45';
  cg.fillRect(0, 0, size, size);
  hg.fillStyle = '#808080';
  hg.fillRect(0, 0, size, size);
  rg.fillStyle = '#e8e8e8';
  rg.fillRect(0, 0, size, size);
  bg.fillStyle = '#5f9249';
  bg.fillRect(0, 0, size, size);

  // Broad patches: drier and lusher areas, so the lawn is not one hue.
  for (let i = 0; i < 90; i += 1) {
    const x = r() * size;
    const y = r() * size;
    const rad = 90 + r() * 190;
    const lush = r() < 0.55;
    const tint = lush ? [74, 138, 58] : [136, 158, 84];
    const rough = lush ? 150 : 255;
    /*
     * Each patch is drawn four times — once per wrapped offset — so a patch that crosses a tile
     * edge reappears on the far side and the texture repeats without a seam. The gradients have to
     * be rebuilt at the offset position: a gradient is anchored to absolute canvas coordinates,
     * so reusing one built for (x, y) on a circle at (x - size, y) fills it with the transparent
     * tail of the gradient and leaves a visible tile boundary in the result.
     */
    for (const ox of [-size, 0, size]) {
      for (const oy of [-size, 0, size]) {
        const cx = x + ox;
        const cy = y + oy;
        const grad = cg.createRadialGradient(cx, cy, 0, cx, cy, rad);
        grad.addColorStop(0, `rgba(${tint[0]},${tint[1]},${tint[2]},${lush ? 0.24 : 0.18})`);
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        cg.fillStyle = grad;
        cg.beginPath();
        cg.arc(cx, cy, rad, 0, Math.PI * 2);
        cg.fill();

        // Lush grass is a little glossier than dry grass, which is what makes the sun's sheen
        // break up across the lawn instead of sitting on it as one even wash.
        const rgrad = rg.createRadialGradient(cx, cy, 0, cx, cy, rad);
        rgrad.addColorStop(0, `rgba(${rough},${rough},${rough},0.5)`);
        rgrad.addColorStop(1, 'rgba(0,0,0,0)');
        rg.fillStyle = rgrad;
        rg.beginPath();
        rg.arc(cx, cy, rad, 0, Math.PI * 2);
        rg.fill();

        // The broad map takes the same patches at full strength: without the blade detail to hide
        // them, the far ground needs them to avoid being a flat wash.
        const bgrad = bg.createRadialGradient(cx, cy, 0, cx, cy, rad);
        bgrad.addColorStop(0, lush ? 'rgba(70,132,56,0.34)' : 'rgba(140,160,88,0.28)');
        bgrad.addColorStop(1, 'rgba(0,0,0,0)');
        bg.fillStyle = bgrad;
        bg.beginPath();
        bg.arc(cx, cy, rad, 0, Math.PI * 2);
        bg.fill();
      }
    }
  }

  // Blades: thousands of short strokes, each also raising the height field.
  for (let i = 0; i < 26_000; i += 1) {
    const x = r() * size;
    const y = r() * size;
    const len = 3 + r() * 7;
    const lean = (r() - 0.5) * 0.9;
    const shade = Math.floor(r() * 60);
    cg.strokeStyle =
      r() < 0.5 ? `rgba(${70 + shade},${120 + shade},${52 + shade / 2},0.55)` : `rgba(${96 + shade},${146 + shade},${70 + shade / 2},0.5)`;
    cg.lineWidth = 1 + r() * 1.2;
    cg.beginPath();
    cg.moveTo(x, y);
    cg.lineTo(x + lean * len, y - len);
    cg.stroke();

    const h = 110 + Math.floor(r() * 130);
    hg.strokeStyle = `rgb(${h},${h},${h})`;
    hg.lineWidth = 1.2;
    hg.beginPath();
    hg.moveTo(x, y);
    hg.lineTo(x + lean * len, y - len);
    hg.stroke();
  }

  // Worn dirt showing through where the grass is thin. Kept sparse and faint: at board scale the
  // camera sees this tile a dozen times over, and anything stronger reads as a camouflage
  // pattern rather than as a lawn.
  for (let i = 0; i < 90; i += 1) {
    const x = r() * size;
    const y = r() * size;
    cg.fillStyle = `rgba(${122 + Math.floor(r() * 30)},${112 + Math.floor(r() * 24)},${74 + Math.floor(r() * 20)},${0.05 + r() * 0.08})`;
    cg.beginPath();
    cg.arc(x, y, 3 + r() * 9, 0, Math.PI * 2);
    cg.fill();
  }

  const map = finish(colorC);
  const normalMap = heightToNormal(hg, 1.7);
  const roughnessMap = finish(roughC);
  // One tile covers 480 world units: small enough that the blades survive a 6000-unit camera
  // distance, large enough that the repeat does not turn into visible wallpaper.
  for (const t of [map, normalMap, roughnessMap]) t.repeat.set(1, 1);
  return { map, normalMap, roughnessMap, broad: finish(broadC) };
}

/**
 * Tarmac for the roads: aggregate speckle, tyre-polished lanes and a matching normal map.
 */
export function asphaltTextures(): {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
} {
  const size = 512;
  const r = rng(331);
  const { c, g } = canvas(size);
  const { g: hg } = canvas(size);
  g.fillStyle = '#4a4d52';
  g.fillRect(0, 0, size, size);
  hg.fillStyle = '#808080';
  hg.fillRect(0, 0, size, size);

  for (let i = 0; i < 16_000; i += 1) {
    const x = r() * size;
    const y = r() * size;
    const v = 40 + Math.floor(r() * 90);
    g.fillStyle = `rgba(${v},${v + 2},${v + 6},${0.35 + r() * 0.4})`;
    g.fillRect(x, y, 1 + r() * 2.2, 1 + r() * 2.2);
    const h = 90 + Math.floor(r() * 150);
    hg.fillStyle = `rgb(${h},${h},${h})`;
    hg.fillRect(x, y, 1.5, 1.5);
  }
  // Lighter, smoother wheel tracks along the road's length (the texture's V axis).
  for (const lane of [0.28, 0.72]) {
    const grad = g.createLinearGradient((lane - 0.12) * size, 0, (lane + 0.12) * size, 0);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(0.5, 'rgba(150,152,158,0.22)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect((lane - 0.12) * size, 0, 0.24 * size, size);
  }
  // A few sealed cracks.
  for (let i = 0; i < 9; i += 1) {
    g.strokeStyle = `rgba(24,26,30,${0.3 + r() * 0.3})`;
    g.lineWidth = 1 + r();
    g.beginPath();
    let x = r() * size;
    let y = r() * size;
    g.moveTo(x, y);
    for (let s = 0; s < 7; s += 1) {
      x += (r() - 0.5) * 60;
      y += 20 + r() * 40;
      g.lineTo(x, y);
    }
    g.stroke();
  }

  return { map: finish(c), normalMap: heightToNormal(hg, 1.4) };
}

/**
 * Ripple normals for the lake.
 *
 * three's `Water` wants a tiling normal map, and this scene downloads nothing, so the ripple field
 * is generated: a smoothed random height field converted to normals. Smoothed rather than white
 * noise, because real ripples are rounded swells — the specular highlights on a white-noise normal
 * map are single-pixel sparkle, which reads as glitter instead of water.
 */
export function waterNormals(): THREE.CanvasTexture {
  const size = 256;
  const r = rng(1231);
  const grid = 32;
  const field = new Float32Array(grid * grid);
  for (let i = 0; i < field.length; i += 1) field[i] = r();

  // Bilinear sample of the coarse field, wrapping so the tile repeats without a seam.
  const at = (x: number, y: number): number => {
    const gx = ((x % grid) + grid) % grid;
    const gy = ((y % grid) + grid) % grid;
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const x1 = (x0 + 1) % grid;
    const y1 = (y0 + 1) % grid;
    const fx = gx - x0;
    const fy = gy - y0;
    // smoothstep the interpolation so the swells are round, not creased
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const a = field[y0 * grid + x0]!;
    const b = field[y0 * grid + x1]!;
    const c = field[y1 * grid + x0]!;
    const d = field[y1 * grid + x1]!;
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
  const height = (x: number, y: number): number => {
    const u = (x / size) * grid;
    const v = (y / size) * grid;
    // two scales of swell
    return at(u, v) * 0.65 + at(u * 2 + 7.3, v * 2 + 2.1) * 0.35;
  };

  const { c, g } = canvas(size);
  const out = g.createImageData(size, size);
  const strength = 9;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = height(x + 1, y) - height(x - 1, y);
      const dy = height(x, y + 1) - height(x, y - 1);
      const nx = -dx * strength;
      const ny = -dy * strength;
      const len = Math.hypot(nx, ny, 1);
      const i = (y * size + x) * 4;
      out.data[i] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      out.data[i + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      out.data[i + 2] = Math.round(((1 / len) * 0.5 + 0.5) * 255);
      out.data[i + 3] = 255;
    }
  }
  g.putImageData(out, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  return t;
}

/**
 * Turn a grayscale height canvas into a tangent-space normal map.
 *
 * This is what makes a surface respond to light direction instead of just having a colour: the
 * sun raking across the lawn lights one side of each blade and shades the other.
 */
function heightToNormal(height: CanvasRenderingContext2D, strength: number): THREE.CanvasTexture {
  const size = height.canvas.width;
  const src = height.getImageData(0, 0, size, size).data;
  const { c, g } = canvas(size);
  const out = g.createImageData(size, size);
  const at = (x: number, y: number): number => {
    // Wrap so the tile repeats seamlessly.
    const wx = ((x % size) + size) % size;
    const wy = ((y % size) + size) % size;
    return src[(wy * size + wx) * 4] ?? 128;
  };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = (at(x + 1, y) - at(x - 1, y)) / 255;
      const dy = (at(x, y + 1) - at(x, y - 1)) / 255;
      const nx = -dx * strength;
      const ny = -dy * strength;
      const nz = 1;
      const len = Math.hypot(nx, ny, nz);
      const i = (y * size + x) * 4;
      out.data[i] = Math.round(((nx / len) * 0.5 + 0.5) * 255);
      out.data[i + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255);
      out.data[i + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255);
      out.data[i + 3] = 255;
    }
  }
  g.putImageData(out, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  return t;
}

/**
 * A band of soil, for the side of the ground slab.
 *
 * The slab is cut through the earth, so its side has to show what earth looks like in section:
 * horizontal bedding that wanders, pebbles and grit, and a few paler seams. A flat colour per
 * layer reads as a stack of painted boxes instead, which is the "thin sheet" look the side of the
 * ground has when it has no grain at all.
 *
 * The tile repeats horizontally but not vertically — each layer gets its own stretch of it — so
 * `v` is left to the caller through `repeat`.
 */
export function soilTexture(seed: number, tint: string, repeatX: number, repeatY: number): THREE.CanvasTexture {
  const size = 256;
  const { c, g } = canvas(size);
  const r = rng(seed);
  g.fillStyle = tint;
  g.fillRect(0, 0, size, size);

  // Bedding: long, nearly horizontal bands that wander slightly, so the section reads as layers
  // that were laid down rather than as stripes.
  for (let i = 0; i < 22; i += 1) {
    const y0 = r() * size;
    const drift = (r() - 0.5) * 10;
    const dark = r() < 0.5;
    g.strokeStyle = dark ? `rgba(0,0,0,${0.05 + r() * 0.1})` : `rgba(255,240,215,${0.04 + r() * 0.08})`;
    g.lineWidth = 1 + r() * 5;
    g.beginPath();
    for (let x = 0; x <= size; x += 16) {
      const y = y0 + Math.sin((x / size) * Math.PI * 2 * (1 + Math.floor(r() * 2)) + i) * drift;
      // Draw at x and at x - size so the tile wraps without a seam at the left and right edges.
      if (x === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
    g.beginPath();
    g.translate(-size, 0);
    g.moveTo(0, y0);
    for (let x = 0; x <= size; x += 16) {
      const y = y0 + Math.sin((x / size) * Math.PI * 2 + i) * drift;
      g.lineTo(x, y);
    }
    g.stroke();
    g.translate(size, 0);
  }

  // Grit: thousands of specks, most of them tiny, a few of them pebbles.
  for (let i = 0; i < 2600; i += 1) {
    const x = r() * size;
    const y = r() * size;
    const s = r() < 0.06 ? 2 + r() * 3 : 0.6 + r() * 1.2;
    const light = r() < 0.45;
    g.fillStyle = light
      ? `rgba(255,244,222,${0.1 + r() * 0.22})`
      : `rgba(20,10,4,${0.1 + r() * 0.25})`;
    g.beginPath();
    g.ellipse(x, y, s, s * (0.6 + r() * 0.5), r() * Math.PI, 0, Math.PI * 2);
    g.fill();
  }

  const t = finish(c, repeatX, repeatY);
  return t;
}

/** A labelled sign painted on a canvas, used as a sprite above each district. */
export function labelTexture(text: string, sub: string, accent: string): THREE.CanvasTexture {
  const w = 768;
  const h = 240;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (g === null) throw new Error('2D canvas unavailable');

  g.clearRect(0, 0, w, h);
  const r = 30;
  g.beginPath();
  g.moveTo(r, 10);
  g.arcTo(w - 10, 10, w - 10, h - 10, r);
  g.arcTo(w - 10, h - 10, 10, h - 10, r);
  g.arcTo(10, h - 10, 10, 10, r);
  g.arcTo(10, 10, w - 10, 10, r);
  g.closePath();
  // A light plate: the console is light now, and a dark plate on a daylight scene reads as a
  // sticker rather than as signage.
  g.fillStyle = 'rgba(255,255,255,0.94)';
  g.fill();
  g.strokeStyle = accent;
  g.lineWidth = 5;
  g.stroke();

  g.fillStyle = accent;
  g.fillRect(34, 46, 9, h - 92);

  g.fillStyle = '#1b1f26';
  g.font = '700 78px "HarmonyOS Sans SC","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif';
  g.textBaseline = 'middle';
  g.fillText(text, 62, 92, w - 100);

  g.fillStyle = 'rgba(74,82,94,0.95)';
  g.font = '600 38px "JetBrains Mono",Consolas,monospace';
  g.fillText(sub, 62, 172, w - 100);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}
