import * as T from 'three'
import { Kit, TAU, XYZ, white, pearl, trim, dark, glass, light, gold, rng } from './world'
const { sin, cos, PI, pow } = Math
const blue = '#126984',
  bronze = '#b28253',
  mist = '#d2f3f3',
  deep = '#102f45'
const P = (a: number, r: number, y: number, x = 0, z = 0, d = r): XYZ => [x + r * cos(a), y, z + d * sin(a)]

function terrace(
  q: Kit,
  x: number,
  y: number,
  z: number,
  r: number,
  h: number,
  depth = 1,
  g = '#28758a',
  bands = 48,
) {
  const d = r * depth
  q.disc(x, y + h * 0.5, z, r, h, g, 1, 1, d)
  for (let i = 0; i < bands; i++) {
    const a = (i * TAU) / bands
    q.box(...P(a, r, y + h * 0.5, x, z, d), 0.055, h, 0.058, i % 4 === 0 ? pearl : trim, 2, -a)
  }
  q.disc(x, y + 0.055, z, r + 0.11, 0.11, dark, 2, 1, d + 0.11)
  q.disc(x, y + h - 0.15, z, r + 0.26, 0.13, deep, 2, 1, d + 0.26)
  q.disc(x, y + h + 0.015, z, r + 0.36, 0.23, white, 0, 1.015, d + 0.36)
  q.disc(x, y + h + 0.14, z, r + 0.34, 0.026, pearl, 2, 1, d + 0.34)
  q.disc(x, y + h - 0.099, z, r + 0.31, 0.038, light, 3, 1, d + 0.31)
  // Slender steel handrail with two lines and intermittent stanchions.
  const rad = r + 0.19
  for (const dy of [0.24, 0.49])
    q.line((t) => P(t * TAU, rad, y + h + dy, x, z, d + 0.19), 0.018, white, 0, 56, 5)
  for (let i = 0; i < bands; i += 2)
    q.bar(
      P((i * TAU) / bands, rad, y + h + 0.1, x, z, d + 0.19),
      P((i * TAU) / bands, rad, y + h + 0.49, x, z, d + 0.19),
      0.018,
      trim,
      2,
    )
}
function grove(q: Kit, x: number, y: number, z: number, r: number, depth = 1) {
  const rnd = rng(58431)
  for (let i = 0; i < Math.ceil(r * 18); i++) {
    const a = i * 2.4,
      b = r + (0.5 - rnd()) * 0.22
    const c = new T.Color().setHSL(0.21 + rnd() * 0.103, 0.37 + rnd() * 0.18, 0.27 + rnd() * 0.19)
    q.stone(
      x + cos(a) * b,
      y + 0.085,
      z + sin(a) * b * depth,
      0.14 + rnd() * 0.2,
      0.12 + rnd() * 0.19,
      0.19,
      c,
    )
    for (let j = 0; j < 5; j++) {
      const k = a + j * 0.009
      q.stone(
        x + cos(k) * b,
        y + 0.18 + rnd() * 0.12,
        z + sin(k) * b * depth,
        0.09,
        0.085,
        0.082,
        c.clone().multiplyScalar(0.65 + rnd() * 0.72),
      )
    }
  }
}
function hub(q: Kit) {
  // A stepped public atrium, with two hollow boat-shaped curtain walls framing the moving core.
  terrace(q, 0, 0, 0, 6.42, 1.56, 0.86)
  terrace(q, 0, 1.65, -0.34, 5.34, 1.39, 0.85, '#286375')
  grove(q, 0, 1.75, 0, 6.24, 0.86)
  grove(q, 0, 3.14, -0.34, 5.1, 0.85)
  for (let i = 0; i < 9; i++)
    q.box(0, 0.09 * i + 0.04, 5.96 - i * 0.17, 3.7 - i * 0.07, 0.09, 0.28, i % 2 ? white : pearl)
  for (const s of [-1, 1]) {
    q.bar([s * 1.69, 0.1, 5.9], [s * 1.42, 1.5, 5], 0.055, white)
    q.box(s * 1.39, 0.25, 6.4, 0.18, 0.5, 1.37, dark)
    q.box(s * 1.39, 0.51, 6.4, 0.18, 0.04, 1.37, light, 3)
    q.box(s * 0.71, 0.874, 5.61, 1.29, 1.52, 0.123, blue, 1)
    q.box(s * 0.08, 0.887, 5.73, 0.028, 1.13, 0.061, gold, 2)
    q.box(s * 1.35, 0.85, 5.65, 0.137, 1.67, 0.22, pearl)
  }
  q.box(0, 1.67, 5.86, 3.68, 0.111, 1.55, white)
  q.box(0, 1.615, 6.632, 3.41, 0.073, 0.047, light, 3)
  for (let i = 0; i < 26; i++) {
    const a = (i * TAU) / 26
    q.bar(P(a, 6.65, 0, 0, 0, 5.8), P(a + 0.039, 6.39, 1.46, 0, 0, 5.53), 0.085, pearl, 0, 0.059)
  }
  for (const s of [-1, 1]) {
    const height = s < 0 ? 16.2 : 13.25
    function sail(u: number, v: number, lift = 0): XYZ {
      const a = u * TAU,
        angle = s * (0.26 - v * 0.83),
        dx = (1.36 + sin(v * PI) * 0.58) * (1 - 0.984 * pow(v, 2.1)) + lift
      const dz = (3.35 + sin(v * PI) * 0.21) * (1 - 0.976 * pow(v, 2.4)) + lift
      const x = dx * cos(a),
        z = dz * sin(a)
      return [
        s * (2.75 + 1.02 * sin(v * PI) - 2.39 * Math.pow(v, 2.5)) + x * cos(angle) + z * sin(angle),
        3.14 + height * v + 0.37 * sin(a) * sin(v * PI),
        -0.56 - 0.92 * v + z * cos(angle) - x * sin(angle),
      ]
    }
    q.skin(sail, 56, 30, blue, 1)
    // Continuous mullions and paired ceramic edge shells follow the twist, including the tip.
    for (let i = 0; i < 40; i++)
      q.line(
        (t) => sail(i / 40, t, 0.012),
        i % 4 === 0 ? 0.04 : 0.015,
        i % 4 === 0 ? white : trim,
        2,
        24,
        5,
      )
    for (let i = 0; i < 17; i++) {
      const a = (i + 0.73) / 17
      q.line((t) => sail(t, a, 0.015), i % 3 === 0 ? 0.072 : 0.045, i % 3 === 0 ? white : dark, 0, 42, 5)
      if (i % 4 === 1) q.line((t) => sail(t, a - 0.007, 0.018), 0.02, light, 3, 40, 4)
    }
    for (let j = 0; j < 2; j++) {
      const start = j === 0 ? (s > 0 ? -0.135 : 0.365) : 0.15
      const width = j === 0 ? 0.236 : 0.065
      q.skin(
        (u, v) => sail(start + u * width, v, 0.11),
        16,
        36,
        white,
        0,
        (u, v) => 0.86 + 0.14 * Math.sin(u * PI),
      )
      for (const n of [0, 1]) {
        q.line((v) => sail(start + n * width, v, 0.112), 0.067, white, 0, 42)
        q.line(
          (v) => sail(start + n * width + (n ? 1 : -1) * 0.008, v, 0.1),
          0.035,
          n === 1 ? gold : light,
          n === 1 ? 2 : 3,
          42,
        )
      }
    }
  }
  q.disc(0, 4.35, 0, 1.96, 2.4, deep, 1, 1.02)
  q.disc(0, 5.61, 0, 1.8, 0.11, trim, 2)
  q.ring(0, 5.68, 0, 1.51, 0.054, light, 3)
  q.ring(0, 5.71, 0, 0.77, 0.051, gold, 2)
  for (let j = 0; j < 6; j++)
    q.ring(0, 3.35 + j * 0.44, 0, 2, 0.062, j === 5 ? light : pearl, j === 5 ? 3 : 0)
  // The upper observation deck is a lenticular sky loop.
  for (const [d, b, c, k] of [
    [4.71, 0.18, white, 0],
    [4.48, 0.145, dark, 2],
    [4.88, 0.043, light, 3],
    [4.355, 0.039, gold, 2],
  ] as const)
    q.ring(0, 7.23, -0.34, d, b, c, k, PI / 2 + 0.085, 0.24, 0.1, 0.75)
  for (let i = 0; i < 38; i++) {
    const a = (i * TAU) / 38
    q.bar(
      P(a, 4.35, 7.22 - 0.3 * sin(a), 0, -0.34, 3.3),
      P(a, 4.82, 7.22 - 0.3 * sin(a), 0, -0.34, 3.6),
      0.022,
      pearl,
    )
  }
}
export function core() {
  const q = new Kit()
  q.orb(0, 0, 0, 0.71, 0.71, 0.71, '#018fba', 3)
  for (let k = -3; k < 4; k++) {
    const y = 0.174 * k
    q.ring(0, y, 0, Math.sqrt(0.72 ** 2 - y * y), 0.013, light, 3)
  }
  for (let k = 0; k < 6; k++) q.ring(0, 0, 0, 0.72, 0.009, light, 3, 0, k * 0.52)
  q.orb(-0.14, 0.204, 0.614, 0.094, 0.094, 0.094, white, 3)
  for (let i = 0; i < 4; i++)
    q.ring(0, 0, 0, 0.84 + i * 0.17, 0.026, i % 2 ? light : gold, i % 2 ? 3 : 2, 0.24 + i * 0.7, i * 0.44)
  for (let i = 0; i < 11; i++) q.orb(...P((i * TAU) / 11, 1.39, 0), 0.052, 0.052, 0.052, light, 3)
  return q.group(false)
}
function library(q: Kit) {
  // Three pleated, overlapping roofs. The high edges open toward the central lagoon.
  terrace(q, 0, 0, 0, 5.59, 1.26, 0.78)
  terrace(q, 0, 1.36, -0.36, 4.84, 1.2, 0.81)
  terrace(q, 0, 2.67, -0.85, 3.77, 1.45, 0.77)
  for (const s of [-1, 0, 1]) {
    const fn = (u: number, v: number): XYZ => {
      const a = (u - 0.5) * PI,
        b = v * PI
      return [
        s * 3.4 +
          (s === 0 ? 2.82 : 2.66) * sin(a) * (0.32 + 0.68 * sin(0.33 + b * 0.8)) -
          s * 1.8 * pow(v, 3),
        2.24 +
          (s === 0 ? 5.58 : 4.3) * pow(v, 0.86) +
          sin(b) * 2.03 +
          cos(a) * (0.8 + 0.68 * sin(b)) +
          0.53 * s * sin(a),
        4.36 - 8.64 * v + (1 - v) * 0.41 * cos(a),
      ]
    }
    q.skin(fn, 32, 30, white, 0, (u, v) => 0.78 + 0.22 * Math.sin(u * PI))
    for (let i = 0; i <= 12; i++)
      q.line((t) => fn(i / 12, t), i % 12 === 0 ? 0.095 : 0.018, i % 12 === 0 ? gold : pearl, 2, 28, 5)
    for (const edge of [0, 1]) q.line((t) => fn(t, edge), 0.098, white, 0, 24)
    q.skin(
      (u, v) => {
        const [x, y, z] = fn(u, 0)
        return [x, 1.32 + (y - 1.32) * v, z - 0.13]
      },
      20,
      2,
      glass,
      1,
    )
    for (let i = 0; i < 10; i++) {
      const [x, y, z] = fn(i / 10, 0)
      q.bar([x, 1.32, z - 0.096], [x, y, z - 0.096], 0.023, pearl, 2)
    }
    const shell = (u: number, v: number): XYZ => {
      const [x, y, z] = fn(u, 1)
      return [x, 1.2 + (y - 1.2) * v, z - 0.05]
    }
    q.skin(shell, 18, 2, blue, 1)
    for (const edge of [0, 1]) {
      q.skin(
        (u, v) => {
          const [x, y, z] = fn(edge, u)
          return [x, 1.2 + (y - 1.2) * v, z]
        },
        24,
        2,
        glass,
        1,
      )
      for (let i = 0; i < 18; i++) {
        const [x, y, z] = fn(edge, i / 18)
        q.bar([x, 1.25, z], [x, y, z], 0.035, trim, 2)
      }
    }
  }
  grove(q, 0, 1.44, 0, 5.5, 0.79)
}
function receiver(q: Kit) {
  terrace(q, 0, 0, 0, 5.2, 1.48, 0.89)
  terrace(q, 0, 1.54, 0, 4.35, 1.21, 0.89)
  grove(q, 0, 1.61, 0, 5.06, 0.9)
  q.disc(0, 3.41, 0, 2.65, 1.12, pearl, 0, 0.7)
  q.disc(0, 4, 0, 1.92, 0.25, dark, 2)
  q.disc(0, 4.42, 0, 1.28, 0.76, trim, 2)
  for (let j = 0; j < 8; j++) {
    const a = (j * TAU) / 8
    q.bar(P(a, 1.89, 4.07), P(a, 1.07, 5.32), 0.079, white)
  }
  q.ring(0, 4.18, 0, 1.82, 0.056, light, 3)
  const pivot = new T.Matrix4()
    .makeRotationFromEuler(new T.Euler(0.52, -0.72, 0.14, 'YXZ'))
    .setPosition(0, 5.27, 0)
  const project = (x: number, y: number, z: number) =>
    new T.Vector3(x, y, z).applyMatrix4(pivot).toArray() as XYZ
  const dish = (u: number, v: number, off = 0): XYZ =>
    project(4.95 * v * cos(TAU * u), 1.7 * v * v + off, 4.95 * v * sin(TAU * u))
  q.skin(dish, 100, 26, white, 0)
  q.skin((u, v) => dish(u, v, -0.21), 96, 20, trim, 2)
  for (let i = 0; i < 44; i++) {
    q.line((t) => dish(i / 44, t, 0.008), 0.014, pearl, 2, 12, 4)
    q.line((t) => dish(i / 44, t, -0.21), 0.046, white, 0, 12, 5)
  }
  for (let j = 1; j <= 7; j++) q.line((t) => dish(t, j / 7), 0.021, pearl, 2, 64, 4)
  q.line((t) => dish(t, 1, -0.1), 0.146, white, 0, 98)
  q.line((t) => dish(t, 0.982, 0.042), 0.042, light, 3, 92)
  for (let j = 0; j < 4; j++) q.bar(dish(j / 4, 0.83), project(0, 4.8, 0), 0.044, white)
  q.bar(project(0, 4.2, 0), project(0, 5.1, 0), 0.32, bronze, 2, 0.22)
  for (const s of [-1, 1]) q.bar([s * 0.7, 4, 0], project(s * 2, 0.16, 0), 0.25, white, 0, 0.19)
  for (let i = 0; i < 3; i++) q.line((t) => dish(t, 0.32 + i * 0.175, -0.25), 0.025, light, 3, 48)
}
function atrium(q: Kit) {
  terrace(q, 0, 0, 0, 5.35, 1.42)
  q.orb(0, 1.26, 0, 5.22, 6.54, 5.22, '#268884', 1)
  for (let i = 0; i < 24; i++) {
    const a = (i * TAU) / 24
    const fn = (t: number, d: number): XYZ =>
      P(a + t * d * 0.68, 5.29 * cos((t * PI) / 2), 1.32 + 6.57 * sin((t * PI) / 2))
    for (const d of [-1, 1])
      q.line((t) => fn(t, d), i % 3 === 0 ? 0.052 : 0.025, d === 1 ? white : pearl, 0, 24, 5)
  }
  q.ring(0, 3.53, 0, 5.14, 0.086, white)
  q.ring(0, 3.64, 0, 5.12, 0.038, light, 3)
  grove(q, 0, 1.64, 0, 5.4)
}
function port(q: Kit, type: string) {
  const factory = type === 'foundry',
    count = factory ? 3 : 2
  terrace(q, 0, 0, 0, 5.8, 1.38, 0.86)
  for (let i = 0; i < count; i++) {
    const x = (i - (count - 1) / 2) * (factory ? 3.1 : 4.56),
      w = factory ? 2.62 : 3.98,
      h = 2.84 + i * (factory ? 1.47 : 0.52)
    q.box(x, 1.4 + h / 2, 0, w, h, 6.35, blue, 1)
    for (let k = 0; k < 14; k++) {
      const z = 3.32 - k * 0.5
      for (const s of [-1, 1])
        q.bar([x + s * (w * 0.5 + 0.17), 1.37, z], [x + s * w * 0.45, 1.45 + h, z], 0.074, white)
      q.box(x, h + 1.59, z, w + 0.13, 0.34, 0.39, k % 5 === 0 ? gold : pearl)
    }
    for (const s of [-1, 1]) {
      q.box(x + s * w * 0.47, h / 2 + 1.4, 3.28, 0.23, h, 0.39, white)
      q.box(x, 1.85 + s * 0.12, 3.28, w, 0.055, 0.14, light, 3)
    }
  }
  if (factory)
    for (let i = 0; i < 2; i++) {
      const x = -2.41 + i * 2.25
      q.disc(x, 5.57, -3.36, 0.51, 8.4, white, 0, 0.71)
      for (let j = 0; j < 5; j++) q.disc(x, 9.6 - j * 0.34, -3.36, 0.43, 0.099, j % 2 ? gold : dark, 2)
    }
  else {
    q.disc(0, 5.42, 0.3, 3.16, 0.36, white)
    q.disc(0, 5.62, 0.3, 2.96, 0.068, dark)
    q.ring(0, 5.69, 0.3, 2.42, 0.07, light, 3)
    for (let j = 0; j < 3; j++)
      q.box(
        j === 2 ? 0 : j * 1.56 - 0.78,
        5.685,
        0.3,
        j === 2 ? 1.56 : 0.24,
        0.03,
        j === 2 ? 0.24 : 2.36,
        white,
      )
  }
}
// Each floor is traced from a rotated rounded rectangle. External fins weave through the offset ledges.
function archiveTower(q: Kit) {
  terrace(q, 0, 0, 0, 5.4, 1.43, 0.84, '#276778')
  const facet = (t: number, h: number, edge: number): XYZ => {
    const u = TAU * t,
      az = h * 0.111 - 0.5,
      r = 3.46 + edge + 0.31 * Math.cos(h * 0.42)
    const s = (n: number) => Math.sign(n) * Math.pow(Math.abs(n), 0.57)
    const x = r * s(cos(u)),
      z = r * 0.74 * s(sin(u))
    return [cos(az) * x - sin(az) * z, h + 1.51, sin(az) * x + cos(az) * z]
  }
  for (let i = 0; i < 8; i++) {
    const base = 1.12 * i
    q.skin((u, v) => facet(u, base + v * 1.15, 0), 72, 4, '#37708b', 1)
    q.skin((u, v) => facet(u, base + 0.99 + v * 0.23, 0.38), 72, 2, white)
    q.skin((u, v) => facet(u, base + 1.19, 0.39 * v), 72, 2, pearl)
    for (let j = 0; j < 40; j++)
      q.bar(facet(j / 40, base, 0.03), facet(j / 40, base + 1, 0.03), 0.027, trim, 2)
    q.line((t) => facet(t, base + 0.97, 0.41), 0.036, i % 3 === 1 ? light : gold, i % 3 === 1 ? 3 : 2, 62)
  }
  q.skin(
    (u, v) => {
      const [x, y, z] = facet(u, 9.07, 0.41)
      return [x * v, y, z * v]
    },
    76,
    2,
    pearl,
  )
  q.disc(0, 10.84, 0, 2, 0.5, '#437985', 1)
  q.ring(0, 11.15, 0, 2.26, 0.116, white)
  q.disc(0, 11.15, 0, 2.2, 0.15, white)
  for (let i = 0; i < 3; i++) q.disc(0, 11.24 + i * 0.17, 0, 1.4 - i * 0.26, 0.16, gold, 2, 0.91)
}
function tower(q: Kit, type: string, seed = 1) {
  const vault = type === 'vault',
    aud = type === 'audit_ops',
    archive = type === 'archives'
  terrace(q, 0, 0, 0, 5.45, 1.28, 0.86)
  const count = archive ? 3 : aud ? 1 : 2
  for (let i = 0; i < count; i++) {
    const x = (i - (count - 1) / 2) * (archive ? 3 : 4),
      z = i === 1 ? 1 : -0.8,
      h = (vault ? 14 : archive ? 12 : aud ? 10 : 8 + (seed % 4)) - i * 2.05,
      r = archive ? 1.7 : aud ? 3.52 : 2.49
    const fn = (u: number, v: number, lift = 0): XYZ => {
      const a = u * TAU + v * (archive ? 0.46 : 0.055),
        b = r * (0.81 + 0.17 * sin(PI * v) + 0.09 * v) + lift
      return [
        x + b * cos(a) + (vault ? 1.4 * v * v : 0),
        1.4 + h * v + 0.25 * sin(a) * v,
        z + b * sin(a) * 1.11,
      ]
    }
    q.skin(fn, 50, 20, vault ? '#367185' : archive ? '#447285' : '#1e697a', 1)
    for (let j = 0; j < 32; j++) {
      const thick = j % 4 === 0
      q.line(
        (t) => fn(j / 32, t, thick ? 0.098 : 0.026),
        thick ? 0.084 : 0.022,
        thick ? white : trim,
        0,
        14,
        4,
      )
    }
    for (let j = 0; j < Math.round(h); j++) {
      q.line((t) => fn(t, (j + 0.35) / Math.round(h), 0.043), 0.069, j % 3 === 1 ? white : trim, 0, 36, 5)
    }
    q.line((t) => fn(t, 1, 0.075), 0.174, white, 0, 48)
    q.line((t) => fn(t, 0.965, 0.027), 0.046, light, 3, 48)
    q.disc(x + (vault ? 1.4 : 0), h + 1.4, z, r * 0.91, 0.29, pearl, 0, 1, r * 1.02, 42)
    if (aud || vault) {
      q.disc(x + (vault ? 1.4 : 0), h + 1.65, z, 0.89, 0.45, dark)
      q.bar(
        [x + (vault ? 1.4 : 0), h + 1.81, z],
        [x + (vault ? 1.4 : 0), h + 3.36, z],
        0.124,
        white,
        0,
        0.025,
      )
    }
  }
}
export function building(key: string, variant = 0) {
  const q = new Kit()
  if (key === 'citadel') hub(q)
  else if (key === 'library') library(q)
  else if (key === 'archives') archiveTower(q)
  else if (key === 'perception') receiver(q)
  else if (key === 'skill_hub') atrium(q)
  else if (key === 'depot' || key === 'foundry') port(q, key)
  else if (key === 'nexus') {
    terrace(q, 0, 0, 0, 5.93, 1.62)
    for (let i = 0; i < 5; i++)
      q.ring(0, 6.86, 0, 4 + i * 0.07, 0.19, i % 2 ? gold : white, 0, 0.3 + i * 0.6, 0.25 + i * 0.69)
    q.orb(0, 6.86, 0, 2, 2, 2, blue, 1)
  } else tower(q, key, variant)
  return q.group()
}
