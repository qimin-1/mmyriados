/**
 * Geometry helpers every kit is assembled from: window-clad blocks, cornices, roofs, entrances.
 *
 * Split out of `buildings.ts` to keep each source file within the project's 800-line ceiling
 * (enforced by `tests/architecture-rails.test.ts`).
 */
import * as THREE from 'three';

import type { KitShared } from './kitTypes';

export function box(
  w: number,
  h: number,
  d: number,
  mat: THREE.Material,
  x: number,
  y: number,
  z: number,
  parent: THREE.Object3D,
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y + h / 2, z);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}

export function cyl(
  r: number,
  h: number,
  mat: THREE.Material,
  x: number,
  y: number,
  z: number,
  parent: THREE.Object3D,
  segments = 20,
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, segments), mat);
  m.position.set(x, y + h / 2, z);
  m.castShadow = true;
  parent.add(m);
  return m;
}

/**
 * A window-clad block.
 *
 * The facade texture holds 6 panes across and 8 floors up. One pane should be about 9 world units
 * wide and one floor about 13 tall at this board's scale, so the repeat is `w / 54` across and
 * `h / 104` up. Getting this wrong is what turns a facade into a fine mesh.
 *
 * The top and bottom faces get a plain roof material. A box has one material by default, so the
 * roof used to wear the facade texture too — which at board scale is a field of dense horizontal
 * lines that reads like an old television screen.
 */
export function mass(
  w: number,
  h: number,
  d: number,
  base: THREE.MeshStandardMaterial,
  x: number,
  z: number,
  parent: THREE.Object3D,
  shared: KitShared,
  y = 0,
): THREE.Mesh {
  const mat = base.clone();
  mat.map = base.map?.clone() ?? null;
  mat.emissiveMap = base.emissiveMap?.clone() ?? null;
  mat.roughnessMap = base.roughnessMap?.clone() ?? null;
  for (const t of [mat.map, mat.emissiveMap, mat.roughnessMap]) {
    if (t === null) continue;
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(Math.max(1, Math.round(w / 54)), Math.max(1, Math.round(h / 104)));
    t.needsUpdate = true;
  }
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), [
    mat,
    mat,
    shared.roof,
    shared.dark,
    mat,
    mat,
  ]);
  m.position.set(x, y + h / 2, z);
  m.castShadow = true;
  m.receiveShadow = true;
  m.userData.windowMat = mat;
  parent.add(m);
  return m;
}

/**
 * Everything a real block has that a box does not: a base course, a cornice, a parapet and
 * corner piers. Called once per volume, so the detail is consistent across every kit.
 */
export function articulate(
  w: number,
  h: number,
  d: number,
  x: number,
  z: number,
  y: number,
  parent: THREE.Object3D,
  shared: KitShared,
  opts: { piers?: boolean; parapet?: boolean; cornice?: boolean } = {},
): void {
  const { piers = true, parapet = true, cornice = true } = opts;
  // base course: a darker, slightly wider plinth
  box(w + 2.4, 4.5, d + 2.4, shared.dark, x, y, z, parent);
  if (cornice) {
    // cornice: a projecting band at the roofline
    box(w + 3.2, 2.2, d + 3.2, shared.trim, x, y + h - 1.2, z, parent);
  }
  if (parapet) {
    // parapet: a low wall standing above the roof, with the roof deck sunk inside it
    const t = 1.6;
    const ph = 3.4;
    box(w, ph, t, shared.trim, x, y + h + 1, z + d / 2 - t / 2, parent);
    box(w, ph, t, shared.trim, x, y + h + 1, z - d / 2 + t / 2, parent);
    box(t, ph, d, shared.trim, x + w / 2 - t / 2, y + h + 1, z, parent);
    box(t, ph, d, shared.trim, x - w / 2 + t / 2, y + h + 1, z, parent);
  }
  if (piers) {
    // corner piers: vertical stone strips that give the block an edge
    const pw = 2.6;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        box(
          pw,
          h - 2,
          pw,
          shared.trim,
          x + sx * (w / 2 - pw / 2 + 0.5),
          y + 4.5,
          z + sz * (d / 2 - pw / 2 + 0.5),
          parent,
        );
      }
    }
  }
}

/** A pitched roof: a triangular prism with its ridge along X. */
export function gableRoof(
  w: number,
  d: number,
  rise: number,
  mat: THREE.Material,
  x: number,
  y: number,
  z: number,
  parent: THREE.Object3D,
): void {
  const shape = new THREE.Shape();
  shape.moveTo(-d / 2, 0);
  shape.lineTo(d / 2, 0);
  shape.lineTo(0, rise);
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, { depth: w, bevelEnabled: false });
  // Extrude runs along +Z; turn it so the ridge runs along X and centre it.
  geo.translate(0, 0, -w / 2);
  geo.rotateY(Math.PI / 2);
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
}

/** A hipped roof: a four-sided pyramid, optionally truncated into a flat top. */
export function hipRoof(
  w: number,
  d: number,
  rise: number,
  mat: THREE.Material,
  x: number,
  y: number,
  z: number,
  parent: THREE.Object3D,
  topRatio = 0,
): void {
  const geo = new THREE.CylinderGeometry(Math.SQRT1_2 * topRatio, Math.SQRT1_2, rise, 4, 1);
  geo.rotateY(Math.PI / 4);
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y + rise / 2, z);
  m.scale.set(w, 1, d);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
}

/** A barrel vault roof: a half cylinder with its axis along X. */
export function barrelRoof(
  w: number,
  d: number,
  mat: THREE.Material,
  x: number,
  y: number,
  z: number,
  parent: THREE.Object3D,
): void {
  const geo = new THREE.CylinderGeometry(d / 2, d / 2, w, 24, 1, false, 0, Math.PI);
  geo.rotateZ(Math.PI / 2);
  geo.rotateX(-Math.PI / 2);
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
}

/** An entrance: a recessed door with a canopy over it and a lit sign strip. */
export function entrance(
  x: number,
  z: number,
  y: number,
  parent: THREE.Object3D,
  shared: KitShared,
  facing: 1 | -1 = 1,
): void {
  const dz = z + facing * 1.2;
  box(11, 9, 1.6, shared.door, x, y, dz, parent);
  box(13, 1.2, 4.6, shared.trim, x, y + 9, dz + facing * 1.4, parent);
  box(11.6, 0.9, 0.9, shared.accent, x, y + 10.4, dz + facing * 2.2, parent);
  // steps
  box(13, 0.8, 3, shared.trim, x, y, dz + facing * 2, parent);
}

/** Balcony slabs on a face: a stack of thin projecting platforms with a rail, one per floor. */
export function balconies(
  x: number,
  z: number,
  y: number,
  w: number,
  floors: number,
  parent: THREE.Object3D,
  shared: KitShared,
  facing: 1 | -1 = 1,
): void {
  // one floor is 13 world units at this board's scale, matching the facade texture's row pitch
  for (let i = 1; i < floors; i += 1) {
    const fy = y + i * 13;
    box(w, 0.9, 3.2, shared.trim, x, fy, z + facing * 1.6, parent);
    box(w, 2.2, 0.4, shared.glass, x, fy + 0.9, z + facing * 3, parent);
  }
}

export function rooftop(
  parent: THREE.Object3D,
  w: number,
  d: number,
  top: number,
  shared: KitShared,
  r: () => number,
): void {
  // plant room
  box(
    w * 0.38,
    7,
    d * 0.38,
    shared.trim,
    (r() - 0.5) * w * 0.3,
    top,
    (r() - 0.5) * d * 0.3,
    parent,
  );
  box(w * 0.42, 1, d * 0.42, shared.roofB, 0, top + 7, 0, parent);
  // AC units
  for (let i = 0; i < 3; i += 1) {
    box(4, 2.6, 3, shared.metal, (r() - 0.5) * w * 0.7, top, (r() - 0.5) * d * 0.7, parent);
  }
  if (r() < 0.7) {
    cyl(1.1, 10, shared.metal, (r() - 0.5) * w * 0.5, top, (r() - 0.5) * d * 0.5, parent, 8);
  }
  if (r() < 0.5) {
    // water tank on legs
    const tx = (r() - 0.5) * w * 0.4;
    const tz = (r() - 0.5) * d * 0.4;
    cyl(4.2, 6, shared.metal, tx, top + 4, tz, parent, 14);
    for (const [ox, oz] of [
      [-2.6, -2.6],
      [2.6, -2.6],
      [-2.6, 2.6],
      [2.6, 2.6],
    ] as const) {
      box(0.8, 4, 0.8, shared.dark, tx + ox, top, tz + oz, parent);
    }
  }
}

/** A row of street trees in planters, for the kits that would otherwise be all hardscape. */
export function planters(
  w: number,
  z: number,
  count: number,
  parent: THREE.Object3D,
  shared: KitShared,
  r: () => number,
): void {
  for (let i = 0; i < count; i += 1) {
    const x = -w / 2 + ((i + 0.5) / count) * w;
    box(9, 2.2, 9, shared.trim, x, 0, z, parent);
    const crown = new THREE.Mesh(
      new THREE.IcosahedronGeometry(5 + r() * 2, 1),
      new THREE.MeshStandardMaterial({ color: r() < 0.5 ? 0x4c8a44 : 0x6fa24e, roughness: 0.9 }),
    );
    crown.position.set(x, 8.5, z);
    crown.castShadow = true;
    parent.add(crown);
  }
}
