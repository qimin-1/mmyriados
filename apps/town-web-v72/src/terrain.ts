import * as T from 'three'
import {
  Kit,
  TAU,
  XYZ,
  white,
  pearl,
  trim,
  dark,
  glass,
  light,
  gold,
  rng,
  clean,
  sites,
  ports,
} from './world'
const { cos, sin, PI } = Math
// Cutout botanical clusters are generated at startup, packed into an atlas, then batched into one grove.
function crowns() {
  const surface = document.createElement('canvas')
  surface.width = 1536
  surface.height = 768
  const g = surface.getContext('2d')!,
    rnd = rng(3741)
  for (let j = 0; j < 8; j++) {
    g.save()
    g.translate((j % 4) * 384, Math.floor(j / 4) * 384)
    const seed = j * 1.83
    const clusters = []
    for (let m = 0; m < 47; m++) {
      const a = m * 2.4,
        rad = Math.sqrt(rnd())
      const x = 192 + Math.cos(a) * rad * 128,
        y = 185 + Math.sin(a) * rad * 126,
        w = 18 + rnd() * 31
      clusters.push({ x, y, w, shade: 43 + Math.round(57 * rnd() + 0.275 * (360 - y)) })
    }
    for (const { x, y } of clusters) {
      g.lineWidth = 2
      g.strokeStyle = 'rgba(37,47,39,.76)'
      g.beginPath()
      g.moveTo(190, 298)
      g.quadraticCurveTo(181, 249, x, y)
      g.stroke()
    }
    clusters.sort((a, b) => a.shade - b.shade)
    for (const { x, y, w, shade } of clusters) {
      for (let i = 0; i < 145; i++) {
        const a = 2.401 * i + seed,
          k = Math.sqrt(rnd()) * w,
          dx = Math.cos(a) * k,
          dy = Math.sin(a) * k * 0.89
        const level = Math.floor(Math.min(255, Math.max(30, shade + rnd() * 64 - 1.4 * dy - 0.4 * dx)))
        g.fillStyle = 'rgb(' + level + ',' + level + ',' + level + ')'
        g.beginPath()
        g.ellipse(x + dx, y + dy, 1.5 + rnd() * 5.3, 1.6 + rnd() * 2.9, a, 0, TAU)
        g.fill()
      }
    }
    g.restore()
  }
  const map = new T.CanvasTexture(surface)
  map.colorSpace = T.SRGBColorSpace
  map.anisotropy = 4
  return map
}
let foliage: T.MeshLambertMaterial | undefined
function crownMat() {
  if (!foliage)
    foliage = new T.MeshLambertMaterial({
      map: crowns(),
      vertexColors: true,
      side: T.DoubleSide,
      alphaTest: 0.43,
      alphaToCoverage: true,
    })
  return foliage
}
class Garden {
  p: number[] = []
  n: number[] = []
  c: number[] = []
  uv: number[] = []
  i: number[] = []
  plant(x: number, y: number, z: number, w: number, h: number, color: T.Color, idx: number) {
    const offset = this.p.length / 3
    for (let j = 0; j < 3; j++) {
      const a = (j * PI) / 3 + idx * 0.57,
        ix = (j + idx) % 8,
        t = offset + j * 4
      for (let corner = 0; corner < 4; corner++) {
        const u = corner % 2,
          v = corner >> 1
        const side = (u - 0.5) * w
        this.p.push(x + cos(a) * side, y + (v - 0.5) * h, z + sin(a) * side)
        this.n.push((u - 0.5) * cos(a), 0.8 + v * 0.15, (u - 0.5) * sin(a))
        this.c.push(color.r * (0.69 + v * 0.54), color.g * (0.69 + v * 0.54), color.b * (0.69 + v * 0.54))
        this.uv.push(((ix % 4) + u) * 0.25, (Math.floor(ix / 4) + v) * 0.5)
      }
      this.i.push(t, t + 1, t + 2, t + 2, t + 1, t + 3)
    }
  }
  mesh() {
    const geom = new T.BufferGeometry()
    for (const [n, val] of [
      ['position', this.p],
      ['normal', this.n],
      ['color', this.c],
      ['uv', this.uv],
    ] as const)
      geom.setAttribute(n, new T.Float32BufferAttribute(val, n === 'uv' ? 2 : 3))
    geom.setIndex(this.i)
    const mesh = new T.Mesh(geom, crownMat())
    mesh.castShadow = mesh.receiveShadow = true
    return mesh
  }
}
export function island(r: number, season: string, seed: number, empty = false) {
  const q = new Kit(),
    garden = new Garden(),
    rnd = rng(82981 + seed * 341)
  const green = season === 'winter' ? '#d2e5e7' : season === 'autumn' ? '#acac68' : '#83b15a'
  const outer = (a: number) =>
    r + 1.01 + Math.sin(3 * a + seed) * 0.62 + Math.sin(6 * a) * 0.31 + Math.cos(8 * a) * 0.18
  q.disc(0, 0.09, 0, r + 0.1, 1.3, '#74949e', 0, 0.97, r + 0.1, 120)
  q.disc(0, 0.75, 0, r, 0.16, '#adc2c3', 0, 1.01, r, 120)
  q.disc(0, 0.87, 0, r - 0.42, 0.16, pearl, 0, 1, r - 0.42, 120)
  const central = seed === 0 || r > 11
  const path = r - 1.38
  // Three terraces and a circular public walkway with expansion joints and light strips.
  q.disc(0, 0.965, 0, path + 0.34, 0.047, white, 0, 1, path + 0.34, 112)
  q.disc(0, 0.995, 0, path - 0.87, 0.04, pearl, 0, 1, path - 0.87, 112)
  for (let i = 0; i < 72; i++) {
    const a = (i * TAU) / 72
    q.box(path * cos(a), 0.994, path * sin(a), 1.19, 0.009, 0.017, trim, 2, -a)
  }
  for (const d of [-0.97, -0.79, 0.38])
    q.ring(0, 1.018, 0, path + d, 0.025, d === -0.79 ? light : trim, d === -0.79 ? 3 : 2)
  const greenRing = empty ? 0 : central ? 7 : 6.4
  q.disc(0, 1.018, 0, path - 1, 0.012, green, 4)
  // Grass blades and tiny perennials on either side of the paved promenade.
  for (let i = 0; i < (r > 11 ? 540 : 195); i++) {
    const a = i * 2.397,
      dist = (r > 11 ? 7.05 : 6.47) + rnd() * (r > 11 ? 1.43 : 0.51)
    if (Math.abs(sin(a * 2)) < 0.35 || dist > r - 2.58) continue
    const x = dist * cos(a),
      z = dist * sin(a)
    q.stone(
      x,
      1.052,
      z,
      0.047,
      0.045 + rnd() * 0.092,
      0.051,
      i % 3 === 0 ? '#fcf7be' : i % 3 === 1 ? '#df9461' : '#68892d',
    )
  }
  if (greenRing) q.disc(0, 1.037, 0, greenRing, 0.054, '#d4e0d9')
  const edge = (a: number, t: number): XYZ => {
    const rad = (r - 0.75) * (1 - t) + outer(a) * t
    return [
      cos(a) * rad,
      0.21 + 0.58 * (1 - t) + (0.15 + 0.45 * cos(a * 3.1 - seed)) * Math.sin(PI * t),
      sin(a) * rad,
    ]
  }
  q.skin(
    (u, v) => edge(u * TAU, v),
    140,
    10,
    green,
    4,
    (u, v) => 0.77 + 0.12 * cos(u * 67 + v * 4),
  )
  q.skin(
    (u, v) => {
      const [x, y, z] = edge(u * TAU, 1)
      return [x, y - 0.57 * v, z]
    },
    124,
    1,
    '#7d9a9a',
  )
  for (let i = 0; i < 136; i++) {
    const a = (i * TAU) / 136,
      rr = outer(a) + 0.18 * rnd()
    q.stone(
      rr * cos(a),
      0.033,
      rr * sin(a),
      0.36 + rnd() * 0.65,
      0.22 + rnd() * 0.38,
      0.31 + rnd() * 0.54,
      ['#7d8f84', '#748a89', '#a4afa6', '#959f97'][i % 4],
    )
  }
  const palette =
    season === 'spring'
      ? ['#97cc5c', '#f4a7bc', '#ffcedd', '#60975d', '#74a252']
      : season === 'autumn'
        ? ['#c37b26', '#ef9848', '#b5401d', '#a7b634', '#437753']
        : season === 'winter'
          ? ['#628a85', '#a9c5ba', '#376c67', '#849f8a']
          : ['#568d35', '#80ab39', '#427f41', '#2d7956', '#a4bf46', '#467f2b', '#3a7f4e']
  // Interrupt the garden at the four landing directions. Off-axis glades keep views into the campus open.
  for (let j = 0; j < 86; j++) {
    const a = (j * TAU) / 86 + rnd() * 0.035
    if (Math.abs(sin(2 * a)) < 0.29 || (sin(a) > 0.89 && cos(a) > -0.18)) continue
    const rr = r - 0.24 + rnd() * 0.57,
      x = cos(a) * rr,
      z = sin(a) * rr
    const h = (0.62 + 1.82 * rnd()) * (sin(a) > 0.5 ? 0.63 : 1.22)
    const c = new T.Color(palette[Math.floor(rnd() * palette.length)])
    if (j % 2 === 0 || h < 1.47) {
      const w = h * (0.64 + rnd() * 0.45)
      q.bar([x, 0.46, z], [x, 1.07 + h * 0.54, z], 0.048 + h * 0.009, '#59493c', 4, 0.027)
      garden.plant(x, 0.91 + h * 0.64, z, w, h * 0.97, c, j)
      if (j % 3 === 0) garden.plant(x + 0.26, 1.01 + h * 0.54, z + 0.26, w * 0.91, h * 0.78, c, j + 3)
    }
    for (let t = 0; t < 3; t++) {
      const b = a + 0.04 * t,
        l = r + 0.48 + 0.5 * rnd()
      garden.plant(
        cos(b) * l,
        0.84,
        sin(b) * l,
        0.81,
        0.63,
        new T.Color(t === 0 ? '#79a84e' : '#468450'),
        j + t,
      )
    }
    if (j % 6 === 0) {
      const b = path + 0.53
      q.bar([cos(a) * b, 0.9, sin(a) * b], [cos(a) * b, 2.17, sin(a) * b], 0.032, dark, 2)
      q.disc(cos(a) * b, 2.19, sin(a) * b, 0.086, 0.17, '#fff4c8', 3, 1, 0.086, 10)
    }
  }
  for (let i = 0; i < 4; i++) {
    const a = (i * PI) / 2
    q.box((r - 1.8) * cos(a), 1.041, (r - 1.8) * sin(a), 4.99, 0.082, 1.49, white, 0, -a)
    for (let j = 0; j < 7; j++) {
      const b = r - 1 + j * 0.24
      q.box(b * cos(a), 1.087, b * sin(a), 0.04, 0.012, 1.39, trim, 2, -a)
    }
    for (const s of [-1, 1]) {
      const px = (r - 3.26) * cos(a) + s * 1.29 * sin(a),
        pz = (r - 3.26) * sin(a) - s * 1.29 * cos(a)
      q.disc(px, 1.14, pz, 0.53, 0.22, white, 0, 1, 0.53, 24)
      garden.plant(px, 1.42, pz, 1.17, 0.68, new T.Color('#7fa847'), i)
      for (let j = 0; j < 11; j++)
        q.stone(
          px + cos(j * 2.4) * 0.37,
          1.53 + rnd() * 0.13,
          pz + sin(j * 2.4) * 0.34,
          0.06,
          0.054,
          0.06,
          j % 2 ? '#fff5c5' : '#f29d99',
        )
    }
  }
  const g = q.group()
  g.add(garden.mesh())
  return g
}
export function canals(zones: { xy: number[] }[], ex: boolean) {
  const q = new Kit(),
    paths: T.CatmullRomCurve3[] = []
  const pairs = ex
    ? [
        [0, 1],
        [0, 2],
        [0, 3],
        [0, 4],
        [3, 5],
        [4, 5],
      ]
    : [
        [0, 1],
        [0, 2],
        [0, 4],
        [0, 3],
        [1, 5],
        [2, 6],
        [5, 3],
        [6, 4],
        [3, 4],
        [1, 7],
        [2, 8],
        [7, 9],
        [8, 9],
      ]
  for (const [i, j] of pairs) {
    const a = zones[i]?.xy,
      b = zones[j]?.xy
    if (!a || !b) continue
    const dx = b[0] - a[0],
      dz = b[1] - a[1],
      len = Math.hypot(dx, dz),
      cx = dx / len,
      cz = dz / len
    const from = a[2] - 0.8,
      to = len - b[2] + 0.8,
      width = i === 0 ? 0.71 : 0.59
    if (to <= from) continue
    function at(t: number, y: number, s: number): XYZ {
      const m = from + t * (to - from),
        offset = Math.sin(PI * t) * Math.min(0.77, (to - from) * 0.039) + s
      return [
        a[0] + m * cx + offset * cz,
        1.08 + y + Math.pow(sin(PI * t), 2) * Math.min((to - from) * 0.064, 1.5),
        a[1] + m * cz - offset * cx,
      ]
    }
    q.skin((u, v) => at(u, 0, (v * 2 - 1) * width), 32, 2, pearl)
    for (const side of [-1, 1]) {
      q.skin((u, v) => at(u, -0.31 * v, side * width), 30, 1, white)
      q.line((t) => at(t, -0.14, side * (width + 0.02)), 0.029, light, 3, 32, 4)
      q.line((t) => at(t, 0.28, side * width), 0.024, white, 0, 34, 4)
      for (let n = 0; n <= 20; n += 2)
        q.bar(at(n / 20, 0, side * width), at(n / 20, 0.28, side * width), 0.024, trim, 2)
    }
    const span = Math.ceil((to - from) / 6)
    for (let n = 1; n < span; n++) {
      const [x, y, z] = at(n / span, 0, 0)
      q.disc(x, (y - 0.37) * 0.5, z, 0.174, y + 0.46, pearl, 0, 1.6, 0.17, 12)
      for (const s of [-1, 1]) q.bar([x, 0.12, z], at(n / span, -0.23, width * s), 0.14, white, 0, 0.12)
    }
  }
  const track = ex
    ? [
        [-70, -5],
        [-48, 11],
        [-30, 15],
        [-15, 17],
        [14, 23],
        [35, 14],
        [48, -4],
        [44, -40],
        [12, -56],
        [-45, -42],
      ]
    : [
        [-82, 47],
        [-49, 40],
        [-30, 32],
        [-10, 28],
        [15, 21],
        [27, 16],
        [39, 5],
        [44, -31],
        [24, -62],
        [-47, -63],
        [-75, -23],
      ]
  const rail = new T.CatmullRomCurve3(
    track.map(([x, z]) => new T.Vector3(x, 2.92, z)),
    true,
  )
  paths.push(rail)
  const at = (t: number, y: number, w: number): XYZ => {
    const p = rail.getPointAt(t),
      v = rail.getTangentAt(t)
    return [p.x + w * v.z, p.y + y, p.z - w * v.x]
  }
  for (const s of [-1, 1]) {
    q.skin((u, v) => at(u, -v * 0.36, 0.56 * s), 250, 1, pearl)
    q.line((t) => at(t, -0.1, 0.566 * s), 0.027, light, 3, 240, 4)
    q.line((t) => at(t, 0.08, 0.36 * s), 0.048, trim, 2, 240, 5)
  }
  q.skin((u, v) => at(u, 0, (v - 0.5) * 1.12), 250, 1, white)
  q.skin((u, v) => at(u, -0.37, (v - 0.5) * 1.12), 250, 1, dark)
  for (let n = 0; n < 52; n++) {
    const t = n / 52
    const [x, , z] = at(t, 0, 0)
    q.disc(x, 0.68, z, 0.238, 1.93, pearl, 0, 0.87, 0.24, 12)
    q.disc(x, 0.17, z, 0.394, 0.24, dark, 2, 1, 0.39, 14)
    for (const s of [-1, 1]) q.bar([x, 1.33, z], at(t, -0.39, 0.45 * s), 0.14, white, 0, 0.16)
  }
  return { geo: q.group(), rail }
}
export function tram(end: boolean) {
  const q = new Kit()
  q.box(0, 0.52, 0, 0.89, 0.66, 2.63, white)
  q.box(0, 0.59, 0, 0.93, 0.37, 2.64, dark, 1)
  q.box(0, 0.35, 0, 0.932, 0.048, 2.69, '#21c1cc', 3)
  for (let j = -2; j <= 2; j++) q.box(0, 0.633, j * 0.5, 0.936, 0.394, 0.035, pearl)
  if (end) {
    q.orb(0, 0.49, 1.32, 0.45, 0.351, 0.94, white)
    q.orb(0, 0.583, 1.29, 0.463, 0.218, 0.891, dark, 1)
    q.box(0, 0.39, 2.15, 0.37, 0.06, 0.08, light, 3)
  }
  return q.group(false)
}
