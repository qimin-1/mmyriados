import * as T from 'three'
import { Canvas, useThree, useFrame } from '@react-three/fiber'
import { useEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent as PE } from 'react'
import {
  Plus,
  Minus,
  Maximize,
  Compass,
  RotateCw,
  Eye,
  EyeOff,
  Sun,
  Moon,
  Home,
  ChevronRight,
  MapPinned,
  Orbit,
} from 'lucide-react'
import { Row, stateLabel } from './domain'
import { Basin } from './Basin'
import { guide, Life, Transfer } from './Life'
import { building } from './architecture'
import { island, canals } from './terrain'
import { town } from './store'
import { dismiss } from './atlas'
import { clean, plot, colors, sites, TAU, V, XYZ } from './world'

interface Props {
  page: number
  scan: boolean
  jobs: Row[]
  subject: string
  zones: Row[]
  agents: Row[]
  focus?: string
  select: (z: Row) => void
  person: (a: Row) => void
  open: (k: string) => void
  wind: number
  rest: boolean
  low: boolean
  night: boolean
  cinema: () => void
  toggle: () => void
  edges: Row[]
  season: string
  weather: string
  hour: number
  live: boolean
  historic: boolean
  filter: string
  fail: () => void
}
type Cam = { x: number; y: number; z: number; yaw: number; pitch: number; d: number }
const home = (page = 0): Cam =>
  page
    ? { x: 0, y: 2.4, z: -14, yaw: 0.03, pitch: 0.54, d: 81 }
    : { x: 0, y: 6.52, z: 0, yaw: 0.048, pitch: 0.216, d: 65.6 }
const limit = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n))
const look = (cam: Cam, dx: number, dy: number) => {
  const s = (0.8 * cam.d) / Math.max(innerHeight, 420),
    vx = dx * s,
    vz = (dy * s) / Math.max(0.28, Math.sin(cam.pitch))
  cam.x = limit(cam.x - vx * Math.cos(cam.yaw) - vz * Math.sin(cam.yaw), -88, 88)
  cam.z = limit(cam.z + vx * Math.sin(cam.yaw) - vz * Math.cos(cam.yaw), -89, 92)
}
function forAgent(a: Row, index: number, zones: Row[], agents: Row[]): XYZ {
  const z = zones.find((z) => z.id === a.zoneId)!
  const [x, p, r] = plot(z)
  const group = agents.filter((b) => b.zoneId === a.zoneId)
  const indexAt = group.indexOf(a)
  const angle = 1.36 + (indexAt % 2 ? 1 : -1) * Math.ceil(indexAt / 2) * 0.24
  return [x + Math.cos(angle) * (r - 1.42), 1.09, p + Math.sin(angle) * (r - 1.42)]
}
type Controller = {
  cam: Cam
  goal: Cam
  pick?: (x: number, y: number) => void
  last: string
  moving: boolean
}
function Scene({
  map,
  controller,
  labels,
  azimuth,
}: {
  map: Props
  controller: Controller
  labels: MutableRefObject<HTMLDivElement | null>
  azimuth: MutableRefObject<HTMLButtonElement | null>
}) {
  const { camera, gl, invalidate, size } = useThree()
  const c = camera as T.PerspectiveCamera
  const shape = useMemo(
    () =>
      map.zones.map((z, i) => {
        const xy = plot(z, i - 10)
        return {
          z,
          xy,
          geo: z.empty ? null : building(z.key === 'project' ? z.modelStyle || 'project' : z.key, i),
        }
      }),
    [map.zones.map((z) => [z.id, z.key, z.baySlot, z.modelStyle].join()).join(), map.page],
  )
  const lots = useMemo(
    () => shape.map(({ xy, z }, i) => island(xy[2], map.season, i + 1, !!z.empty)),
    [shape, map.season],
  )
  const roads = useMemo(() => canals(shape, !!map.page), [shape, map.page])
  const staff = useMemo(
    () => map.agents.map((a, i) => ({ a, geo: guide(colors[i % colors.length], i) })),
    [map.agents.map((x) => x.id).join()],
  )
  const hands = useRef(new Map<string, T.Group>())
  const routes = useRef(new Map<string, T.Group>())
  const points = useMemo(
    () => map.agents.map((a, i) => forAgent(a, i, map.zones, map.agents)),
    [shape, map.agents.map((a) => a.id + a.zoneId).join()],
  )
  useEffect(
    () => () => {
      for (const { geo } of shape) if (geo) clean(geo)
    },
    [shape],
  )
  useEffect(() => () => lots.forEach(clean), [lots])
  useEffect(() => () => clean(roads.geo), [roads])
  useEffect(
    () => () => {
      for (const { geo } of staff) clean(geo)
    },
    [staff],
  )
  useEffect(() => {
    gl.shadowMap.type = T.PCFSoftShadowMap
    gl.shadowMap.autoUpdate = false
    gl.shadowMap.needsUpdate = true
    invalidate()
  }, [map.low, map.night, map.season, map.hour, lots])
  useEffect(() => {
    const lost = (e: Event) => {
      e.preventDefault()
      map.fail()
    }
    gl.domElement.addEventListener('webglcontextlost', lost)
    return () => gl.domElement.removeEventListener('webglcontextlost', lost)
  }, [])
  const aim = useRef(new V()),
    cast = useRef(new T.Raycaster())
  controller.pick = (x, y) => {
    const r = cast.current
    r.setFromCamera(new T.Vector2((2 * x) / size.width - 1, 1 - (2 * y) / size.height), c)
    const targets = [
      ...hands.current.values(),
      ...routes.current.values(),
      ...shape.flatMap((s) => (s.geo ? [s.geo] : [])),
    ]
    const first = r.intersectObjects(targets, true)[0]
    let obj: T.Object3D | null = first?.object || null
    while (obj && !obj.userData.route) obj = obj.parent
    if (!obj) {
      const hit = r.ray.intersectPlane(new T.Plane(new V(0, 1, 0), -1.04), new V())
      if (hit) {
        const lot = shape.find(
          ({ z, xy: [x, p, r] }) => z.empty && Math.hypot(hit.x - x, hit.z - p) < r - 1.1,
        )
        if (lot) {
          map.select(lot.z)
          return
        }
      }
      dismiss()
      return
    }
    const id = obj.userData.route
    if (id === map.subject) {
      dismiss()
      return
    }
    const person = map.agents.find((a) => a.id === id)
    if (person) {
      map.person(person)
      return
    }
    const z = map.zones.find((a) => a.id === id)
    if (z) map.select(z)
    else town().go('handover-receipts', map.edges.find((a) => a.id === id)?.taskId ? id : undefined)
  }

  useFrame(({ clock }, dt) => {
    const { cam, goal } = controller
    const f = map.rest ? 1 : 1 - Math.exp(-Math.min(0.45, dt) * 8.9)
    let moving = false
    for (const k of Object.keys(cam) as (keyof Cam)[]) {
      const dist = goal[k] - cam[k]
      if (Math.abs(dist) > 0.00015) {
        cam[k] += dist * f
        moving = true
      } else cam[k] = goal[k]
    }
    if (moving) invalidate()
    controller.moving = moving
    const w = size.width,
      h = size.height,
      portrait = w / h < 1
    const zoom = portrait
      ? map.page
        ? limit((1.04 * h) / w, 1, 2.1)
        : limit((0.58 * h) / w, 1.025, 1.13)
      : 1
    const orbit = cam.d * (portrait ? 1 + (zoom - 1) * limit((cam.d - 34) / 28, 0, 1) : 1)
    const dx = orbit * Math.cos(cam.pitch)
    c.position.set(
      cam.x + dx * Math.sin(cam.yaw),
      cam.y + orbit * Math.sin(cam.pitch),
      cam.z + dx * Math.cos(cam.yaw),
    )
    c.fov = portrait ? 49 : 43
    c.aspect = w / h
    c.lookAt(cam.x, cam.y, cam.z)
    c.updateProjectionMatrix()
    c.updateMatrixWorld()
    if (azimuth.current) azimuth.current.style.setProperty('--yaw', -cam.yaw + 'rad')
    const els = labels.current?.children
    const t = clock.elapsedTime
    const used: number[][] = []
    const assigning = !!map.subject && !!document.querySelector('.dispatching')
    function pin(
      el: HTMLElement | undefined,
      x: number,
      y: number,
      z: number,
      mode: 'label' | 'guide' | 'job',
      rank = 0,
    ) {
      if (!el) return
      const v = aim.current.set(x, y, z).project(c),
        sx = ((1 + v.x) * w) / 2,
        sy = ((1 - v.y) * h) / 2
      const cameraDist = Math.hypot(x - c.position.x, y - c.position.y, z - c.position.z)
      const mini = mode === 'guide'
      let hide =
        v.z > 1 ||
        v.z < 0 ||
        sx < (mini ? 16 : 47) ||
        sx > w - (mini ? 16 : 47) ||
        sy < (portrait ? 78 : 90) ||
        sy > h - (portrait ? 79 : 98)
      const near = cam.d < 30
      if (mode === 'label') {
        if (
          !map.page &&
          w / h < 0.75 &&
          cam.d > 43 &&
          cam.d < 69 &&
          Math.abs(x - cam.x) > 19 &&
          Math.abs(cam.yaw) < 0.13
        )
          hide = true
        if ((map.subject && !assigning) || (!map.page && cameraDist > Math.max(84, orbit * 1.31)))
          hide = true
        if (!map.page && cam.d <= 68 && cameraDist > orbit + 18 && !near) hide = true
        if (used.some((p) => Math.abs(p[0] - sx) < 112 && Math.abs(p[1] - sy) < 55)) hide = true
        if (!hide) used.push([sx, sy])
      }
      if (mode === 'guide' && (cameraDist > orbit + 18 || map.subject === el.dataset.id)) hide = true
      if (mode === 'job' && !map.scan && map.filter === 'all') hide = true
      if (hide) {
        if (el.style.display !== 'none') el.style.display = 'none'
        return
      }
      if (el.style.display === 'none') el.style.display = ''
      el.style.left = sx.toFixed(1) + 'px'
      el.style.top = sy.toFixed(1) + 'px'
      if (mini) el.style.setProperty('--unit', limit((h / (cameraDist * 0.78)) * 1.12, 20, 92) + 'px')
    }
    shape.forEach(({ z, xy: [x, p, r, height] }, i) => {
      const py = 1.13
      pin(els?.[i] as HTMLElement, x, py, p + (z.empty ? 0 : r * 1.145), 'label', i)
    })
    staff.forEach(({ a }, i) => {
      const g = hands.current.get(a.id)
      if (!g) return
      const [x, y, z] = points[i],
        target = new V(x, y, z)
      if (!g.userData.started) {
        g.position.copy(target)
        g.userData.started = true
      }
      const d = g.position.distanceTo(target),
        walking = d > 0.08 && !map.rest && map.live
      const active = map.live && map.agents[i]?.state === 'RUNNING',
        step = t * 7.2 + i
      if (walking) {
        g.position.lerp(target, Math.min(1, (Math.min(dt, 0.15) * 6) / d))
        g.rotation.y = Math.atan2(x - g.position.x, z - g.position.z)
        if (d > 4) g.position.y = y + Math.min(2.3, d * 0.25)
      } else {
        g.position.copy(target)
        g.rotation.y = 0.14 + (i % 3) * 0.16 - 0.28 + (active ? Math.sin(t * 1.32 + i) * 0.18 : 0)
      }
      const phase = walking ? Math.sin(step) : 0
      for (const s of [-1, 1]) {
        g.getObjectByName('leg' + s)!.rotation.x = phase * s * 0.53
        g.getObjectByName('arm' + s)!.rotation.x =
          -phase * s * 0.57 + (active && s > 0 ? -0.84 + 0.3 * Math.sin(t * 2.8) : -0.12)
      }
      if (active) g.position.y += 0.02 * Math.sin(t * 2 + i)
      pin(els?.[i + shape.length] as HTMLElement, g.position.x, g.position.y + 1.12, g.position.z, 'guide')
    })
    map.jobs.forEach((r, i) => {
      const s = shape.find((x) => x.z.id === r.zoneId)
      if (s)
        pin(
          els?.[i + staff.length + shape.length] as HTMLElement,
          s.xy[0],
          map.scan ? 5 : 3,
          s.xy[1] + s.xy[2] * 0.53,
          'job',
        )
    })
  })
  const dark = map.night
  return (
    <>
      <color attach="background" args={[dark ? '#6f83bc' : '#dff4fc']} />
      <fog
        attach="fog"
        args={[
          dark ? '#707ea8' : '#d7edf7',
          map.weather === 'fog' ? 10 : 40,
          map.weather === 'fog' ? 98 : 258,
        ]}
      />
      <hemisphereLight
        args={[dark ? '#b8cfff' : '#fffaff', dark ? '#7287d2' : '#a4c2cc', dark ? 0.99 : 1.57]}
      />
      <directionalLight
        position={[-41 * Math.cos((map.hour - 10) * 0.2), 56, 24]}
        color={dark ? '#d1e3ff' : '#fff0d9'}
        intensity={dark ? 1.15 : map.weather === 'clear' ? 2.57 : 1.74}
        castShadow={!map.low}
        shadow-mapSize={[2048, 2048]}
        shadow-camera-left={-51}
        shadow-camera-right={51}
        shadow-camera-top={42}
        shadow-camera-bottom={-42}
        shadow-camera-far={174}
        shadow-normalBias={0.025}
        shadow-bias={-0.00014}
      />
      <Basin night={dark} low={map.low} weather={map.weather} wind={map.wind} rest={map.rest} />
      <primitive object={roads.geo} />
      <Life
        rail={roads.rail}
        wind={map.wind}
        weather={map.weather}
        slow={map.low}
        rest={map.rest}
        showCore={shape.some((s) => s.z.key === 'citadel')}
      />
      {shape.map(({ z, xy: [x, p, r], geo }, i) => {
        if (geo) geo.userData.route = z.id
        const highlight = map.subject === z.id || (map.scan && map.jobs.some((j) => j.zoneId === z.id))
        return (
          <group key={z.id} position={[x, 0, p]}>
            <primitive object={lots[i]} />
            {geo && (
              <primitive
                object={geo}
                position-y={1.06}
                rotation-y={
                  z.key === 'citadel'
                    ? -0.19
                    : z.key === 'perception'
                      ? -0.26
                      : z.key === 'library'
                        ? 0.39
                        : 0.18
                }
              />
            )}
            {(highlight || z.empty) && (
              <mesh position-y={1.131} rotation-x={-Math.PI / 2}>
                <ringGeometry args={[r - 1.85, r - 1.75, 96]} />
                <meshBasicMaterial color={z.empty ? '#d4ffe8' : '#24ecff'} />
              </mesh>
            )}
            {map.scan && highlight && (
              <mesh position-y={2}>
                <cylinderGeometry args={[r - 0.75, r - 1.8, 3.1, 64, 1, true]} />
                <meshBasicMaterial color="#10e9ee" transparent opacity={0.15} depthWrite={false} />
              </mesh>
            )}
          </group>
        )
      })}
      {staff.map(({ a, geo }, i) => (
        <group
          key={a.id}
          ref={(el) => {
            if (el) {
              hands.current.set(a.id, el)
              el.userData.route = a.id
            } else hands.current.delete(a.id)
          }}
          scale={1.15}
        >
          <primitive object={geo} />
          <mesh rotation-x={-Math.PI / 2} position-y={0.035}>
            <circleGeometry args={[0.38, 26]} />
            <meshBasicMaterial transparent color="#1c4245" opacity={0.24} depthWrite={false} />
          </mesh>
          <mesh rotation-x={-Math.PI / 2} position-y={0.05}>
            <ringGeometry args={[0.455, 0.49, 48]} />
            <meshBasicMaterial color={map.subject === a.id ? '#30f3ff' : '#8efefa'} />
          </mesh>
        </group>
      ))}
      {map.edges.map((r) => {
        const a = shape.find((s) => s.z.id === r.upstream)?.xy,
          b = shape.find((s) => s.z.id === r.downstream)?.xy
        if (!a || !b || a === b) return null
        const h = limit(0.38 * Math.hypot(a[0] - b[0], a[1] - b[1]), 4.5, 18)
        const curve = new T.QuadraticBezierCurve3(
          new V(a[0], 3, a[1] + a[2] * 0.54),
          new V((a[0] + b[0]) / 2, 2 + h, (a[1] + b[1]) / 2 + 4),
          new V(b[0], 3, b[1] + b[2] * 0.54),
        )
        return (
          <group
            key={r.id}
            ref={(el) => {
              if (el) routes.current.set(r.id, el)
              else routes.current.delete(r.id)
            }}
            userData={{ route: r.id }}
          >
            <Transfer curve={curve} row={r} hit={() => {}} />
          </group>
        )
      })}
    </>
  )
}

export function TownMap(props: Props) {
  const [show, tags] = useState(true),
    labels = useRef<HTMLDivElement>(null),
    azimuth = useRef<HTMLButtonElement>(null)
  const ctr = useRef<Controller>({
    cam: home(props.page),
    goal: home(props.page),
    last: '',
    moving: false,
  }).current
  const inv = useRef<() => void>(() => {})
  const fingers = useRef(new Map<number, { x: number; y: number; ox: number; oy: number }>()).current
  const drag = useRef(false),
    lastPage = useRef(props.page)
  function wake() {
    inv.current()
  }
  function release() {
    if (town().selected || town().screen.length || town().focus) {
      ctr.goal = { ...ctr.cam }
      dismiss()
    }
  }
  const goHome = () => {
    dismiss()
    ctr.goal = home(props.page)
    wake()
  }
  function zoom(v: number) {
    release()
    ctr.goal.d = limit(ctr.goal.d * v, 4.2, 155)
    wake()
  }
  function rotate(x: number, y = 0) {
    release()
    ctr.goal.yaw += x
    ctr.goal.pitch = limit(ctr.goal.pitch + y, 0.038, 1.38)
    wake()
  }
  function pan(dx: number, dy: number) {
    release()
    look(ctr.goal, dx, dy)
    wake()
  }
  const who = props.agents.find((a) => a.id === props.subject)
  useEffect(() => {
    const pageChanged = lastPage.current !== props.page
    lastPage.current = props.page
    if (pageChanged) {
      ctr.goal = home(props.page)
      ctr.cam = { ...ctr.goal, d: ctr.goal.d * 1.24 }
      wake()
    }
    if (!props.subject) {
      if (props.focus === 'home') {
        ctr.goal = home(props.page)
        wake()
      }
      return
    }
    const z = props.zones.find((z) => z.id === (who?.zoneId || props.subject))
    if (!z) return
    const [x, p, r, h] = plot(z)
    const aim = who ? forAgent(who, props.agents.indexOf(who), props.zones, props.agents) : [x, 1.14, p]
    const nearest = ctr.cam.yaw - ((((ctr.cam.yaw + Math.PI) % TAU) + TAU) % TAU) + Math.PI
    ctr.goal = {
      x: aim[0],
      z: aim[2],
      y: who ? 2.13 : h * 0.51 + 1.03,
      d: who ? 6.75 : Math.max(22, Math.max(h * 2.18, r * 2.9)),
      yaw: nearest + (who ? 0.08 : z.key === 'library' ? 0.29 : -0.18),
      pitch: who ? 0.236 : 0.27,
    }
    wake()
  }, [props.focus, props.subject, props.page, who?.zoneId])
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        (e.target as HTMLElement).matches('input,select,textarea') ||
        document.querySelector('.stopLayer')
      )
        return
      const keyMap: Row = { w: 'ArrowUp', s: 'ArrowDown', a: 'ArrowLeft', d: 'ArrowRight' }
      const actions: Row = {
        ArrowLeft: () => pan(79, 0),
        ArrowRight: () => pan(-79, 0),
        ArrowUp: () => pan(0, 69),
        ArrowDown: () => pan(0, -69),
        Home: goHome,
        '+': () => zoom(0.83),
        '-': () => zoom(1.18),
        q: () => rotate(-0.14),
        e: () => rotate(0.14),
      }
      if (actions[keyMap[e.key] || e.key]) {
        e.preventDefault()
        actions[keyMap[e.key] || e.key]()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const gap = () => {
    const [a, b] = [...fingers.values()]
    return Math.hypot(a.x - b.x, a.y - b.y)
  }
  const angle = () => {
    const [a, b] = [...fingers.values()]
    return Math.atan2(a.y - b.y, a.x - b.x)
  }
  function up(e: PE<HTMLDivElement>) {
    if (!fingers.has(e.pointerId)) return
    fingers.delete(e.pointerId)
    if (drag.current || e.button !== 0 || fingers.size) return
    if ((e.target as Element).closest('button')) return
    if (town().screen.length) {
      dismiss()
      return
    }
    ctr.pick?.(e.clientX, e.clientY)
  }
  return (
    <>
      <div
        className="worldInput"
        onWheel={(e) => {
          zoom(Math.exp(limit(e.deltaY * 0.0013, -0.55, 0.55)))
        }}
        onPointerDown={(e) => {
          if (!fingers.size) drag.current = false
          fingers.set(e.pointerId, { x: e.clientX, y: e.clientY, ox: e.clientX, oy: e.clientY })
          ;(e.target as Element).setPointerCapture(e.pointerId)
          if (fingers.size > 1) {
            drag.current = true
            release()
          }
        }}
        onContextMenu={(e) => e.preventDefault()}
        onPointerMove={(e) => {
          const f = fingers.get(e.pointerId)
          if (!f) return
          if (!drag.current && Math.hypot(e.clientX - f.ox, e.clientY - f.oy) < 5) return
          const old = fingers.size === 2 ? gap() : 0,
            yaw = fingers.size === 2 ? angle() : 0,
            dx = e.clientX - f.x,
            dy = e.clientY - f.y
          f.x = e.clientX
          f.y = e.clientY
          if (!drag.current) {
            release()
            drag.current = true
          }
          if (old > 0) {
            zoom(old / Math.max(1, gap()))
            const a = angle() - yaw
            rotate(Math.atan2(Math.sin(a), Math.cos(a)))
            return
          }
          if (e.buttons === 2 || e.shiftKey) rotate(dx * 0.006, -dy * 0.005)
          else pan(dx, dy)
        }}
        onClickCapture={(e) => {
          if (drag.current && e.detail !== 0) {
            e.stopPropagation()
            e.preventDefault()
          }
        }}
        onPointerUp={up}
        onPointerCancel={(e) => fingers.delete(e.pointerId)}
        onLostPointerCapture={(e) => fingers.delete(e.pointerId)}
      >
        <div className="ground">
          <Canvas
            camera={{ near: 0.12, far: 640, fov: 43 }}
            dpr={[1, props.low ? 1 : 1.6]}
            shadows={!props.low}
            onCreated={(s) => {
              inv.current = s.invalidate
            }}
            gl={{ antialias: true, alpha: false, powerPreference: 'high-performance' }}
            frameloop="demand"
          >
            <Scene map={props} labels={labels} controller={ctr} azimuth={azimuth} />
          </Canvas>
        </div>
        <div className="tint" />
        <div className={'labels ' + (!show ? 'hideAll' : '')} ref={labels}>
          {props.zones.map((z) => (
            <button
              key={z.id}
              className={
                'placard ' + (z.key === 'citadel' ? 'mainSign ' : '') + (z.empty ? 'emptyLot' : '')
              }
              title={z.desc || z.title}
              onClick={() => props.select(z)}
            >
              <i className={z.empty ? 'lot' : props.jobs.some((j) => j.zoneId === z.id) ? 'active' : ''} />
              {z.empty ? '＋ ' : ''}
              {z.title}
            </button>
          ))}
          {props.agents.map((a) => (
            <button
              className="citizen"
              key={a.id}
              data-id={a.id}
              title={a.title + ' · ' + a.role}
              onClick={() => props.person(a)}
            >
              <span>{a.title}</span>
            </button>
          ))}
          {props.jobs.map((r) => (
            <button
              key={r.id}
              className={'beacon ' + (r.state === 'RUNNING' ? 'running' : '')}
              title={r.title}
              onClick={() => town().go(r.resource || 'tasks', r.id)}
            >
              <i />
              {props.scan ? (
                <span className="codeTag" key={r.stage || r.state}>
                  <b>
                    {props.agents.find((a) => a.id === r.agentId)?.title || 'SYS'}{' '}
                    <strong>· {stateLabel(r.state)}</strong>
                  </b>
                  <code>
                    ❯{' '}
                    {r.stage ||
                      String(r.capability || r.resource || 'task') + '.' + String(r.state).toLowerCase()}
                  </code>
                  <small>{r.title}</small>
                </span>
              ) : (
                stateLabel(r.state)
              )}
              <em />
            </button>
          ))}
        </div>
      </div>
      <aside className="tools">
        <button title="回到全镇" onClick={goHome}>
          <Home />
        </button>
        <button title="旋转视角" onClick={() => rotate(Math.PI / 4)}>
          <RotateCw />
        </button>
        <button
          title="俯瞰或平视"
          onClick={() => {
            release()
            ctr.goal.pitch = ctr.goal.pitch > 0.7 ? 0.21 : 0.99
            wake()
          }}
        >
          <Orbit />
        </button>
        <button title="显示或隐藏名称" onClick={() => tags(!show)}>
          {show ? <Eye /> : <EyeOff />}
        </button>
        <button title="沉浸漫游 · H" onClick={props.cinema}>
          <Maximize />
        </button>
        <button title="昼夜主题" onClick={props.toggle}>
          {props.night ? <Sun /> : <Moon />}
        </button>
      </aside>
      <div className="orientation">
        <button
          ref={azimuth}
          className="compass"
          title="朝向北方"
          onClick={() => {
            release()
            ctr.goal.yaw = Math.round(ctr.cam.yaw / TAU) * TAU
            wake()
          }}
        >
          <span>N</span>
          <i />
        </button>
        <button title="放大" onClick={() => zoom(0.8)}>
          <Plus />
        </button>
        <button title="缩小" onClick={() => zoom(1.25)}>
          <Minus />
        </button>
      </div>
    </>
  )
}
