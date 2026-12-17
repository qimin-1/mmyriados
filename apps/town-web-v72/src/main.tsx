import { useAtlas, layout, sail } from './atlas'
import { reviveDemo } from './actions'
import { ContextBridge } from './ContextBridge'
import { createRoot } from 'react-dom/client'
import { Component, ReactNode, useEffect, useState, useRef } from 'react'
import {
  Activity,
  LayoutGrid,
  ScanLine,
  SlidersHorizontal,
  ArrowUpRight,
  CircleDot,
  PanelsTopLeft,
  ChartSpline,
  Landmark,
  RadioTower,
  Boxes,
  Command as CommandIcon,
  ArrowRight,
  Bell,
  BotMessageSquare,
  Box,
  ChartNoAxesCombined,
  Check,
  ChevronRight,
  CirclePause,
  ClipboardList,
  Cloud,
  Compass,
  Cpu,
  Crosshair,
  Eye,
  FileClock,
  Focus,
  Gauge,
  Globe2,
  Home,
  HousePlus,
  Layers,
  Leaf,
  ListChecks,
  LocateFixed,
  Map as MapIcon,
  Maximize,
  MessageCircle,
  MessageSquare,
  Moon,
  Network,
  Orbit,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Search,
  Settings2,
  Settings,
  ShieldCheck,
  Snowflake,
  Square,
  SquareTerminal,
  Sun,
  Sunrise,
  Target,
  Terminal,
  UserRound,
  Users,
  UsersRound,
  Volume2,
  VolumeX,
  Wind,
  X,
  Zap,
  CloudRain,
} from 'lucide-react'
import { TownMap } from './Map'
import { useTown, town, getSky, seasons, weathers } from './store'
import {
  active,
  config,
  demo,
  legacy,
  demoModes,
  now,
  pending,
  Row,
  short,
  stateLabel,
  zoneName,
  zones,
  groups,
  titles,
} from './domain'
import { Portrait } from './Art'
import { Panel, Quick, ConfirmStop } from './Panel'
import { Login } from './Forms'
import { connect } from './transport'
import './style.css'
import './Hud.css'
class Boundary extends Component<{ children: ReactNode; fail: () => void }, { failed: boolean }> {
  state = { failed: false }
  componentDidCatch() {
    this.props.fail()
    this.setState({ failed: true })
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}
function Brand() {
  return (
    <svg width="45" height="45" viewBox="0 0 48 48" aria-hidden="true">
      <defs>
        <linearGradient id="mark" x1=".28" y1="0" x2=".82" y2="1">
          <stop stopColor="#008090" />
          <stop offset=".58" stopColor="#0e7791" />
          <stop offset="1" stopColor="#05405d" />
        </linearGradient>
      </defs>
      <path d="M3 34Q10 7 27 3Q22 10 19 25Z" fill="url(#mark)" />
      <path d="M12 36 31 10Q33 20 45 31Q30 25 12 36Z" fill="url(#mark)" />
      <path d="M4 40Q21 31 46 35Q30 36 22 43Z" fill="#0a93a3" />
    </svg>
  )
}
function AirOrb() {
  return (
    <svg width="36" height="36" viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="1.5">
      {[0, 60, 120].map((a) => (
        <ellipse key={a} cx="20" cy="20" rx="16" ry="7.6" transform={'rotate(' + a + ' 20 20)'} />
      ))}
      <circle cx="20" cy="20" r="2.6" fill="white" />
    </svg>
  )
}
function TerminalHUD() {
  const { logs, paused, pref, open, connected, prefs } = useTown()
  const [idx, tick] = useState(0)
  useEffect(() => {
    if (!demo || !connected || paused || pref.quality === '低动态') return
    const t = setInterval(() => {
      if (!document.hidden) {
        tick((a) => a + 1)
        town().record(
          [
            '[SENSE]   edge.listen     02 / 03',
            '[AGENT]   sentinel      →  hub',
            '[WAIT]    gateway.sync    PING',
            '[QUEUE]   reports         HOLD',
            '[CORE]    heartbeat       OK',
          ][Math.floor(Date.now() / 2300) % 5],
        )
      }
    }, 2300)
    return () => clearInterval(t)
  }, [connected, paused, pref.quality])
  return (
    <div className={'console ' + (pref.terminal ? '' : 'micro')}>
      <div className="terminalHead">
        <button onClick={() => open('stream')} title="打开事件流">
          <SquareTerminal size={16} />
          <b>运行流</b>
          <em>LIVE</em>
        </button>
        <button
          className="scanToggle"
          aria-pressed={!!pref.scan}
          onClick={() => prefs({ scan: !pref.scan })}
          title="在建筑上显示运行代码"
        >
          <Radio size={13} />
          {pref.scan ? '退出' : '透视'}
        </button>
        <button onClick={() => prefs({ terminal: !pref.terminal })} title="收起或展开运行流">
          {pref.terminal ? '−' : '+'}
        </button>
      </div>
      {pref.terminal && (
        <button className="logbody" onClick={() => open('stream')}>
          {!connected
            ? '连接中断 · 等待快照'
            : paused
              ? '[STOP]   TOWN HALTED'
              : logs.length === 0
                ? '暂无事件 · 保持监听'
                : logs
                    .slice(-4)
                    .map((s, i) => <span key={logs.length + '-' + idx + '-' + i + '-' + s}>{s}</span>)}
          <i />
        </button>
      )}
    </div>
  )
}
function App() {
  const state = useTown(),
    {
      data,
      health,
      screen,
      selected,
      focus,
      connected,
      paused,
      pref,
      prefs,
      open,
      go,
      back,
      close,
      set,
      note,
      weather,
      sync,
    } = state
  const [immersive, cinema] = useState(false)
  const [layer, layerSwitch] = useState('all')
  const [time, clock] = useState(now()),
    [fail, dead] = useState(false),
    [confirm, stop] = useState(false)
  const sky = getSky(state)
  const shown = data.zones || [],
    staff = data.agents || [],
    q = data.quota?.[0] || {},
    online = staff.filter((x) => x.state !== 'OFFLINE'),
    decisions = [...(data['decision-items'] || []), ...(data.approvals || [])].filter(pending).length
  const live = connected && !paused && pref.quality !== '低动态'
  const select = (z: Row) => {
    if (z.empty) {
      open('extension', 'extension', z.district + '/' + z.baySlot)
      return
    }
    set({ selected: z.id, focus: z.id, screen: [] })
  }
  const person = (a: Row) => {
    set({ selected: a.id, focus: a.zoneId, screen: [] })
  }
  const chat = () =>
    open('team', 'agents', undefined, staff.find((a) => a.id === 'mayor')?.id || staff[0]?.id)
  useEffect(() => {
    let t = setInterval(() => clock(now()), 5000)
    const off = connect()
    reviveDemo()
    let ctx: AudioContext | undefined
    function sound() {
      if (town().pref.muted || !window.AudioContext) return
      ctx ??= new AudioContext()
      const osc = ctx.createOscillator(),
        amp = ctx.createGain(),
        at = ctx.currentTime
      osc.frequency.setValueAtTime(720, at)
      osc.frequency.exponentialRampToValueAtTime(980, at + 0.06)
      amp.gain.setValueAtTime(0.032, at)
      amp.gain.exponentialRampToValueAtTime(0.0001, at + 0.115)
      osc.connect(amp).connect(ctx.destination)
      osc.start()
      osc.stop(at + 0.12)
    }
    window.addEventListener('click', sound)
    function key(e: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return
      if (e.key === 'Escape') {
        if (document.querySelector('.stopLayer')) stop(false)
        else if (town().screen.length) back()
        else if (town().selected) set({ selected: '', focus: '' })
        else cinema(false)
      }
      if (
        (e.target as HTMLElement).matches('input,textarea,select') ||
        town().screen.length ||
        document.querySelector('.stopLayer')
      )
        return
      const d: Record<string, () => void> = {
        h: () => cinema((v) => !v),
        H: () => cinema((v) => !v),
        '/': () => open('map'),
        '1': () => open('plan'),
        '2': () => open('team'),
        '3': () => open('inbox'),
        '4': () => open('stats'),
        '5': () => open('map'),
        ' ': () => open('team', 'agents', undefined, town().data.agents?.[0]?.id),
      }
      if (
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        d[e.key] &&
        !(e.key === ' ' && e.target instanceof HTMLButtonElement)
      ) {
        e.preventDefault()
        d[e.key]()
      }
    }
    window.addEventListener('keydown', key)
    return () => {
      clearInterval(t)
      off()
      window.removeEventListener('click', sound)
      void ctx?.close()
      window.removeEventListener('keydown', key)
    }
  }, [])
  const Icon =
    sky.weather === 'snow'
      ? Snowflake
      : sky.weather === 'rain' || sky.weather === 'storm'
        ? CloudRain
        : sky.weather === 'clear'
          ? sky.night
            ? Moon
            : Sun
          : Cloud
  const dock = [
    ['plan', '工作', ListChecks],
    ['team', '镇民', UsersRound],
    ['inbox', '待办', Bell],
    ['stats', '战报', ChartNoAxesCombined],
    ['map', '地图', MapIcon],
  ] as const
  const chosen = shown.find((z) => z.id === selected),
    employee = staff.find((a) => a.id === selected)
  const history = screen.at(-1)?.tab === 'replay'
  const book = layout(history ? state.missing.zones || [] : shown)
  const preferred = useAtlas((s) => s.page)
  const destination = book.lookup.get(employee?.zoneId || selected)
  const page = history ? 0 : (destination?.page ?? Math.min(preferred, book.pages.length))
  const current = page ? book.pages[page - 1] : book.core
  const locals = (history ? state.missing.agents || [] : staff).filter(
    (a: Row) => a.state !== 'OFFLINE' && current.some((z) => z.id === a.zoneId),
  )
  useEffect(() => {
    if (destination && preferred !== page) useAtlas.getState().set(page)
  }, [page, selected])
  // No WebGL canvas before the session question is answered: the gate renders
  // either an empty shell while boot() runs or the login form it settled on.
  if (!demo && !health.checked && !health.login) return <main className="loginScreen" />
  if (health.login)
    return (
      <main className="loginScreen">
        <section className="glass loginCard">
          <div className="loginBrand">
            <Brand />
            <span>
              {config.townName || '云栖镇'}
              <small>AI TOWN OS</small>
            </span>
          </div>
          <Login />
        </section>
      </main>
    )
  const jobSource =
    layer === 'needs'
      ? [...(data.approvals || []), ...(data['decision-items'] || [])].filter(pending).map(
          (r): Row => ({
            ...r,
            zoneId: r.zoneId || shown.find((z) => z.key === 'citadel')?.id,
            resource: r.actionHash ? 'approvals' : 'decision-items',
          }),
        )
      : layer === 'blocked'
        ? [...(data.incidents || []), ...(data.tasks || [])]
            .filter((r) => /BLOCKED|WAITING|FAILED|MISSING|SUSPENDED/.test(r.state))
            .map((r): Row => ({ ...r, resource: data.incidents?.includes(r) ? 'incidents' : 'tasks' }))
        : layer === 'today'
          ? (data.tasks || []).filter((r) =>
              demo
                ? !!r.time
                : new Date(r.updatedAt || r.createdAt).toDateString() === new Date().toDateString(),
            )
          : data.tasks || []
  const jobs = jobSource
    .filter(
      (r, i, all) =>
        r.zoneId &&
        current.some((z) => z.id === r.zoneId) &&
        (layer !== 'all' || ['QUEUED', 'RUNNING', 'BLOCKED', 'WAITING'].includes(r.state)) &&
        all.findIndex((x) => x.zoneId === r.zoneId && (layer !== 'all' || active(x))) === i,
    )
    .slice(0, 5)
  const busy = screen.length > 0 || health.login
  return (
    <main
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !health.login) set({ screen: [], focus: '', selected: '' })
      }}
      className={
        (immersive && !busy ? 'immersive ' : '') +
        (busy ? 'busy ' : '') +
        (pref.scan ? 'scanning ' : '') +
        (selected && !busy ? 'targeting ' : '') +
        (sky.night ? 'night ' : '') +
        (pref.quality === '低动态' ? 'still ' : '') +
        (pref.quality === '清爽' ? 'clean' : '')
      }
    >
      {!fail ? (
        <Boundary fail={() => dead(true)}>
          <TownMap
            scan={!!pref.scan && !history && !busy && !selected && live}
            jobs={live && !history && pref.quality !== '清爽' ? jobs : []}
            subject={selected}
            zones={current}
            page={page}
            agents={locals}
            focus={focus}
            select={history ? () => {} : select}
            person={history ? () => {} : person}
            open={(k) => go(k)}
            wind={sky.isOld ? 0.24 : (weather.wind ?? 0.24)}
            rest={pref.quality === '低动态'}
            low={pref.quality === '省电'}
            cinema={() => cinema(true)}
            toggle={() => prefs({ theme: sky.night ? 'day' : 'night' })}
            edges={
              !live || history
                ? []
                : demo
                  ? (data['handover-receipts'] || []).filter((x) => x.state === 'RECEIVED')
                  : data.orbs || []
            }
            historic={history}
            filter={layer}
            live={live}
            {...sky}
            fail={() => dead(true)}
          />
        </Boundary>
      ) : (
        <div className="rescue">
          <h2>图形连接已中断</h2>
          <p>仍可查看任务、审批和备份，恢复画面不会重发指令。</p>
          <button className="primary" onClick={() => dead(false)}>
            重建场景
          </button>{' '}
          <button className="action" onClick={() => go('backups')}>
            备份与恢复
          </button>
        </div>
      )}
      {immersive && !busy && (
        <button className="restoreHUD glass" onClick={() => cinema(false)} title="恢复操作界面">
          <Eye size={16} /> 显示界面
        </button>
      )}
      <header>
        <div className="identity">
          <button className="brand" title="返回主城" onClick={() => sail(0)}>
            <Brand />
            <span>
              {config.townName || '云栖镇'}
              <small>AI TOWN OS</small>
            </span>
          </button>
          <button className="signal" title="镇长简报与运行状态" onClick={() => go('brief')}>
            <i className={connected && !paused ? 'ok' : ''} />
            {history
              ? '只读回放'
              : paused
                ? '已急停'
                : demo
                  ? '本地演示'
                  : connected
                    ? '同步 ' + sync
                    : '未连接'}
          </button>
        </div>
        <div className="districts">
          <button className={!page ? 'here' : ''} title="主城总览" onClick={() => sail(0)}>
            主城
          </button>
          <span />
          <button
            title="进入扩展群岛"
            className={page ? 'here' : ''}
            onClick={() => {
              if (page) open('extension')
              else sail(1)
            }}
          >
            {page ? '扩展岛 ' + String(page).padStart(2, '0') : '扩展群岛'}
          </button>
          <button className="atlasBtn" title="项目与地块" onClick={() => open('extension')}>
            <LayoutGrid size={16} />
          </button>
        </div>
        <div className="headActions">
          <button className="weather" title="时间、气象与季节" onClick={() => open('sky')}>
            <Icon size={19} />
            <span>
              {pref.weather === 'auto' && (!weather.weather || sky.isOld)
                ? '实景待接'
                : weathers[sky.weather]}
              {pref.weather === 'auto' && !sky.isOld && weather.temperatureC != null
                ? ' ' + weather.temperatureC + '°'
                : ''}
            </span>
            <b>{time}</b>
          </button>
          <div className="utilities">
            <button title="全镇搜索 /" onClick={() => open('map')}>
              <Search />
            </button>
            <button title="设置" onClick={() => open('prefs')}>
              <Settings2 />
            </button>
            <button
              title={paused ? '恢复预览' : '全镇急停'}
              className={'danger ' + (paused ? 'resume' : '')}
              onClick={() => stop(true)}
            >
              {paused ? <Play size={16} /> : <Square size={13} fill="currentColor" />}
            </button>
          </div>
        </div>
      </header>
      {page > 0 && !busy && !selected && (
        <div className="pageSwitch">
          <button disabled={page <= 1} title="上一片群岛" onClick={() => sail(page - 1)}>
            ‹
          </button>
          <button onClick={() => open('extension')}>
            {current.filter((z) => !z.empty).length} / 6 已入驻
          </button>
          <button disabled={page >= book.pages.length} title="下一片群岛" onClick={() => sail(page + 1)}>
            ›
          </button>
        </div>
      )}
      <ContextBridge /> <TerminalHUD />
      <div className="navCluster">
        <nav className="dock">
          {dock.map(([k, n, I], i) => (
            <div key={k}>
              {i === 3 && (
                <button className="ask" title="与镇长对话 · 空格" onClick={chat}>
                  <AirOrb />
                </button>
              )}
              <button title={n + ' · ' + (i + 1)} onClick={() => open(k)}>
                <I />
                <span>{n}</span>
                {k === 'inbox' && decisions > 0 && <sup>{decisions}</sup>}
              </button>
            </div>
          ))}
          <button className="plusBtn" title="新建目标、任务或区域" onClick={() => open('add')}>
            <Plus />
            <span>新建</span>
          </button>
        </nav>
      </div>
      {!busy && !selected && (
        <div className="mapFilter">
          <button
            title="切换任务图层"
            onClick={() => {
              const opts = ['all', 'blocked', 'needs', 'today']
              layerSwitch(opts[(opts.indexOf(layer) + 1) % 4])
            }}
          >
            <Layers size={15} />
            {{ all: '全镇', blocked: '受阻', needs: '待办', today: '今日' }[layer]}
            {layer !== 'all' && ' · ' + jobSource.length}
          </button>
        </div>
      )}
      {!busy && (chosen || employee) && <Quick zone={chosen} agent={employee} />}
      {(busy || health.login) && <Panel />}
      {confirm && <ConfirmStop close={() => stop(false)} />}
      {note && (
        <div role="status" className="toast">
          {note}
        </div>
      )}
    </main>
  )
}
createRoot(document.getElementById('root')!).render(<App />)

// PWA: the worker is served from /sw.js (scope /) by town-server. Skipped in
// dev and over file:// (the offline preview), where service workers are either
// unwanted or unavailable.
if ('serviceWorker' in navigator && import.meta.env.PROD && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined)
  })
}
