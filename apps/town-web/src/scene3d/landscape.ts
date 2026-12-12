/**
 * Ground dressing: what makes the board a place rather than a set of plots on a slab.
 *
 * The board is mostly green. Roads are not a grid — they are a few long curves that swing past the
 * zones and bend around the park, with branch lanes reaching the plots. The lake is an irregular
 * shoreline with reeds, lily pads, ducks and fish, and its water is drawn by a shader that actually
 * ripples, because a flat reflective disc reads as a mirror and nothing else.
 *
 * Geometry helpers live in `landscapeGeometry.ts` so this file stays within the project's 800-line
 * source-file ceiling (enforced by `tests/architecture-rails.test.ts`).
 */
import * as THREE from 'three';

import { asphaltTextures, rng, soilTexture, turfTextures } from './textures';
import { buildLake } from './lake';
import {
  distToRoad,
  findLakeSite,
  insideShore,
  mergeGeometries,
  ribbonGeometry,
  sampleCurve,
  treeGeometry,
  type Road,
} from './landscapeGeometry';

export interface Landscape {
  group: THREE.Group;
  /** Birds, ducks, fish and water ripples; `update` moves them. */
  update: (time: number) => void;
  /** 0..1: how much sky the water mirrors. Night turns it down, or the lake glows like a lamp. */
  setReflect: (amount: number) => void;
  /** 0..1: how bright the water body is. The shader is unlit, so the board has to dim it at night. */
  setLight: (amount: number) => void;
  /** Sun direction, so the lake's specular highlight and the board's shadows agree. */
  setSun: (direction: THREE.Vector3, color: string) => void;
  /** The sky's own colours, so the lake's reflection follows the hour and the weather. */
  setSky: (top: number, horizon: number) => void;
  /**
   * The season's foliage and turf colours.
   *
   * The materials are shared across thousands of instanced trees, so a season change is four
   * colour writes rather than a rebuild — which is what lets the scene ease from summer to autumn
   * over a few seconds instead of popping.
   */
  setFoliage: (leafA: number, leafB: number, leafC: number, conifer: number) => void;
  /** Tint multiplied into the lawn, and how strongly. Autumn yellows the grass; winter frosts it. */
  setTurfTint: (color: number, amount: number) => void;
  /**
   * 0..1: rain soaked into the ground.
   *
   * Wet tarmac is darker and glossier, and a low sun on a wet road throws a long highlight back
   * at the camera — which is most of what makes a rainy scene read as wet rather than as grey.
   */
  setWetness: (amount: number) => void;
  /** 0..1: snow lying on the ground, the roofs and the trees. */
  setSnow: (amount: number) => void;
  /** 0..1: the lake has frozen. Ice stops the ripples and turns the surface pale and matte. */
  setFrozen: (amount: number) => void;
  /** 0..1: how hard the wind blows. Sways the trees and pushes the birds. */
  setWind: (amount: number) => void;
  /** Where the lake ended up, so the board can frame it. */
  lakeCentre: THREE.Vector2;
}

interface Bird {
  group: THREE.Group;
  wingL: THREE.Mesh;
  wingR: THREE.Mesh;
  radius: number;
  height: number;
  speed: number;
  phase: number;
  centre: THREE.Vector3;
}

export function buildLandscape(
  board: number,
  plot: number,
  grid: number,
  plots: { x: number; z: number }[] = [],
  /** 0..1: how much of the usual tree count to scatter. Lower tiers thin the forest out. */
  treeDensity = 1,
): Landscape {
  const group = new THREE.Group();
  const r = rng(2026);
  const half = board / 2;

  /* ---- the whole board is a lawn; paving only where there is a road or a plot ---- */
  /*
   * Beyond the board edge the world has to keep going, or the town is a slab floating in fog.
   * This is a much larger disc at a lower height, textured with the same lawn but tiled coarser
   * and fogged, so the board sits in a landscape and the horizon has something behind it.
   */
  const APRON = board * 7;
  const turfMaps = turfTextures();
  const turfRepeat = (board + 300) / 480;
  for (const t of [turfMaps.map, turfMaps.normalMap, turfMaps.roughnessMap]) {
    t.repeat.set(turfRepeat, turfRepeat);
  }
  // The apron shares the source canvases but needs its own repeat, so it gets a clone. `clone`
  // on a CanvasTexture shares the image; only the transform is its own.
  const apronMap = turfMaps.broad.clone();
  apronMap.repeat.set(APRON / 2600, APRON / 2600);
  apronMap.needsUpdate = true;
  const apronMaterial = new THREE.MeshStandardMaterial({
    map: apronMap,
    roughness: 1,
    metalness: 0,
  });
  const apron = new THREE.Mesh(new THREE.PlaneGeometry(APRON, APRON, 1, 1), apronMaterial);
  apron.rotation.x = -Math.PI / 2;
  // Below the whole slab, so the surrounding land reads as a lower plain the town sits on rather
  // than cutting through the ground the board is made of.
  apron.position.y = -520;
  apron.receiveShadow = false;
  group.add(apron);

  /*
   * The board has a body, not just a surface.
   *
   * A lawn drawn as one plane has no thickness, so from any low angle the town looks like it is
   * printed on a sheet of paper. The slab below gives the ground a real edge: a thin turf lip, a
   * band of dark topsoil, then a deeper layer of clay and rock. The layers are separate boxes
   * rather than one textured side, so each one keeps its own colour under the low sun and the
   * strata read as strata.
   *
   * The slab sits just inside the lawn's edge, so the grass overhangs it slightly like a turf
   * cut, and the whole thing stops short of the apron so the surrounding land still reads as
   * surrounding land.
   */
  const slab = board + 300;
  const strata: { depth: number; height: number; color: number; tint: string }[] = [
    // turf lip, then topsoil, then clay, then rock
    { depth: 0, height: 26, color: 0x4f7a3c, tint: '#55833f' },
    { depth: 26, height: 70, color: 0x5a3d28, tint: '#6b452b' },
    { depth: 96, height: 150, color: 0x8a5a3a, tint: '#a8693d' },
    { depth: 246, height: 260, color: 0x6b6258, tint: '#857a6c' },
  ];
  strata.forEach((layer, i) => {
    const side = slab - layer.depth * 0.18;
    // Each layer gets its own soil texture, stretched so one tile is a few hundred units of wall:
    // at that scale the bedding and the grit are visible from the default camera instead of
    // averaging out into the flat colour the layers had when they were untextured boxes.
    const soil = soilTexture(9100 + i * 37, layer.tint, Math.max(1, Math.round(side / 520)), Math.max(1, Math.round(layer.height / 150)));
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(side, layer.height, side),
      new THREE.MeshStandardMaterial({ color: 0xffffff, map: soil, roughness: 0.95, metalness: 0 }),
    );
    box.position.y = 0.2 - layer.depth - layer.height / 2;
    box.receiveShadow = true;
    group.add(box);
  });
  // A dark underside so the slab never shows a hollow from below when the camera is low.
  const under = new THREE.Mesh(
    new THREE.PlaneGeometry(slab, slab),
    new THREE.MeshBasicMaterial({ color: 0x2a2420 }),
  );
  under.rotation.x = Math.PI / 2;
  under.position.y = 0.2 - 506 - 1;
  group.add(under);

  /*
   * The lawn is textured, not tinted. A single flat green fills a third of the frame, and at that
   * size the eye reads it as a billiard table however good the lighting is. The colour map gives
   * it clumps and worn patches, and the normal map derived from the same blade field lets the low
   * sun rake across it: one side of each tuft lit, the other shaded, which is what produces the
   * grain that says "grass".
   */
  const turfMaterial = new THREE.MeshStandardMaterial({
    map: turfMaps.map,
    normalMap: turfMaps.normalMap,
    normalScale: new THREE.Vector2(0.6, 0.6),
    roughnessMap: turfMaps.roughnessMap,
    roughness: 0.94,
    metalness: 0,
  });
  const turf = new THREE.Mesh(new THREE.PlaneGeometry(board + 300, board + 300, 1, 1), turfMaterial);
  turf.rotation.x = -Math.PI / 2;
  turf.position.y = 0.2;
  turf.receiveShadow = true;
  group.add(turf);

  // Mowing stripes: one wide lawn plane with alternating light and dark bands baked into a
  // vertex-colour attribute. Drawing them as separate planes on top left a hard step at every
  // band edge that read as a seam across the grass; a vertex colour blends instead.
  const BAND_COUNT = 12;
  // Non-indexed, so each band's triangles own their vertices and the stripe edge is a hard step
  // rather than a gradient: a shared-vertex mesh would interpolate the tone across the whole band.
  const bandGeo = new THREE.PlaneGeometry(board + 300, board + 300, 1, BAND_COUNT).toNonIndexed();
  {
    const pos = bandGeo.getAttribute('position');
    const col = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i += 1) {
      // PlaneGeometry rows run along local Y, which becomes world Z once the plane is laid flat.
      const band = Math.floor(((pos.getY(i) + (board + 300) / 2) / (board + 300)) * BAND_COUNT);
      const tone = band % 2 === 0 ? 1 : 0.88;
      col[i * 3] = tone;
      col[i * 3 + 1] = tone;
      col[i * 3 + 2] = tone;
    }
    bandGeo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  }
  const bandMaterial = new THREE.MeshStandardMaterial({
    map: turfMaps.map,
    normalMap: turfMaps.normalMap,
    normalScale: new THREE.Vector2(0.6, 0.6),
    vertexColors: true,
    roughness: 0.94,
    metalness: 0,
  });
  const band = new THREE.Mesh(bandGeo, bandMaterial);
  band.rotation.x = -Math.PI / 2;
  band.position.y = 0.3;
  band.receiveShadow = true;
  group.add(band);

  /* ---- roads: a few long curves, no grid ---- */
  const roads: Road[] = [];
  const addRoad = (ctrl: [number, number][], width: number): void => {
    roads.push({ points: sampleCurve(ctrl, 90), width });
  };
  // a ring road that swings round the whole board
  addRoad(
    [
      [-half + 90, -half + 120],
      [-half * 0.35, -half + 60],
      [half * 0.4, -half + 150],
      [half - 70, -half * 0.3],
      [half - 120, half * 0.35],
      [half * 0.3, half - 90],
      [-half * 0.45, half - 140],
      [-half + 110, half * 0.3],
      [-half + 60, -half * 0.4],
      [-half + 90, -half + 120],
    ],
    34,
  );
  // an avenue that cuts across on a diagonal and bends round the park
  addRoad(
    [
      [-half + 60, -half * 0.72],
      [-half * 0.55, -half * 0.5],
      [-half * 0.2, -half * 0.34],
      [half * 0.12, -half * 0.3],
      [half * 0.52, -half * 0.1],
      [half * 0.62, half * 0.36],
      [half * 0.4, half * 0.7],
    ],
    30,
  );
  // a second avenue, the other way
  addRoad(
    [
      [half - 70, -half * 0.66],
      [half * 0.5, -half * 0.42],
      [half * 0.16, -half * 0.06],
      [-half * 0.3, half * 0.14],
      [-half * 0.6, half * 0.46],
      [-half * 0.5, half * 0.8],
    ],
    26,
  );
  // a short spur up to the middle of the board
  addRoad(
    [
      [-half * 0.02, half - 80],
      [-half * 0.06, half * 0.5],
      [half * 0.05, half * 0.24],
    ],
    22,
  );

  /*
   * Asphalt, textured. The UVs on a ribbon are in world units, so one texture tile covers 60 units
   * of road — the aggregate keeps its size all the way round a bend.
   */
  const asphalt = asphaltTextures();
  for (const t of [asphalt.map, asphalt.normalMap]) t.repeat.set(1 / 60, 1 / 60);
  const roadMat = new THREE.MeshStandardMaterial({
    map: asphalt.map,
    normalMap: asphalt.normalMap,
    normalScale: new THREE.Vector2(0.7, 0.7),
    roughness: 0.86,
    metalness: 0.04,
  });
  const kerbMat = new THREE.MeshStandardMaterial({ color: 0xc9c3b6, roughness: 0.85 });
  const markMat = new THREE.MeshBasicMaterial({
    color: 0xf2f4f7,
    transparent: true,
    opacity: 0.55,
  });
  for (const road of roads) {
    const kerb = new THREE.Mesh(ribbonGeometry(road.points, road.width + 6, 0.5), kerbMat);
    kerb.receiveShadow = true;
    group.add(kerb);
    const surface = new THREE.Mesh(ribbonGeometry(road.points, road.width, 0.7), roadMat);
    surface.receiveShadow = true;
    group.add(surface);
    const line = new THREE.Mesh(ribbonGeometry(road.points, 1.4, 0.9), markMat);
    group.add(line);
  }

  /* ---- the lake: an irregular shore, rippling water, reeds, lilies, ducks and fish ---- */
  // Built in `lake.ts`; everything below only reads what it exposes.
  const lake = buildLake(group, board, plots, plot, findLakeSite, r);
  const lakeC = lake.centre;
  const lakeBase = lake.base;
  const beachMat = lake.beachMat;
  const waterUniforms = lake.uniforms;

  /* ---- gravel paths that wander through the green ---- */
  // All three lead to the lake, wherever it is, so the water is always reachable on foot.
  const pathMat = new THREE.MeshStandardMaterial({ color: 0xcfc3a4, roughness: 0.93 });
  const paths: [number, number][][] = [
    [
      [half * 0.1, half * 0.78],
      [half * -0.12, half * 0.66],
      [lakeC.x + lakeBase * 1.5, lakeC.y + lakeBase * 0.4],
    ],
    [
      [-half * 0.84, -half * 0.1],
      [-half * 0.72, half * 0.2],
      [lakeC.x - lakeBase * 0.5, lakeC.y - lakeBase * 1.4],
    ],
    [
      [-half * 0.1, half * 0.1],
      [-half * 0.28, half * 0.3],
      [lakeC.x + lakeBase * 1.2, lakeC.y - lakeBase * 0.9],
    ],
  ];
  const pathLines: THREE.Vector2[][] = [];
  for (const ctrl of paths) {
    const pts = sampleCurve(ctrl, 40);
    pathLines.push(pts);
    const p = new THREE.Mesh(ribbonGeometry(pts, 14, 0.6), pathMat);
    p.receiveShadow = true;
    group.add(p);
  }

  /* ---- trees: everywhere there is green, and not on a road ---- */
  const conifer = treeGeometry('conifer');
  const round = treeGeometry('round');
  const leafA = new THREE.MeshStandardMaterial({ color: 0x3f7d3a, roughness: 0.9 });
  const leafB = new THREE.MeshStandardMaterial({ color: 0x6a9c45, roughness: 0.9 });
  const leafC = new THREE.MeshStandardMaterial({ color: 0x8fae52, roughness: 0.9 });
  // Conifers keep their own colour through the seasons rather than following the broadleaf
  // palette: an evergreen is the one tree that makes a winter scene read as winter.
  const coniferLeaf = new THREE.MeshStandardMaterial({ color: 0x3f7d3a, roughness: 0.9 });
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b4a32, roughness: 0.9 });
  // Scratch colours for the setters, so no setter allocates.
  const tintColor = new THREE.Color(0xffffff);
  const snowTint = new THREE.Color(0xffffff);
  const tmpColor = new THREE.Color();
  // The season's foliage colours, remembered so snow can blend from them every frame without
  // compounding towards white.
  const leafBase = {
    a: new THREE.Color(0x3f7d3a),
    b: new THREE.Color(0x6a9c45),
    c: new THREE.Color(0x8fae52),
    conifer: new THREE.Color(0x3f7d3a),
  };

  const spots: { x: number; z: number; kind: 0 | 1 | 2; scale: number }[] = [];
  const cell = board / grid;
  const nearPlot = (x: number, z: number): boolean => {
    // Keep trees off the plots. A district's own plot is drawn by the board, not here. The real
    // positions are used when they are known, because the user can drag a district anywhere; the
    // grid is only the fallback for a board with no districts yet.
    if (plots.length > 0) {
      for (const p of plots) {
        if (Math.abs(x - p.x) < plot * 0.72 && Math.abs(z - p.z) < plot * 0.72) return true;
      }
      return false;
    }
    const cx = Math.round(x / cell) * cell;
    const cz = Math.round(z / cell) * cell;
    return Math.abs(x - cx) < plot * 0.62 && Math.abs(z - cz) < plot * 0.62;
  };
  // a dense scatter over the whole board; the count scales with the area so the density holds
  const count = Math.round(2600 * (board / 3600) ** 2 * treeDensity);
  for (let i = 0; i < count; i += 1) {
    const x = (r() - 0.5) * (board + 220);
    const z = (r() - 0.5) * (board + 220);
    if (nearPlot(x, z)) continue;
    if (distToRoad(roads, x, z) < 14) continue;
    if (insideShore(x, z, lakeC.x, lakeC.y, lakeBase, 22)) continue;
    let onPath = false;
    for (const line of pathLines) {
      for (let j = 0; j < line.length - 1; j += 1) {
        const a = line[j]!;
        const b = line[j + 1]!;
        if (Math.hypot(x - (a.x + b.x) / 2, z - (a.y + b.y) / 2) < 14) {
          onPath = true;
          break;
        }
      }
      if (onPath) break;
    }
    if (onPath) continue;
    const kind = r() < 0.38 ? 0 : r() < 0.5 ? 1 : 2;
    spots.push({ x, z, kind, scale: 0.65 + r() * 0.9 });
  }

  const trunkGeo = new THREE.CylinderGeometry(0.9, 1.3, 9, 6);
  trunkGeo.translate(0, 4.5, 0);
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, spots.length);
  {
    const m = new THREE.Matrix4();
    spots.forEach((s, i) => {
      m.makeScale(s.scale, s.scale, s.scale);
      m.setPosition(s.x, 0.4, s.z);
      trunks.setMatrixAt(i, m);
    });
  }
  trunks.castShadow = true;
  group.add(trunks);

  /*
   * The crowns are kept so the wind can sway them.
   *
   * A still tree is one of the things that makes a scene read as a model. Swaying a few thousand
   * instances on the CPU every frame is affordable at this count, but only if the matrices are
   * written in place rather than composed from scratch — hence the preallocated matrix and
   * quaternion below.
   */
  const crowns: { mesh: THREE.InstancedMesh; spots: typeof spots }[] = [];
  // Scratch objects for the per-frame sway, allocated once. Allocating a Matrix4 and a Quaternion
  // per tree per frame would be several thousand short-lived objects a frame.
  const swayMat = new THREE.Matrix4();
  const swayQuat = new THREE.Quaternion();
  const swayEuler = new THREE.Euler();
  const swayPos = new THREE.Vector3();
  const swayScale = new THREE.Vector3();
  // A small pool of headings, shared round-robin: a tree's own random facing is not worth a
  // per-instance quaternion, and repeating across a few thousand trees is invisible.
  const headingQuats: THREE.Quaternion[] = [];
  for (let i = 0; i < 16; i += 1) {
    headingQuats.push(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (i / 16) * Math.PI * 2));
  }
  let windAmount = 0;

  for (const [kind, geo, mat] of [
    [0, conifer, coniferLeaf],
    [1, round, leafB],
    [2, round, leafC],
  ] as const) {
    const list = spots.filter((s) => s.kind === kind);
    if (list.length === 0) continue;
    const mesh = new THREE.InstancedMesh(geo, mat, list.length);
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    list.forEach((s, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), r() * Math.PI * 2);
      m.compose(new THREE.Vector3(s.x, 0.4, s.z), q, new THREE.Vector3(s.scale, s.scale, s.scale));
      mesh.setMatrixAt(i, m);
    });
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    crowns.push({ mesh, spots: list });
  }

  /* ---- street lamps along the roads ---- */
  const lampPositions: { x: number; z: number; a: number }[] = [];
  for (const road of roads) {
    const step = Math.max(4, Math.floor(road.points.length / 22));
    for (let i = 2; i < road.points.length - 2; i += step) {
      const p = road.points[i]!;
      const a = road.points[i + 1]!;
      const dir = new THREE.Vector2().subVectors(a, p).normalize();
      lampPositions.push({
        x: p.x - dir.y * (road.width / 2 + 7),
        z: p.y + dir.x * (road.width / 2 + 7),
        a: Math.atan2(-dir.y, dir.x),
      });
    }
  }
  const poleGeo = mergeGeometries([
    (() => {
      const g = new THREE.CylinderGeometry(0.8, 1, 24, 6);
      g.translate(0, 12, 0);
      return g;
    })(),
    (() => {
      const g = new THREE.BoxGeometry(7, 0.7, 0.7);
      g.translate(2.8, 24, 0);
      return g;
    })(),
  ]);
  const poles = new THREE.InstancedMesh(
    poleGeo,
    new THREE.MeshStandardMaterial({ color: 0x4a525e, roughness: 0.5, metalness: 0.7 }),
    lampPositions.length,
  );
  const bulbGeo = new THREE.SphereGeometry(2.2, 8, 8);
  bulbGeo.translate(6, 23.4, 0);
  const bulbs = new THREE.InstancedMesh(
    bulbGeo,
    new THREE.MeshBasicMaterial({ color: 0xffe2a8 }),
    lampPositions.length,
  );
  {
    const m = new THREE.Matrix4();
    lampPositions.forEach((p, i) => {
      m.makeRotationY(p.a);
      m.setPosition(p.x, 0, p.z);
      poles.setMatrixAt(i, m);
      bulbs.setMatrixAt(i, m);
    });
  }
  poles.castShadow = true;
  group.add(poles);
  group.add(bulbs);

  /* ---- benches beside the paths, and a pavilion by the water ---- */
  const benchGeo = new THREE.BoxGeometry(9, 1.2, 3);
  const benchMat = new THREE.MeshStandardMaterial({ color: 0x8a6a4a, roughness: 0.8 });
  const benchSpots: { x: number; z: number; a: number }[] = [];
  for (const line of pathLines) {
    for (let i = 4; i < line.length - 4; i += 9) {
      const p = line[i]!;
      const q = line[i + 1]!;
      const dir = new THREE.Vector2().subVectors(q, p).normalize();
      benchSpots.push({ x: p.x - dir.y * 11, z: p.y + dir.x * 11, a: Math.atan2(dir.x, dir.y) });
    }
  }
  const benches = new THREE.InstancedMesh(benchGeo, benchMat, benchSpots.length);
  {
    const m = new THREE.Matrix4();
    benchSpots.forEach((b, i) => {
      m.makeRotationY(b.a);
      m.setPosition(b.x, 2.4, b.z);
      benches.setMatrixAt(i, m);
    });
  }
  benches.castShadow = true;
  group.add(benches);

  // a pavilion on the lake shore
  const stand = new THREE.Group();
  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(13, 14, 2.4, 24),
    new THREE.MeshStandardMaterial({ color: 0xd8d2c6, roughness: 0.7 }),
  );
  base.position.y = 2.6;
  stand.add(base);
  for (let i = 0; i < 8; i += 1) {
    const a = (i / 8) * Math.PI * 2;
    const post = new THREE.Mesh(
      new THREE.CylinderGeometry(0.7, 0.7, 13, 8),
      new THREE.MeshStandardMaterial({ color: 0xf2efe8, roughness: 0.6 }),
    );
    post.position.set(Math.cos(a) * 11, 10, Math.sin(a) * 11);
    post.castShadow = true;
    stand.add(post);
  }
  const roofCone = new THREE.Mesh(
    new THREE.ConeGeometry(15, 8, 24),
    new THREE.MeshStandardMaterial({ color: 0x7c4a3a, roughness: 0.8 }),
  );
  roofCone.position.y = 20.5;
  roofCone.castShadow = true;
  stand.add(roofCone);
  stand.position.set(lakeC.x - lakeBase * 1.35, 0, lakeC.y + lakeBase * 0.5);
  group.add(stand);

  /* ---- birds ---- */
  const birds: Bird[] = [];
  const birdMat = new THREE.MeshBasicMaterial({ color: 0x1c2129, side: THREE.DoubleSide });
  const wingGeo = new THREE.BufferGeometry();
  wingGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 0, 0, 9, 0, 0, 4.5, 0, 5], 3),
  );
  for (let i = 0; i < 16; i += 1) {
    const g = new THREE.Group();
    const wl = new THREE.Mesh(wingGeo, birdMat);
    const wr = new THREE.Mesh(wingGeo, birdMat);
    wr.scale.x = -1;
    g.add(wl, wr);
    const body = new THREE.Mesh(new THREE.ConeGeometry(1.2, 6, 5), birdMat);
    body.rotation.x = Math.PI / 2;
    g.add(body);
    group.add(g);
    birds.push({
      group: g,
      wingL: wl,
      wingR: wr,
      radius: board * (0.16 + r() * 0.4),
      height: 220 + r() * 340,
      speed: (r() < 0.5 ? 1 : -1) * (0.09 + r() * 0.13),
      phase: r() * Math.PI * 2,
      centre: new THREE.Vector3((r() - 0.5) * board * 0.5, 0, (r() - 0.5) * board * 0.5),
    });
  }

  const update = (time: number): void => {
    lake.update(time);

    for (const b of birds) {
      // The wind speeds the birds up: a bird flying in a gale covers ground faster, and it is the
      // one moving thing in the sky that makes the wind legible.
      const a = time * b.speed * birdWindScale + b.phase;
      b.group.position.set(
        b.centre.x + Math.cos(a) * b.radius,
        b.height + Math.sin(a * 3) * 14,
        b.centre.z + Math.sin(a) * b.radius,
      );
      b.group.rotation.y = -a + (b.speed < 0 ? Math.PI : 0);
      const flap = Math.sin(time * 9 + b.phase) * 0.7;
      b.wingL.rotation.z = flap;
      b.wingR.rotation.z = -flap;
    }

    /*
     * Tree sway. Each crown leans about its base, with a phase from its own position so a gust
     * visibly travels across the lawn instead of every tree nodding in unison.
     *
     * The rotation is about the base of the trunk, which is where the instance origin is, so a
     * small angle moves the crown a lot and the trunk hardly at all — which is what a real tree
     * does in a wind.
     */
    if (windAmount > 0.01) {
      const gust = time * (0.6 + windAmount * 1.6);
      for (const crown of crowns) {
        const { mesh, spots: list } = crown;
        for (let i = 0; i < list.length; i += 1) {
          const s = list[i]!;
          const phase = s.x * 0.004 + s.z * 0.003;
          // A steady lean downwind plus an oscillation on top of it.
          const lean = windAmount * 0.16 + Math.sin(gust + phase) * windAmount * 0.11;
          const cross = Math.cos(gust * 0.7 + phase * 1.3) * windAmount * 0.06;
          swayEuler.set(lean, 0, cross);
          swayQuat.setFromEuler(swayEuler);
          // Keep each tree's own heading, applied before the lean.
          swayQuat.multiply(headingQuats[i % headingQuats.length]!);
          swayMat.compose(
            swayPos.set(s.x, 0.4, s.z),
            swayQuat,
            swayScale.set(s.scale, s.scale, s.scale),
          );
          mesh.setMatrixAt(i, swayMat);
        }
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
  };
  /*
   * State the update loop reads is declared before the loop is first called.
   *
   * `update(0)` runs below so the scene starts in the right place rather than at the origin, and
   * anything the loop reads must already be initialised by then. A `let` declared after the call
   * is still in its temporal dead zone when the loop runs, which throws "cannot access before
   * initialization" from inside the loop — a message that points nowhere near the cause.
   */
  let lightAmount = 1;
  let birdWindScale = 1;

  update(0);

  /*
   * The lake's brightness and its sun colour.
   *
   * The shader multiplies its whole output by `light`, so that is what has to carry the time of
   * day. It used to be left at its initial value of 1 and only `sunColor` was driven, which meant
   * the lake stayed at full brightness while the rest of the scene went dark: on a winter night the
   * frozen lake rendered as a glowing white slab — measured at 189/255 against a lawn at 36.
   */
  const sunTint = new THREE.Color(0xffffff);
  const applySun = (): void => {
    (waterUniforms.light as { value: number }).value = lightAmount;
    (waterUniforms.sunColor as { value: THREE.Color }).value
      .copy(sunTint)
      .multiplyScalar(lightAmount);
  };
  applySun();

  return {
    group,
    update,
    lakeCentre: lakeC,
    setReflect: (amount: number) => {
      /*
       * How much sky reaches the surface. The shader's Fresnel curve is gentle on purpose, so
       * this only has to carry the time of day: at night the lake keeps its body colour and loses
       * the sheen.
       */
      (waterUniforms.skyAmount as { value: number }).value = amount;
    },
    setLight: (amount: number) => {
      lightAmount = amount;
      applySun();
    },
    setSky: (top: number, horizon: number) => {
      // The reflection is the sky's own gradient rather than a photograph of the scene, so the
      // lake follows the weather and the hour without anything extra.
      (waterUniforms.skyTop as { value: THREE.Color }).value.setHex(top);
      (waterUniforms.skyHorizon as { value: THREE.Color }).value.setHex(horizon);
    },
    setSun: (direction: THREE.Vector3, color: string) => {
      (waterUniforms.sunDirection as { value: THREE.Vector3 }).value.copy(direction);
      sunTint.set(color);
      applySun();
    },

    setFoliage: (a, b, c, coniferColor) => {
      // Four material colours, no rebuild: the instances are untouched, so the whole forest
      // changes season in one frame and can be eased across several. The season colours are
      // remembered so `setSnow` can whiten from them without compounding over frames.
      leafA.color.setHex(a);
      leafB.color.setHex(b);
      leafC.color.setHex(c);
      coniferLeaf.color.setHex(coniferColor);
      leafBase.a.setHex(a);
      leafBase.b.setHex(b);
      leafBase.c.setHex(c);
      leafBase.conifer.setHex(coniferColor);
    },

    setTurfTint: (color, amount) => {
      // A tint is a multiply, so white is "no change". Blending from white towards the season's
      // colour by `amount` keeps the lawn's own texture underneath.
      tintColor.setHex(0xffffff).lerp(tmpColor.setHex(color), amount);
      turfMaterial.color.copy(tintColor);
      bandMaterial.color.copy(tintColor);
      apronMaterial.color.copy(tintColor);
    },
    setWetness: (amount) => {
      // Wet tarmac is darker and much glossier. The road is the surface that shows it most: a
      // low sun on a wet road throws a long highlight, which is what makes rain read as rain.
      roadMat.color.setHex(0xffffff).multiplyScalar(1 - amount * 0.45);
      roadMat.roughness = 0.86 - amount * 0.62;
      pathMat.color.setHex(0xcfc3a4).multiplyScalar(1 - amount * 0.4);
      pathMat.roughness = 0.93 - amount * 0.5;
      turfMaterial.roughness = 0.94 - amount * 0.25;
    },

    setSnow: (amount) => {
      // Snow is a layer on top, so it is applied as a tint towards white plus a loss of texture
      // contrast. The normal map is flattened too: fresh snow has no visible grain at this scale.
      const k = amount;
      turfMaterial.normalScale.setScalar(0.6 * (1 - k * 0.85));
      bandMaterial.normalScale.setScalar(0.6 * (1 - k * 0.85));
      /*
       * The lawn itself has to go white. It is the largest surface in the frame, so a snowy scene
       * where the grass stays green reads as "winter with no snow on the ground" however many
       * flakes are falling.
       *
       * This reads the season tint rather than multiplying into it: the setters run every frame,
       * so a `multiply` would compound and bleach the lawn to pure white within a second. The
       * season tint is already in `tintColor` from `setTurfTint`, which runs first.
       */
      snowTint.copy(tintColor).lerp(tmpColor.setHex(0xe9eff6), k * 0.85);
      turfMaterial.color.copy(snowTint);
      bandMaterial.color.copy(snowTint);
      apronMaterial.color.copy(snowTint);
      // Snow is matte and bright: raising the roughness stops the low sun from putting a sheen on
      // it, and a brighter albedo is what makes the ground bounce light back up into the scene.
      turfMaterial.roughness = 0.94 - k * 0.1;
      // Trees and roofs carry snow on their upper surfaces, which a material tint cannot do on
      // its own; a blend towards white is the closest cheap approximation. Blended from the
      // season's own colour, not from the current material colour, so it does not compound.
      leafA.color.copy(leafBase.a).lerp(tmpColor.setHex(0xeef4fa), k * 0.55);
      leafB.color.copy(leafBase.b).lerp(tmpColor.setHex(0xeef4fa), k * 0.55);
      leafC.color.copy(leafBase.c).lerp(tmpColor.setHex(0xeef4fa), k * 0.55);
      coniferLeaf.color.copy(leafBase.conifer).lerp(tmpColor.setHex(0xeef4fa), k * 0.45);
      for (const m of [leafA, leafB, leafC, coniferLeaf]) m.roughness = 0.9 - k * 0.25;
      beachMat.color.setHex(0xd2c9b2).lerp(tmpColor.setHex(0xe8eef4), k * 0.7);
      roadMat.color.setHex(0xffffff).lerp(tmpColor.setHex(0xdfe6ee), k * 0.5);
      roadMat.roughness = 0.86;
    },

    setFrozen: (amount) => {
      // Ice: the swell stops and the surface turns pale and matte. The shader does the mixing
      // itself, so this is one uniform rather than three.
      (waterUniforms.frozen as { value: number }).value = amount;
      // The ripples also shrink, so the sheen does not crawl across the ice.
      (waterUniforms.size as { value: number }).value = 1 - amount * 0.7;
    },

    setWind: (amount) => {
      windAmount = amount;
      // The birds ride the wind, so a gale speeds them up and a calm slows them down.
      birdWindScale = 1 + amount * 1.4;
    },
  };
}
