/**
 * The lake: shore, mirror, reeds, lilies, ducks and fish.
 *
 * Split out of `landscape.ts` to keep each source file within the project's 800-line ceiling
 * (enforced by `tests/architecture-rails.test.ts`). The lake is the natural seam: it owns its own
 * geometry, its own mirror pass and its own wildlife, and it talks to the rest of the landscape
 * only through the group it is handed.
 */
import * as THREE from 'three';

import { buildWaterSurface } from './water';
import { shoreGeometry, shoreRadius } from './landscapeGeometry';

interface Duck {
  group: THREE.Group;
  home: THREE.Vector2;
  radius: number;
  speed: number;
  phase: number;
}

interface Fish {
  mesh: THREE.Mesh;
  centre: THREE.Vector2;
  radius: number;
  depth: number;
  speed: number;
  phase: number;
}

/** What the lake exposes to the landscape that owns it. */
export interface Lake {
  /** Where it ended up, so paths and trees can keep clear of it. */
  centre: THREE.Vector2;
  /** Its radius before the shoreline wobble is applied. */
  base: number;
  /** Height of the water surface. */
  y: number;
  /** The beach material, so snow can whiten it. */
  beachMat: THREE.MeshStandardMaterial;
  /** `Water`'s shader uniforms. */
  uniforms: Record<string, THREE.IUniform>;
  /** Advance the ripples and move the wildlife. */
  update: (time: number) => void;
}

export function buildLake(
  group: THREE.Group,
  board: number,
  plots: { x: number; z: number }[],
  plot: number,
  findLakeSite: (b: number, p: { x: number; z: number }[], s: number, r: number) => THREE.Vector2,
  r: () => number,
): Lake {
  const lakeBase = board * 0.075;
  const LAKE_Y = 1.4;
  // Placed from the real district positions, not a fixed corner: the layout can be rearranged by
  // the user at any time, and a lake under a building is worse than no lake.
  const lakeC = findLakeSite(board, plots, plot, lakeBase);

  // a shingle beach around the water, drawn slightly wider than the water itself
  const beachMat = new THREE.MeshStandardMaterial({ color: 0xd2c9b2, roughness: 0.9 });
  const beach = new THREE.Mesh(shoreGeometry(lakeBase, 0.9, 1.14), beachMat);
  beach.position.set(lakeC.x, 0, lakeC.y);
  beach.receiveShadow = true;
  group.add(beach);

  // the lake bed, visible through the water
  const bed = new THREE.Mesh(
    shoreGeometry(lakeBase, 0.6, 0.98),
    new THREE.MeshStandardMaterial({ color: 0x1f4a4f, roughness: 0.95 }),
  );
  bed.position.set(lakeC.x, 0, lakeC.y);
  group.add(bed);

  /*
   * The water surface. No mirror pass: the surface is shaded from its own depth, the sky's own
   * gradient and a broad swell, which is what makes it read as water rather than as glass. See
   * `water.ts` for why the reflective version was dropped.
   */
  const waterSurface = buildWaterSurface({
    base: lakeBase,
    geometry: shoreGeometry(lakeBase, 0, 1),
    y: LAKE_Y,
    centre: lakeC,
  });
  group.add(waterSurface.mesh);
  const waterUniforms = waterSurface.uniforms;

  // reeds round the shore, in clumps
  const reedMat = new THREE.MeshStandardMaterial({ color: 0x6f8f3a, roughness: 0.9 });
  const reedGeo = new THREE.ConeGeometry(1.1, 14, 5);
  reedGeo.translate(0, 7, 0);
  const reeds: { x: number; z: number; s: number; a: number }[] = [];
  for (let i = 0; i < 20; i += 1) {
    const a0 = r() * Math.PI * 2;
    for (let j = 0; j < 9; j += 1) {
      const a = a0 + (r() - 0.5) * 0.32;
      const rad = shoreRadius(a, lakeBase) * (0.94 + r() * 0.12);
      reeds.push({
        x: lakeC.x + Math.cos(a) * rad,
        z: lakeC.y + Math.sin(a) * rad,
        s: 0.7 + r() * 0.7,
        a: r() * Math.PI * 2,
      });
    }
  }
  const reedMesh = new THREE.InstancedMesh(reedGeo, reedMat, reeds.length);
  {
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    reeds.forEach((rd, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rd.a);
      m.compose(new THREE.Vector3(rd.x, 0.6, rd.z), q, new THREE.Vector3(rd.s, rd.s, rd.s));
      reedMesh.setMatrixAt(i, m);
    });
  }
  group.add(reedMesh);

  // lily pads: flat discs with a notch, scattered across the water
  const padMat = new THREE.MeshStandardMaterial({ color: 0x4c8a3f, roughness: 0.7 });
  const padGeo = new THREE.CircleGeometry(5, 14, 0, Math.PI * 1.75);
  padGeo.rotateX(-Math.PI / 2);
  const pads: { x: number; z: number; s: number; a: number }[] = [];
  for (let i = 0; i < 26; i += 1) {
    const a = r() * Math.PI * 2;
    const rad = shoreRadius(a, lakeBase) * (0.2 + r() * 0.62);
    pads.push({
      x: lakeC.x + Math.cos(a) * rad,
      z: lakeC.y + Math.sin(a) * rad,
      s: 0.7 + r() * 0.8,
      a: r() * Math.PI * 2,
    });
  }
  const padMesh = new THREE.InstancedMesh(padGeo, padMat, pads.length);
  {
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    pads.forEach((p, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.a);
      m.compose(new THREE.Vector3(p.x, LAKE_Y + 0.25, p.z), q, new THREE.Vector3(p.s, 1, p.s));
      padMesh.setMatrixAt(i, m);
    });
  }
  group.add(padMesh);
  // a few pink blooms on the pads
  const bloomMat = new THREE.MeshStandardMaterial({ color: 0xf0a6c0, roughness: 0.6 });
  const bloomGeo = new THREE.ConeGeometry(2.2, 2.6, 7);
  bloomGeo.rotateX(Math.PI);
  bloomGeo.translate(0, 1.3, 0);
  const blooms = new THREE.InstancedMesh(bloomGeo, bloomMat, 9);
  {
    const m = new THREE.Matrix4();
    for (let i = 0; i < 9; i += 1) {
      const p = pads[i]!;
      m.makeTranslation(p.x, LAKE_Y + 0.4, p.z);
      blooms.setMatrixAt(i, m);
    }
  }
  group.add(blooms);

  // ducks: a body, a head and a beak, paddling in slow loops on the surface
  const duckBodyMat = new THREE.MeshStandardMaterial({ color: 0xf4f1e8, roughness: 0.7 });
  const duckHeadMat = new THREE.MeshStandardMaterial({ color: 0x2f6b46, roughness: 0.6 });
  const beakMat = new THREE.MeshStandardMaterial({ color: 0xe8a23a, roughness: 0.6 });
  const ducks: Duck[] = [];
  for (let i = 0; i < 7; i += 1) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.SphereGeometry(3.2, 12, 10), duckBodyMat);
    body.scale.set(1, 0.72, 1.5);
    body.position.y = 1.4;
    body.castShadow = true;
    g.add(body);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(1, 1.2, 3, 8), duckBodyMat);
    neck.position.set(0, 3.6, 3.2);
    g.add(neck);
    const head = new THREE.Mesh(new THREE.SphereGeometry(1.7, 10, 10), duckHeadMat);
    head.position.set(0, 5.4, 3.6);
    g.add(head);
    const beak = new THREE.Mesh(new THREE.ConeGeometry(0.9, 2.2, 6), beakMat);
    beak.rotation.x = Math.PI / 2;
    beak.position.set(0, 5.2, 5.6);
    g.add(beak);
    group.add(g);
    const a = r() * Math.PI * 2;
    const rad = lakeBase * (0.15 + r() * 0.45);
    ducks.push({
      group: g,
      home: new THREE.Vector2(lakeC.x + Math.cos(a) * rad, lakeC.y + Math.sin(a) * rad),
      radius: 16 + r() * 26,
      speed: (r() < 0.5 ? 1 : -1) * (0.14 + r() * 0.1),
      phase: r() * Math.PI * 2,
    });
  }

  // fish: dark shapes just under the surface, visible through the water
  const fishMat = new THREE.MeshBasicMaterial({
    color: 0xc4622e,
    transparent: true,
    opacity: 0.75,
  });
  const fishGeo = new THREE.ConeGeometry(1.5, 7, 6);
  fishGeo.rotateX(Math.PI / 2);
  const fish: Fish[] = [];
  for (let i = 0; i < 12; i += 1) {
    const mesh = new THREE.Mesh(
      fishGeo,
      i % 3 === 0
        ? new THREE.MeshBasicMaterial({ color: 0xe8c24a, transparent: true, opacity: 0.75 })
        : fishMat,
    );
    mesh.scale.set(1, 0.4, 1);
    group.add(mesh);
    const a = r() * Math.PI * 2;
    fish.push({
      mesh,
      centre: new THREE.Vector2(
        lakeC.x + Math.cos(a) * lakeBase * 0.25,
        lakeC.y + Math.sin(a) * lakeBase * 0.25,
      ),
      radius: lakeBase * (0.15 + r() * 0.5),
      depth: LAKE_Y - 0.8 - r() * 0.6,
      speed: (r() < 0.5 ? 1 : -1) * (0.3 + r() * 0.3),
      phase: r() * Math.PI * 2,
    });
  }

  const update = (time: number): void => {
    // The swell advances from this uniform; slow enough that the highlights slide rather than
    // shimmer.
    (waterUniforms.time as { value: number }).value = time * 0.5;

    for (const d of ducks) {
      const a = time * d.speed + d.phase;
      const x = d.home.x + Math.cos(a) * d.radius;
      const z = d.home.y + Math.sin(a) * d.radius;
      d.group.position.set(x, LAKE_Y + Math.sin(time * 2 + d.phase) * 0.25, z);
      // face along the direction of travel
      d.group.rotation.y =
        Math.atan2(-Math.sin(a) * d.speed, Math.cos(a) * d.speed) - Math.PI / 2 + Math.PI;
      d.group.rotation.z = Math.sin(time * 1.3 + d.phase) * 0.06;
    }

    for (const f of fish) {
      const a = time * f.speed + f.phase;
      const x = f.centre.x + Math.cos(a) * f.radius;
      const z = f.centre.y + Math.sin(a) * f.radius;
      f.mesh.position.set(x, f.depth, z);
      f.mesh.rotation.y =
        Math.atan2(-Math.sin(a) * f.speed, Math.cos(a) * f.speed) - Math.PI / 2 + Math.PI;
    }
  };

  return {
    centre: lakeC,
    base: lakeBase,
    y: LAKE_Y,
    beachMat,
    uniforms: waterUniforms,
    update,
  };
}
