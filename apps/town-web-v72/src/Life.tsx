import { useMemo, useEffect, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as T from 'three'
import { Kit, TAU, V, XYZ, white, dark, pearl, trim, glass, gold, light, clean, rng } from './world'
import { Row } from './domain'
import { tram } from './terrain'
import { core } from './architecture'

function skiff() {
  const q = new Kit()
  const hull = (u: number, v: number): XYZ => {
    const x = Math.sin(u * TAU),
      z = Math.cos(u * TAU)
    return [x * (0.49 + 0.22 * v) * (0.97 - 0.31 * z), 0.04 + v * (0.51 + 0.15 * z), z * (1.99 + 0.34 * v)]
  }
  q.skin(hull, 52, 4, white, 0)
  q.line((t) => hull(t, 0.67), 0.047, dark, 2)
  q.line((t) => hull(t, 0.93), 0.032, gold, 2)
  q.orb(0, 0.51, 0, 0.62, 0.079, 2.03, pearl)
  q.box(0, 0.69, -0.43, 0.94, 0.39, 1.38, glass, 1)
  q.box(0, 0.91, -0.43, 1.08, 0.09, 1.47, white)
  q.bar([0, 0.51, 0.18], [0, 5.24, 0.18], 0.037, white, 2, 0.018)
  for (const s of [-1, 1]) {
    const sail = (u: number, v: number): XYZ => [
      0.54 * Math.sin(u * Math.PI) * (1 - v),
      1.14 + v * (s === 1 ? 3.3 : 3.93) + 0.19 * u,
      0.18 + s * (0.075 + u * 1.84 * (1 - v)),
    ]
    q.skin(sail, 16, 13, s === 1 ? '#f7f4ec' : '#fff9e8')
    for (let j = 1; j < 7; j++) q.line((t) => sail(t, j / 7), 0.012, pearl, 0, 12, 4)
    q.line((t) => sail(t, 0.16), 0.045, s === 1 ? gold : '#207189', 0, 16)
    q.line((t) => sail(1, t), 0.018, white, 0, 14)
    for (let j = 0; j < 2; j++)
      q.line(
        (t) => [s * (0.39 + (1.2 + 0.33 * j) * t), 0.037, -1.54 - 3.9 * t - 0.56 * j],
        0.022,
        '#c1f7f4',
        3,
        14,
        5,
      )
  }
  return q.group(false)
}
export function Life({
  wind,
  weather,
  rest,
  slow,
  rail,
  showCore,
}: {
  wind: number
  weather: string
  rest: boolean
  slow: boolean
  rail: T.CatmullRomCurve3
  showCore: boolean
}) {
  const inv = useThree((s) => s.invalidate)
  const parts = useMemo(() => {
    const g = new T.Group(),
      rnd = rng(2837)
    const engine = core()
    g.add(engine)
    const boat = skiff()
    boat.scale.setScalar(0.83)
    g.add(boat)
    const cars = Array.from({ length: 4 }, (_, i) => {
      const m = tram(i === 0 || i === 3)
      g.add(m)
      return m
    })
    const birds = Array.from({ length: 9 }, (_, i) => {
      const group = new T.Group()
      for (const s of [-1, 1]) {
        const q = new Kit()
        q.skin(
          (u, v) => [
            s * u * 0.65,
            Math.sin(u * 3.72) * 0.105,
            (v - 0.45) * 0.21 * (1 - u * 0.88) + u * u * 0.21,
          ],
          8,
          2,
          i % 4 === 0 ? dark : white,
        )
        group.add(q.group(false))
      }
      const q = new Kit()
      q.orb(0, 0, 0, 0.062, 0.058, 0.253, white)
      q.orb(0, 0, -0.17, 0.046, 0.04, 0.061, dark)
      group.add(q.group(false))
      g.add(group)
      return group
    })
    const fish = Array.from({ length: 12 }, (_, i) => {
      const q = new Kit(),
        color = ['#ff8a42', '#ffecb2', '#ecbe61', '#e2d1c7'][i % 4]
      q.orb(0, 0, 0, 0.092, 0.05, 0.29, color)
      q.stone(0, 0, -0.31, 0.122, 0.041, 0.15, color)
      const m = q.group(false)
      g.add(m)
      return m
    })
    const p = new Float32Array(2700)
    for (let i = 0; i < p.length; i += 3) {
      p[i] = rnd() * 98 - 49
      p[i + 1] = rnd() * 40
      p[i + 2] = rnd() * 95 - 42
    }
    const geo = new T.BufferGeometry()
    geo.setAttribute('position', new T.BufferAttribute(p, 3))
    const rain = new T.Points(
      geo,
      new T.PointsMaterial({ color: '#fbffff', size: 0.045, transparent: true, opacity: 0.79 }),
    )
    rain.userData.unique = true
    g.add(rain)
    return { g, engine, boat, cars, birds, fish, rain, p }
  }, [])
  useEffect(() => () => clean(parts.g), [parts])
  useEffect(() => {
    const id = window.setInterval(
      () => {
        if (!rest && !document.hidden) inv()
      },
      slow ? 115 : 32,
    )
    inv()
    return () => clearInterval(id)
  }, [rest, slow])
  const time = useRef(0)
  useFrame((_, delta) => {
    const d = rest ? 0 : Math.min(delta, 0.12),
      t = (time.current += d)
    const { birds, cars, g, engine, boat, p, fish, rain } = parts
    const aBoat = 0.046 * t + 0.34
    boat.position.set(
      11.7 + 8.4 * Math.sin(aBoat),
      0.042 + Math.sin(t * 1.4) * 0.04,
      28.82 + Math.cos(aBoat) * 0.92,
    )
    boat.rotation.set(
      0.012 * Math.sin(t * 1.5),
      Math.atan2(8.4 * Math.cos(aBoat), -0.92 * Math.sin(aBoat)),
      0.027 * Math.sin(t * 0.91),
    )
    engine.visible = showCore
    engine.rotation.set(0.2 * Math.sin(t * 0.62), t * 0.72, t * 0.32)
    engine.position.set(0, 11.42 + 0.12 * Math.sin(t), -0.23)
    cars.forEach((m, i) => {
      const u = (0.19 + t * 0.014 - (i * 2.87) / rail.getLength() + 1) % 1
      m.position.copy(rail.getPointAt(u))
      const v = rail.getTangentAt(u)
      m.rotation.y = Math.atan2(v.x, v.z) + (i === 3 ? Math.PI : 0)
    })
    birds.forEach((m, i) => {
      const a = t * (0.088 + wind * 0.022) + 0.047 * i + 1.92
      m.position.set(
        Math.cos(a) * (22 + i * 0.34),
        14 + Math.sin(a * 2 + i * 0.55) * 1.38 + Math.sin(t + i) * 0.22,
        Math.sin(a) * 21 - 1.54 * i,
      )
      m.rotation.y = -a
      m.children[0].rotation.z = Math.sin(t * 4.5 + i) * 0.55 - 0.12
      m.children[1].rotation.z = -m.children[0].rotation.z
    })
    fish.forEach((m, i) => {
      const a = t * 0.65 + i * 1.917
      m.position.set(-7 + Math.cos(a) * (1.3 + 0.13 * i), 0.031, 14.4 + Math.sin(a) * (1 + i * 0.08))
      m.rotation.y = -a + 0.2 * Math.sin(t * 5 + i)
    })
    rain.visible = ['rain', 'storm', 'snow'].includes(weather)
    if (rain.visible) {
      const snow = weather === 'snow'
      rain.material.size = snow ? 0.128 : 0.054
      for (let i = 1; i < p.length; i += 3) {
        p[i] -= d * (snow ? 1.8 : 12)
        p[i - 1] += d * wind
        if (p[i] < 0) {
          p[i] = 39
          p[i - 1] = Math.random() * 98 - 49
        }
      }
      rain.geometry.attributes.position.needsUpdate = true
    }
  })
  return <primitive object={parts.g} />
}
export function guide(color: string, i: number) {
  const q = new Kit()
  // Segmented porcelain work suit with shoulder plates, tool pack and a reflective visor.
  q.orb(0, 0.94, 0, 0.258, 0.345, 0.166, white)
  q.orb(0, 0.77, 0, 0.217, 0.15, 0.174, dark)
  q.orb(0, 0.835, 0, 0.24, 0.059, 0.18, color)
  q.box(0, 1.02, -0.189, 0.34, 0.42, 0.184, dark, 2)
  q.box(0, 1.03, -0.29, 0.27, 0.34, 0.049, color)
  q.orb(0, 1.029, 0.136, 0.16, 0.126, 0.051, color)
  q.disc(0, 1.207, 0, 0.192, 0.053, trim, 2, 1, 0.154, 28)
  q.box(0, 1.043, 0.189, 0.089, 0.023, 0.012, light, 3)
  q.box(0, 1.006, 0.189, 0.056, 0.012, 0.012, white, 0)
  q.disc(0, 0.828, 0, 0.227, 0.035, trim, 2, 1, 0.173, 28)
  q.disc(0, 1.248, 0, 0.159, 0.12, dark, 2, 1, 0.139, 22)
  q.orb(0, 1.578, 0, 0.356, 0.334, 0.32, white)
  q.orb(0, 1.566, 0.086, 0.349, 0.263, 0.31, dark, 2)
  q.orb(0, 1.576, 0.138, 0.314, 0.217, 0.293, '#173040', 1)
  q.ring(0, 1.584, 0.233, 0.277, 0.014, color, 0, 0, 0, 0, 0.72)
  q.orb(0, 1.876, 0, 0.105, 0.061, 0.17, color)
  q.bar([0.201, 1.78, -0.054], [0.253, 1.997, -0.099], 0.016, trim, 2)
  q.orb(0.253, 1.997, -0.099, 0.037, 0.037, 0.037, light, 3)
  for (const s of [-1, 1]) {
    q.orb(s * 0.105, 1.58, 0.414, 0.025, 0.052, 0.022, light, 3)
    q.orb(s * 0.34, 1.55, 0, 0.057, 0.13, 0.11, color)
    q.orb(s * 0.391, 1.55, 0, 0.014, 0.069, 0.063, dark)
    q.orb(s * 0.401, 1.55, 0, 0.009, 0.035, 0.033, light, 3)
    q.orb(s * 0.116, 1.577, 0.416, 0.019, 0.045, 0.017, light, 3)
    q.orb(s * 0.174, 1.192, 0.098, 0.032, 0.023, 0.033, trim, 2)
    q.orb(s * 0.281, 1.14, 0, 0.108, 0.12, 0.115, color)
  }
  const g = q.group(false)
  for (const s of [-1, 1]) {
    const leg = new Kit()
    leg.bar([0, 0, 0], [0, -0.52, 0], 0.074, dark)
    leg.orb(0, -0.138, 0, 0.102, 0.18, 0.102, white)
    leg.orb(0, -0.449, 0, 0.091, 0.157, 0.102, pearl)
    leg.orb(0, -0.606, 0.041, 0.111, 0.089, 0.178, dark)
    leg.orb(0, -0.552, 0, 0.098, 0.066, 0.111, color)
    const foot = leg.group(false)
    foot.position.set(s * 0.132, 0.692, 0)
    foot.name = 'leg' + s
    g.add(foot)
    const arm = new Kit()
    arm.bar([0, 0, 0], [s * 0.037, -0.45, 0.1], 0.058, dark)
    arm.orb(s * 0.023, -0.115, 0.007, 0.076, 0.16, 0.089, pearl)
    arm.orb(s * 0.04, -0.335, 0.068, 0.083, 0.136, 0.089, white)
    arm.orb(s * 0.04, -0.49, 0.116, 0.066, 0.092, 0.074, dark)
    const hand = arm.group(false)
    hand.name = 'arm' + s
    hand.position.set(0.29 * s, 1.12, 0)
    g.add(hand)
  }
  return g
}
export function Transfer({
  curve,
  row,
  hit,
}: {
  curve: T.QuadraticBezierCurve3
  row: Row
  hit: () => void
}) {
  const bead = useRef<T.Group>(null)
  const color =
    (
      {
        TOOL_CALL: '#3bc0ff',
        INSPECTION: '#13ffff',
        PLAYBOOK: '#ffca47',
        DEPOT: '#bf77ff',
        PERCEPTION: '#ffb52c',
      } as Row
    )[row.kind] || '#59ffff'
  useFrame(({ clock }) => {
    if (bead.current) bead.current.position.copy(curve.getPoint((clock.elapsedTime * 0.37) % 1))
  })
  return (
    <group
      onClick={(e) => {
        e.stopPropagation()
        hit()
      }}
    >
      <mesh>
        <tubeGeometry args={[curve, 40, 0.026, 7, false]} />
        <meshBasicMaterial color={color} />
      </mesh>
      <mesh>
        <tubeGeometry args={[curve, 40, 0.104, 7, false]} />
        <meshBasicMaterial color={color} transparent opacity={0.22} depthWrite={false} />
      </mesh>
      <group ref={bead}>
        <mesh>
          <octahedronGeometry args={[0.17]} />
          <meshBasicMaterial color="#fff" />
        </mesh>
        <mesh>
          <sphereGeometry args={[0.246, 12, 8]} />
          <meshBasicMaterial color={color} opacity={0.48} transparent />
        </mesh>
      </group>
    </group>
  )
}
