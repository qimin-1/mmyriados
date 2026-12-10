/**
 * Geometry helpers the landscape is assembled from: trees, roads, the lake shoreline and the
 * lake-site search.
 *
 * Split out of `landscape.ts` to keep each source file within the project's 800-line ceiling
 * (enforced by `tests/architecture-rails.test.ts`).
 */
import * as THREE from 'three';

export interface Road {
  points: THREE.Vector2[];
  width: number;
}

/** A low-poly tree: a trunk and two stacked cones, or a round crown for the broadleaf kind. */
export function treeGeometry(kind: 'conifer' | 'round'): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const trunk = new THREE.CylinderGeometry(0.9, 1.3, 9, 6);
  trunk.translate(0, 4.5, 0);
  parts.push(trunk);
  if (kind === 'conifer') {
    const a = new THREE.ConeGeometry(7, 13, 8);
    a.translate(0, 14, 0);
    parts.push(a);
    const b = new THREE.ConeGeometry(5.2, 11, 8);
    b.translate(0, 22, 0);
    parts.push(b);
  } else {
    const a = new THREE.IcosahedronGeometry(8, 1);
    a.translate(0, 15, 0);
    parts.push(a);
    const b = new THREE.IcosahedronGeometry(5.5, 1);
    b.translate(3, 20, 2);
    parts.push(b);
  }
  return mergeGeometries(parts);
}

/** Minimal geometry merge: positions and normals only, non-indexed. */
export function mergeGeometries(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  for (const g of list) {
    const nonIndexed = g.index === null ? g : g.toNonIndexed();
    const p = nonIndexed.getAttribute('position');
    const n = nonIndexed.getAttribute('normal');
    for (let i = 0; i < p.count; i += 1) {
      positions.push(p.getX(i), p.getY(i), p.getZ(i));
      if (n !== undefined) normals.push(n.getX(i), n.getY(i), n.getZ(i));
    }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return out;
}

/** Sample a smooth curve through control points, so a road is a spline and not a polyline. */
export function sampleCurve(ctrl: [number, number][], steps: number): THREE.Vector2[] {
  const curve = new THREE.CatmullRomCurve3(
    ctrl.map(([x, z]) => new THREE.Vector3(x, 0, z)),
    false,
    'catmullrom',
    0.5,
  );
  const out: THREE.Vector2[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const p = curve.getPoint(i / steps);
    out.push(new THREE.Vector2(p.x, p.z));
  }
  return out;
}

/**
 * Turn a centre line into a flat ribbon of the given width. The ribbon is built by offsetting each
 * sample along its normal, so a curving road keeps its width instead of pinching at the bends.
 *
 * UVs are in world units, not 0..1: `u` runs across the road (0..width) and `v` along it. An
 * asphalt texture can then tile by distance travelled, so the aggregate keeps its size around a
 * bend instead of stretching wherever the samples bunch up.
 */
export function ribbonGeometry(
  points: THREE.Vector2[],
  width: number,
  y: number,
): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const n = points.length;
  let travelled = 0;
  for (let i = 0; i < n; i += 1) {
    const p = points[i]!;
    const a = points[Math.max(0, i - 1)]!;
    const b = points[Math.min(n - 1, i + 1)]!;
    const dir = new THREE.Vector2().subVectors(b, a).normalize();
    const nx = -dir.y;
    const nz = dir.x;
    pos.push(p.x + nx * width * 0.5, y, p.y + nz * width * 0.5);
    pos.push(p.x - nx * width * 0.5, y, p.y - nz * width * 0.5);
    if (i > 0) travelled += p.distanceTo(points[i - 1]!);
    uv.push(0, travelled, width, travelled);
    if (i < n - 1) {
      const k = i * 2;
      // Wound so the face points up (+Y); the other order is back-facing and disappears.
      idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** Signed distance to a road ribbon, used to keep trees and props off the tarmac. */
export function distToRoad(roads: Road[], x: number, z: number): number {
  let best = Infinity;
  for (const road of roads) {
    for (let i = 0; i < road.points.length - 1; i += 1) {
      const a = road.points[i]!;
      const b = road.points[i + 1]!;
      const abx = b.x - a.x;
      const aby = b.y - a.y;
      const len2 = abx * abx + aby * aby;
      const t =
        len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.y) * aby) / len2));
      const d = Math.hypot(x - (a.x + abx * t), z - (a.y + aby * t)) - road.width / 2;
      if (d < best) best = d;
    }
  }
  return best;
}

/**
 * The lake's shoreline: a closed blob, not a circle. The same function is used for the rim, the
 * water, and to keep trees and paths out of it, so everything agrees on where the shore is.
 */
export function shoreRadius(angle: number, base: number): number {
  return (
    base *
    (1 +
      0.2 * Math.sin(angle * 2 + 0.6) +
      0.11 * Math.sin(angle * 3 + 1.9) +
      0.07 * Math.sin(angle * 5 + 4.1) +
      0.04 * Math.sin(angle * 9 + 0.3))
  );
}

/**
 * The shoreline as a 2D outline in the XY plane, facing +Z.
 *
 * `shoreGeometry` bakes the flat-lying result into its vertices. The lake needs the unrotated
 * shape instead: three's `Water` derives its mirror plane from the mesh's local +Z axis, so the
 * geometry has to stay in XY and the *mesh* has to be rotated.
 */
export function lakeShape(base: number, segments = 72): THREE.Shape {
  const shape = new THREE.Shape();
  for (let i = 0; i <= segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    const rad = shoreRadius(a, base);
    const x = Math.cos(a) * rad;
    const y = Math.sin(a) * rad;
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  return shape;
}

export function shoreGeometry(
  base: number,
  y: number,
  scale = 1,
  segments = 72,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  for (let i = 0; i <= segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    const rad = shoreRadius(a, base) * scale;
    const x = Math.cos(a) * rad;
    const z = Math.sin(a) * rad;
    // The shape is drawn in XY and laid flat by rotating -90° about X, which maps y to -z. Draw
    // it with -z so the shoreline lands where insideShore() says it does.
    if (i === 0) shape.moveTo(x, -z);
    else shape.lineTo(x, -z);
  }
  const geo = new THREE.ShapeGeometry(shape);
  // ShapeGeometry lies in the XY plane facing +Z. Rotating by -90° about X lays it flat and keeps
  // the face pointing up; +90° would turn it face-down and it would be culled.
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, y, 0);
  return geo;
}

export function insideShore(
  x: number,
  z: number,
  cx: number,
  cz: number,
  base: number,
  margin = 0,
): boolean {
  const dx = x - cx;
  const dz = z - cz;
  const a = Math.atan2(dz, dx);
  return Math.hypot(dx, dz) < shoreRadius(a, base) + margin;
}

/**
 * Pick the lake's position from where the zones actually are.
 *
 * A hard-coded position breaks the moment the layout changes — the lake ends up under a building.
 * This samples a grid of candidate spots, keeps the ones that are clear of every plot by a margin,
 * and takes the one furthest from the nearest zone, so the lake always sits in the emptiest part
 * of the board.
 */
export function findLakeSite(
  board: number,
  plots: { x: number; z: number }[],
  plotSize: number,
  radius: number,
): THREE.Vector2 {
  const half = board / 2;
  const step = board / 26;
  let best = new THREE.Vector2(0, 0);
  let bestScore = -Infinity;
  for (let gx = -10; gx <= 10; gx += 1) {
    for (let gz = -10; gz <= 10; gz += 1) {
      const x = gx * step;
      const z = gz * step;
      // keep the whole lake, plus a shore, inside the board
      if (Math.abs(x) > half - radius * 1.5 || Math.abs(z) > half - radius * 1.5) continue;
      let nearest = Infinity;
      for (const p of plots) nearest = Math.min(nearest, Math.hypot(p.x - x, p.z - z));
      if (nearest < radius * 1.35 + plotSize * 0.5) continue;
      // prefer open space, and mildly prefer the middle of the board so the lake is not an
      // afterthought in a corner
      const score = nearest - Math.hypot(x, z) * 0.12;
      if (score > bestScore) {
        bestScore = score;
        best = new THREE.Vector2(x, z);
      }
    }
  }
  return best;
}
