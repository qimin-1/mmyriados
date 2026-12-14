import * as T from 'three'
import type { Row } from './domain'

export const colors = [
  '#348bd9',
  '#db7459',
  '#159e8d',
  '#8466d4',
  '#314a79',
  '#e5b153',
  '#dd6b6b',
  '#56aec8',
  '#b28b70',
  '#877ce2',
]
// x, z, usable island radius, visual height. Map units stay separate from server grid coordinates.
export const sites: Record<string, number[]> = {
  citadel: [0, 0, 11.5, 18],
  library: [-27, -3, 9.5, 8.5],
  perception: [26, 1, 9, 10],
  vault: [-25, -43, 9, 15],
  archives: [28, -45, 10.5, 13.5],
  audit_ops: [-62, -13, 10, 11],
  foundry: [65, -16, 12, 12],
  depot: [-41, 33, 10, 8],
  skill_hub: [42, 34, 10, 11],
  nexus: [1, 73, 10, 12],
}
export const ports = [
  [0, 0],
  [-28, 2],
  [28, 2],
  [-19, -29],
  [19, -29],
  [0, -53],
]
export function plot(z: Row, i = 0): number[] {
  return sites[z.key] || [...ports[(z.baySlot ?? Math.max(i, 0)) % ports.length], 9.5, 10]
}
export const TAU = Math.PI * 2,
  V = T.Vector3
export type XYZ = [number, number, number]
export function rng(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
}
export function clean(g: T.Object3D) {
  g.traverse((m: any) => {
    if (m.geometry && !m.userData.shared) m.geometry.dispose()
    if (m.material && m.userData.unique) {
      m.material.map?.dispose()
      m.material.dispose()
    }
  })
}
export const skyLevel = { value: 0 }
const paint = new T.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.5,
  metalness: 0.06,
  side: T.DoubleSide,
})
const alloy = new T.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.29,
  metalness: 0.38,
  side: T.DoubleSide,
})
const darkGlass = new T.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.18,
  metalness: 0.25,
  side: T.DoubleSide,
})
const neon = new T.MeshBasicMaterial({ vertexColors: true, side: T.DoubleSide })
const leaves = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: T.DoubleSide })
// Architectural glass. Reflected sky, recesses, sill shade and interior blinds are view dependent.
darkGlass.onBeforeCompile = (shader) => {
  shader.uniforms.uDusk = skyLevel
  shader.vertexShader =
    'varying vec3 vPark;\n' +
    shader.vertexShader.replace(
      '#include <project_vertex>',
      '#include <project_vertex>\n vPark=(modelMatrix*vec4(transformed,1.)).xyz;',
    )
  shader.fragmentShader =
    'varying vec3 vPark; uniform float uDusk;\n' +
    shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `
 vec3 nr=inverseTransformDirection(normal,viewMatrix);
 vec3 ray=normalize(vPark-cameraPosition);
 vec3 rr=reflect(ray,nr);
 float f=pow(1.-clamp(dot(-ray,nr),0.,1.),3.);
 vec2 pos=vPark.xz+rr.xz*.5;
 float floorID=floor(vPark.y*1.32);
 float blind=fract(17.79*sin(dot(floor(pos*1.75),vec2(37.3,6.3))+floorID));
 float riser=fract(vPark.y*1.32);
 float pane=0.54+blind*.46;
 float mirror=smoothstep(-.48,.24,rr.y);
 float skyBand=.68+.32*sin(rr.x*6.+rr.z*9.+vPark.y*.24);
 vec3 glint=mix(vec3(.024,.11,.145),vec3(.58,.91,1.),mirror*skyBand);
 vec3 skyColor=mix(glint,vec3(.022,.083,.21),uDusk);
 vec3 facade=diffuseColor.rgb*(pane+.30*skyBand)*mix(1.,.36,uDusk);
 float windows=smoothstep(.06,.10,riser)*(1.-smoothstep(.72,.81,riser))*step(.61,blind);
 outgoingLight=mix(facade,skyColor,.21+.45*f+.16*mirror)+.2*outgoingLight;
 outgoingLight*=.74+.26*smoothstep(0.,.29,riser);
 outgoingLight+=windows*vec3(1.,.65,.28)*(.04+uDusk*.75);
 #include <opaque_fragment>`,
    )
}
const paints = [paint, darkGlass, alloy, neon, leaves]
const box = new T.BoxGeometry(),
  sphere = new T.SphereGeometry(1, 20, 13),
  chip = new T.IcosahedronGeometry(1, 0)
const geos = new Map<string, T.BufferGeometry>()
function cylinder(t: number, n: number) {
  const k = t + '/' + n
  if (!geos.has(k)) geos.set(k, new T.CylinderGeometry(t, 1, 1, n))
  return geos.get(k)!
}
const tmp = new V(),
  unit = new V(0, 1, 0),
  quat = new T.Quaternion(),
  matrix = new T.Matrix4(),
  rgb = new T.Color(),
  normMat = new T.Matrix3()
type Pigment = string | T.Color
interface Bin {
  p: number[]
  c: number[]
  n: number[]
  i: number[]
}
const fresh = (): Bin => ({ p: [], c: [], n: [], i: [] })
export class Kit {
  bins = paints.map(fresh)
  add(
    g: T.BufferGeometry,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    color: Pigment,
    k = 0,
    yaw = 0,
    pitch = 0,
    roll = 0,
    q?: T.Quaternion,
  ) {
    const a = g.getAttribute('position'),
      n = g.getAttribute('normal'),
      b = this.bins[k],
      off = b.p.length / 3
    rgb.set(color)
    matrix.compose(
      new V(x, y, z),
      q || quat.setFromEuler(new T.Euler(pitch, yaw, roll, 'YXZ')),
      new V(w, h, d),
    )
    normMat.getNormalMatrix(matrix)
    const col = g.getAttribute('color')
    for (let i = 0; i < a.count; i++) {
      tmp.fromBufferAttribute(a, i).applyMatrix4(matrix)
      b.p.push(tmp.x, tmp.y, tmp.z)
      tmp.fromBufferAttribute(n, i).applyNormalMatrix(normMat)
      b.n.push(tmp.x, tmp.y, tmp.z)
      if (col) b.c.push(rgb.r * col.getX(i), rgb.g * col.getY(i), rgb.b * col.getZ(i))
      else b.c.push(rgb.r, rgb.g, rgb.b)
    }
    if (g.index) for (let i = 0; i < g.index.count; i++) b.i.push(off + g.index.getX(i))
    else for (let i = 0; i < a.count; i++) b.i.push(off + i)
    return this
  }
  box(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    c: Pigment,
    k = 0,
    yaw = 0,
    pitch = 0,
    roll = 0,
  ) {
    return this.add(box, x, y, z, w, h, d, c, k, yaw, pitch, roll)
  }
  orb(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    c: Pigment,
    k = 0,
    yaw = 0,
    pitch = 0,
    roll = 0,
  ) {
    return this.add(sphere, x, y, z, w, h, d, c, k, yaw, pitch, roll)
  }
  stone(x: number, y: number, z: number, w: number, h: number, d: number, c: Pigment, k = 4) {
    return this.add(chip, x, y, z, w, h, d, c, k, x, y, z)
  }
  disc(
    x: number,
    y: number,
    z: number,
    r: number,
    h: number,
    c: Pigment,
    k = 0,
    ratio = 1,
    rz = r,
    n = 80,
  ) {
    return this.add(cylinder(ratio, n), x, y, z, r, h, rz, c, k)
  }
  bar(a: XYZ, b: XYZ, r: number, c: Pigment, k = 0, r2 = r, sides = 7) {
    const dir = new V(...b).sub(new V(...a)),
      len = dir.length()
    if (len < 0.00001) return this
    const q = new T.Quaternion().setFromUnitVectors(unit, dir.normalize())
    return this.add(
      cylinder(r2 / r, sides),
      (a[0] + b[0]) / 2,
      (a[1] + b[1]) / 2,
      (a[2] + b[2]) / 2,
      r,
      len,
      r,
      c,
      k,
      0,
      0,
      0,
      q,
    )
  }
  ring(
    x: number,
    y: number,
    z: number,
    r: number,
    th: number,
    c: Pigment,
    k = 0,
    rx = Math.PI / 2,
    ry = 0,
    rz = 0,
    scale = 1,
  ) {
    const g = new T.TorusGeometry(r, th, 8, 100)
    this.add(g, x, y, z, 1, scale, 1, c, k, ry, rx, rz)
    g.dispose()
    return this
  }
  // Double-sided parametric skins let the glass, roof shells and walkways share continuous edges.
  skin(
    fn: (u: number, v: number) => XYZ,
    n: number,
    m: number,
    c: Pigment,
    k = 0,
    shade?: (u: number, v: number) => number,
  ) {
    const g = new T.BufferGeometry(),
      p = [],
      idx = [],
      s = []
    for (let j = 0; j <= m; j++)
      for (let i = 0; i <= n; i++) {
        const u = i / n,
          v = j / m,
          t = j * (n + 1) + i
        p.push(...fn(u, v))
        if (shade) {
          const a = shade(u, v)
          s.push(a, a, a)
        }
        if (j && i) idx.push(t - n - 2, t - n - 1, t, t - n - 2, t, t - 1)
      }
    g.setAttribute('position', new T.Float32BufferAttribute(p, 3))
    g.setIndex(idx)
    if (shade) g.setAttribute('color', new T.Float32BufferAttribute(s, 3))
    g.computeVertexNormals()
    this.add(g, 0, 0, 0, 1, 1, 1, c, k)
    g.dispose()
    return this
  }
  line(fn: (t: number) => XYZ, r: number, c: Pigment, k = 0, steps = 48, sides = 6) {
    const path = new T.CatmullRomCurve3(
      Array.from({ length: steps + 1 }, (_, i) => new V(...fn(i / steps))),
    )
    const g = new T.TubeGeometry(path, steps, r, sides, false)
    this.add(g, 0, 0, 0, 1, 1, 1, c, k)
    g.dispose()
    return this
  }
  group(shadow = true) {
    const group = new T.Group()
    this.bins.forEach((b, i) => {
      if (!b.p.length) return
      const g = new T.BufferGeometry()
      for (const [name, v] of [
        ['position', b.p],
        ['normal', b.n],
        ['color', b.c],
      ] as const)
        g.setAttribute(name, new T.Float32BufferAttribute(v, 3))
      g.setIndex(b.i)
      g.computeBoundingSphere()
      const mesh = new T.Mesh(g, paints[i])
      mesh.castShadow = shadow && i !== 3
      mesh.receiveShadow = true
      group.add(mesh)
    })
    return group
  }
}
export const white = '#f9f8f2',
  pearl = '#d1e1e9',
  trim = '#7692a4',
  dark = '#25455a',
  glass = '#267086',
  light = '#b4ffff',
  gold = '#d5a05e'
