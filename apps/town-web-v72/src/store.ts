import { create } from 'zustand'
import { demo, now, config, Row, RecordsByTab, titles, groups, uid, zones, legacy } from './domain'
import { fixtures } from './fixtures'
export type Page = { group: string; tab: string; id?: string; chat?: string }
const baseDemo = demo ? fixtures() : {}
function read(key: string) {
  try {
    return JSON.parse(localStorage.getItem('yunqiBay:' + key) || 'null')
  } catch {
    return null
  }
}
export function save(key: string, val: any) {
  try {
    localStorage.setItem('yunqiBay:' + key, JSON.stringify(val))
  } catch {}
}
const start = demo ? read('sandbox') : null
const logs = demo
  ? [
      '[EDGE]    snapshot.recv   02 / 03',
      '[ROUTE]   perception  →  citadel',
      '[TASK]    inspect.device   WAIT',
      '[LEASE]   archive.sync    ✓ ACK',
      '[WATCH]   next_check     10:00',
    ]
  : []
interface State {
  data: RecordsByTab
  screen: Page[]
  focus: string
  selected: string
  paused: boolean
  connected: boolean
  pref: Row
  sync: string
  logs: string[]
  note: string
  weather: Row
  missing: Row
  health: Row
  errors: Row
  set: (r: Partial<State>) => void
  open: (group: string, tab?: string, id?: string, chat?: string) => void
  back: () => void
  close: () => void
  go: (tab: string, id?: string) => void
  record: (s: string) => void
  update: (k: string, rows: Row[]) => void
  toast: (s: string) => void
  prefs: (r: Row) => void
}
let noteTimer = 0
export const groupFor = (tab: string) => Object.keys(groups).find((k) => groups[k].includes(tab)) || 'prefs'
export const useTown = create<State>((set, get) => ({
  data: start?.data || baseDemo,
  screen: [],
  focus: '',
  selected: '',
  connected: demo,
  paused: start?.paused || false,
  logs,
  sync: demo ? now() : '—',
  note: '',
  weather: demo
    ? { weather: 'clear', source: '演示气象站', temperatureC: 23, wind: 0.34, humidity: 63 }
    : {},
  health: {},
  missing: {},
  errors: {},
  pref: {
    quality: '完整',
    theme: demo ? 'day' : 'auto',
    weather: 'auto',
    season: demo ? 'summer' : 'auto',
    terminal: true,
    muted: true,
    ...read('prefs'),
  },
  set: (r) => {
    set(r)
    if (demo && (r.data || r.paused !== undefined))
      save('sandbox', { data: get().data, paused: get().paused })
  },
  open: (group, tab, id, chat) =>
    set((s) => ({
      selected: '',
      screen: [...s.screen.slice(-12), { group, tab: tab || groups[group]?.[0] || group, id, chat }],
    })),
  go: (tab, id) => get().open(groupFor(tab), tab, id),
  back: () => set((s) => ({ screen: s.screen.slice(0, -1) })),
  close: () => set({ screen: [], selected: '' }),
  record: (m) => set((s) => ({ logs: [...s.logs.slice(-79), m] })),
  update: (k, rows) => get().set({ data: { ...get().data, [k]: rows } }),
  prefs: (r) => {
    const pref = { ...get().pref, ...r }
    save('prefs', pref)
    set({ pref })
  },
  toast: (s) => {
    set({ note: s })
    clearTimeout(noteTimer)
    noteTimer = window.setTimeout(() => set({ note: '' }), 3700)
  },
}))
export const town = useTown.getState
export const weathers: Row = {
  clear: '晴',
  cloudy: '多云',
  overcast: '阴',
  fog: '雾',
  rain: '雨',
  storm: '雷雨',
  snow: '雪',
}
export const seasons: Row = { spring: '春', summer: '夏', autumn: '秋', winter: '冬' }
export const getSky = ({ pref, weather }: Pick<State, 'pref' | 'weather'>) => {
  const date = new Date(
    new Date().toLocaleString('en-US', { timeZone: config.timezone || 'Asia/Shanghai' }),
  )
  const hour = pref.theme === 'auto' ? date.getHours() : pref.theme === 'night' ? 22 : 10
  const time = Date.parse(weather.observedAt)
  const isOld =
    !!weather.weather &&
    !demo &&
    (!Number.isFinite(time) || Date.now() - time > 3600000 || time - Date.now() > 300000)
  const sun = (v: string) => {
    const d = new Date(v)
    return Number.isFinite(d.getTime()) ? d.getTime() : NaN
  }
  const sunrise = sun(weather.sunrise),
    sunset = sun(weather.sunset),
    ts = Date.now()
  const night =
    pref.theme === 'auto' && !isOld && sunset > sunrise && Math.abs(sunrise - ts) < 86400000
      ? ts < sunrise || ts > sunset
      : hour >= 19 || hour < 6
  return {
    hour,
    night,
    weather: pref.weather === 'auto' ? (!isOld && weather.weather) || 'clear' : pref.weather,
    season:
      pref.season === 'auto'
        ? ['winter', 'spring', 'summer', 'autumn'][Math.floor(((date.getMonth() + 1) % 12) / 3)]
        : pref.season,
    isOld,
  }
}
