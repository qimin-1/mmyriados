import { layout } from './atlas'
import { SyncConsent } from './ContextBridge'
import { useEffect, useState, useRef } from 'react'
import {
  ArrowRight,
  Clock3,
  CloudSun,
  Compass,
  LocateFixed,
  MapPin,
  RefreshCw,
  Search,
  Settings2,
  Sun,
  VolumeX,
} from 'lucide-react'
import {
  active,
  config,
  demo,
  demoModes,
  legacy,
  now,
  pending,
  pretty,
  Row,
  short,
  stateLabel,
  titles,
  zoneName,
} from './domain'
import { getSky, seasons, weathers, town, useTown } from './store'
import { locate, newOrder } from './Quick'
import { ErrorLine, Raw } from './Forms'
import { loadRows, request, syncAll, normalize } from './transport'
import { plot } from './world'
import params from './params.json'
export function Choices({ name, values }: { name: string; values: Row }) {
  const { pref, prefs } = useTown()
  return (
    <div className="row">
      {Object.keys(values).map((v) => (
        <button
          key={v}
          className={'pill ' + (pref[name] === v ? 'on' : '')}
          onClick={() => prefs({ [name]: v })}
        >
          {values[v]}
        </button>
      ))}
    </div>
  )
}
export function Sky() {
  const s = useTown(),
    { weather: w, pref, prefs, open } = s,
    sky = getSky(s)
  const attached = !!w.weather && !sky.isOld
  const override = ['theme', 'weather', 'season'].some((k) => pref[k] !== 'auto')
  const v: Row = {
    temperatureC: '气温 °C',
    humidity: '湿度 %',
    wind: '风力系数',
    windSpeed: '风速 m/s',
    airQualityIndex: '空气指数',
    sunrise: '日出',
    sunset: '日落',
    indoorTemperatureC: '室内 °C',
    indoorHumidity: '室内湿度 %',
    uvIndex: '紫外线',
    observedAt: '观测时间',
    source: '来源',
  }
  return (
    <div className="stack">
      <div className="hero">
        <CloudSun size={41} />
        <div>
          <h2>
            {now()} · {seasons[sky.season]}季
          </h2>
          <p>
            {config.timezone || 'Asia/Shanghai'} ·{' '}
            {demo ? '演示气象' : sky.isOld ? '观测已过期' : attached ? '已收到观测' : '气象未同步'}
          </p>
        </div>
      </div>
      <dl>
        <dt>观测天气</dt>
        <dd>{attached ? weathers[w.weather] || w.weather : '—'}</dd>
        {Object.keys(v)
          .filter((k) => w[k] != null)
          .map((k) => (
            <div className="pair" key={k}>
              <dt>{v[k]}</dt>
              <dd>{pretty(w[k])}</dd>
            </div>
          ))}
      </dl>
      <p className="hint">
        时钟取自本机，季节按北半球月份计算。
        {demo
          ? '这里的气象仅供体验。'
          : w.contextAcceptedAt
            ? '服务端已接收环境 · ' + w.contextAcceptedAt
            : s.health.contextState || '尚无 AI 环境接收回执。'}{' '}
        场景预览不会写入真实观测。
      </p>
      <SyncConsent />
      <h3>光照</h3>
      <Choices name="theme" values={{ auto: '随时间', day: '白昼', night: '夜晚' }} />
      <h3>天气</h3>
      <Choices name="weather" values={{ auto: '随观测', ...weathers }} />
      <h3>植被</h3>
      <Choices name="season" values={{ auto: '随月份', ...seasons }} />
      <div className="row">
        {override && (
          <button
            className="primary"
            onClick={() => prefs({ theme: 'auto', season: 'auto', weather: 'auto' })}
          >
            恢复同步
          </button>
        )}
        {!demo && (
          <button className="action" onClick={syncAll}>
            刷新观测
          </button>
        )}
        <button className="action" onClick={() => open('perception')}>
          设备与感知规则
        </button>
      </div>
    </div>
  )
}
export function Settings() {
  const { pref, prefs, open, set } = useTown(),
    [reset, confirm] = useState(false)
  return (
    <div className="stack">
      <h3>画面与运行流</h3>
      <Choices name="quality" values={{ 完整: '完整', 清爽: '清爽', 低动态: '低动态', 省电: '省电' }} />
      <div className="row">
        <button className="action" onClick={() => prefs({ terminal: !pref.terminal })}>
          {pref.terminal ? '收起' : '显示'}运行流
        </button>
        <button className="action" onClick={() => prefs({ muted: !pref.muted })}>
          {pref.muted ? '开启提示音' : '静音'}
        </button>
        <button className="action" onClick={() => open('sky')}>
          时间与环境
        </button>
        <button className="action" onClick={() => open('autonomy')}>
          自治模式
        </button>
      </div>
      <h3>操控</h3>
      <p>
        拖动平移，右键拖动或 Shift + 拖动旋转，滚轮或双指缩放。WASD 移动，Home
        回城。点建筑或镇民打开行动环。按空格联系镇长，按 / 查找，Esc 返回。
      </p>
      <h3>连接 · {demo ? '离线演示' : legacy ? 'x79 兼容' : 'V7.2'}</h3>
      {demo ? (
        <>
          <p>沙盘改动保存在本机浏览器，刷新保留。请使用测试数据。</p>
          <button
            className="action"
            onClick={() => {
              if (reset) {
                localStorage.removeItem('yunqiBay:sandbox')
                location.reload()
              } else confirm(true)
            }}
          >
            {reset ? '确定清空本地演练记录并重载' : '重置沙盘'}
          </button>
        </>
      ) : (
        <div className="row">
          <button className="action" onClick={syncAll}>
            重新同步
          </button>
          <button
            className="action"
            onClick={async () => {
              await request('/auth/logout', 'POST', {}).catch(() => undefined)
              town().set({
                connected: false,
                health: { setup: false, login: true, checked: true },
                data: {},
                weather: {},
                logs: [],
                selected: '',
                screen: [],
              })
            }}
          >
            退出登录
          </button>
          {!legacy &&
            ['change-password', 'logout-all'].map((x, i) => (
              <button key={x} className="action" onClick={() => newOrder('auth', '+' + x)}>
                {['修改密码', '全部退出'][i]}
              </button>
            ))}
        </div>
      )}
      <small>云栖镇 · AI Town OS Web 7.2</small>
    </div>
  )
}
export function Config({ autonomy = false }) {
  const { health, data, errors } = useTown(),
    [query, find] = useState('')
  const c: Row = params,
    mode = health.mode || (demo ? 'BALANCED_GUARDED' : '')
  useEffect(() => {
    if (!demo) void loadRows('config')
  }, [])
  const edit = (k: string, value: any) =>
    newOrder('config', 'save', { key: k, value: JSON.stringify(value) })
  if (autonomy)
    return (
      <div className="stack">
        <h3>当前 · {demoModes[mode] || '待同步'}</h3>
        <p>调整自动调度范围。授权、费用和审批限制由服务器单独核对。</p>
        {Object.entries(demoModes).map(([k, v], i) => (
          <button
            className="entry"
            key={k}
            disabled={legacy || mode === k}
            onClick={() => edit('global.autonomy_mode', k)}
          >
            <span>
              <b>{v}</b>
              <small>
                {
                  [
                    '日常自动执行，关键动作等你确认',
                    '重要步骤由主人逐项核对',
                    '仅用于隔离演练，切勿连接真实资产',
                  ][i]
                }
              </small>
            </span>
            <ArrowRight size={17} />
          </button>
        ))}
        {legacy && <small>模式修改需要新版配置接口</small>}
      </div>
    )
  const keys = Object.keys(c).filter((k) =>
    (k + ' ' + c[k].join(' ')).toLowerCase().includes(query.toLowerCase()),
  )
  return (
    <div className="stack">
      <input
        type="search"
        value={query}
        onChange={(e) => find(e.target.value)}
        placeholder="搜索参数、说明或默认值"
      />
      <small>{keys.length} 项 · 未同步时仅显示规范参考值</small>
      <ErrorLine msg={errors.config} />
      {keys.map((k) => {
        const item = data.config?.find((x) => x.key === k),
          value = item?.value ?? data.config?.[0]?.values?.[k] ?? data.config?.[0]?.[k]
        let def = c[k][0]
        try {
          def = JSON.parse(def)
        } catch {}
        return (
          <details key={k}>
            <summary>{k}</summary>
            <p>{c[k][1]}</p>
            <p>
              参考值 {c[k][0]} · 当前 {pretty(value)}
            </p>
            {!legacy && (
              <div className="row">
                <button className="action" onClick={() => edit(k, value ?? def)}>
                  修改
                </button>
                <button className="action" onClick={() => edit(k, def)}>
                  恢复参考值
                </button>
                <button
                  className="action"
                  onClick={() =>
                    newOrder('config', '+preview', { key: k, value: JSON.stringify(value ?? def) })
                  }
                >
                  预览影响
                </button>
              </div>
            )}
          </details>
        )
      })}
    </div>
  )
}
export function MiniMap() {
  const { data, open, go, prefs, pref } = useTown(),
    [q, query] = useState('')
  const yes = (s: string) => s.toLowerCase().includes(q.trim().toLowerCase())
  const zs = data.zones || [],
    staff = data.agents || []
  const atlas = layout(zs)
  const matches = zs.filter((z) =>
    yes(
      z.title +
        ' ' +
        z.desc +
        ' ' +
        z.key +
        ' ' +
        (data['capability-readiness'] || [])
          .filter((x) => x.zoneId === z.id)
          .map((x) => x.title + x.capability)
          .join(),
    ),
  )
  const fav: string[] = pref.fav || []
  return (
    <div className="stack">
      <input
        autoFocus
        type="search"
        placeholder="找建筑、镇民、任务、异常、功能…"
        value={q}
        onChange={(e) => query(e.target.value)}
      />
      <div className="radar">
        {atlas.core.map((z, i) => {
          const radarCoords: Record<string, [number, number]> = {
            vault: [31, 15],
            archives: [69, 15],
            audit_ops: [20, 35],
            citadel: [50, 40],
            foundry: [80, 35],
            library: [22, 58],
            perception: [78, 58],
            depot: [25, 78],
            skill_hub: [75, 78],
            nexus: [50, 88],
          }
          const [x, p] = plot(z, i - 10)
          const [left, top] = radarCoords[z.key] ?? [
            Math.max(19, Math.min(81, 50 + x * 0.54)),
            Math.max(14, Math.min(86, 46 + p * 0.56)),
          ]
          return (
            <button
              key={z.id}
              disabled={!matches.includes(z)}
              style={{ left: left + '%', top: top + '%', borderColor: z.color }}
              onClick={() => locate(z)}
            >
              {z.title}
            </button>
          )
        })}
      </div>
      <button className="action" onClick={() => open('extension')}>
        扩展群岛 · {zs.length - atlas.core.length} 个外接项目
      </button>
      {matches
        .sort((a, b) => Number(fav.includes(b.id)) - Number(fav.includes(a.id)))
        .map((z) => (
          <div key={z.id} className="row">
            <button onClick={() => locate(z)}>
              <MapPin size={16} />
              {z.title} <small>{z.desc}</small>
            </button>
            <button
              className="end"
              title="收藏位置"
              onClick={() =>
                prefs({ fav: fav.includes(z.id) ? fav.filter((s) => s !== z.id) : [z.id, ...fav] })
              }
            >
              {fav.includes(z.id) ? '★' : '☆'}
            </button>
          </div>
        ))}
      <div className="row">
        {staff
          .filter((a) => yes(a.title + a.role))
          .map((a) => (
            <button key={a.id} className="pill" onClick={() => locate(a)}>
              {a.title}
            </button>
          ))}
      </div>
      {q &&
        ['tasks', 'incidents', 'campaigns', 'schedules'].flatMap(
          (k) =>
            data[k]
              ?.filter((x) => yes(x.title + x.desc))
              .map((x) => (
                <button className="entry" key={x.id} onClick={() => go(k, x.id)}>
                  {x.title}
                </button>
              )) || [],
        )}
      <h3>功能索引</h3>
      <div className="row">
        {Object.entries(titles)
          .filter(([k, t]) => yes(k + t) && !['map', 'settings'].includes(k))
          .map(([k, t]) => (
            <button
              key={k}
              className="pill"
              onClick={() => (['plan', 'prefs', 'inbox', 'stats', 'team'].includes(k) ? open(k) : go(k))}
            >
              {t}
            </button>
          ))}
      </div>
    </div>
  )
}
export function Stream() {
  const { logs, connected, sync, paused } = useTown(),
    [filter, set] = useState(''),
    [freeze, hold] = useState<string[]>()
  return (
    <div className="stack">
      <p>
        {demo ? '演示指令' : connected ? '快照同步 ' + sync : '失联 · 最后同步 ' + sync} ·{' '}
        {paused ? '急停中' : '只读事件流'}
      </p>
      <div className="row nowrap">
        <input
          type="search"
          value={filter}
          onChange={(e) => set(e.target.value)}
          placeholder="过滤最近 80 条事件"
        />
        <button className="action" onClick={() => hold(freeze ? undefined : logs)}>
          {freeze ? '继续滚动' : '定格'}
        </button>
      </div>
      <pre className="terminal">
        {(freeze || logs)
          .filter((x) => x.toLowerCase().includes(filter.toLowerCase()))
          .slice()
          .reverse()
          .join('\n') || '暂无匹配事件'}
      </pre>
      <p>RUN 执行中　WAIT 等待条件　ACK 收到回执　GAP 序列缺口　HOLD 暂缓</p>
    </div>
  )
}
export function Summary({ report = false }) {
  const { data, go, open } = useTown(),
    tasks = data.tasks || [],
    count = (k: string) => data[k]?.length ?? '—'
  const waiting = [...(data.approvals || []), ...(data['decision-items'] || [])].filter(pending)
  const body = report ? tasks : tasks.filter(active)
  function exportCsv() {
    const rows = [
      ['编号', '名称', '状态', '区域', 'Token'],
      ...tasks.map((x) => [x.id, x.title, stateLabel(x.state), zoneName(x.zoneId, data.zones), x.tokens]),
    ]
    const csv = rows
      .map((row) =>
        row
          .map(
            (x) =>
              '"' +
              String(x ?? '')
                .replace(/^[\s=+@-]/, "'$&")
                .replaceAll('"', '""') +
              '"',
          )
          .join(','),
      )
      .join('\r\n')
    const a = document.createElement('a')
    a.download = '城镇任务.csv'
    a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv' }))
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  return (
    <div className="stack">
      {!report && (
        <div className="row">
          <button className="action" title="算力水表" onClick={() => go('quota')}>
            算力 {short(data.quota?.[0]?.used)} / {short(data.quota?.[0]?.limit)}
          </button>
          <button className="action" title="在岗镇民" onClick={() => open('team')}>
            在岗 {data.agents?.filter((x) => x.state !== 'OFFLINE').length ?? '—'}
          </button>
          <button className="action" title="下次脉搏" onClick={() => go('schedules')}>
            下次脉搏 {demo ? '12:00' : town().health.nextPulseAt || '—'}
          </button>
          <button className="action" onClick={() => open('autonomy')}>
            自治模式
          </button>
        </div>
      )}
      <div className="hero">
        <div>
          <small>
            {demo ? '沙盘' : '已载入范围'} · {report ? '任务分布' : '镇长简报'}
          </small>
          <h2>
            {report
              ? tasks.filter((x) => x.state === 'COMPLETED').length + ' 项完成'
              : waiting.length + ' 项等你决定'}
          </h2>
          <p>
            {tasks.filter(active).length} 项在办 · {count('incidents')} 条异常记录
          </p>
        </div>
        <button className="primary end" onClick={() => (report ? exportCsv() : open('inbox'))}>
          {report ? '导出 CSV' : '去处理'}
        </button>
      </div>
      {report && (
        <>
          {Array.from(new Set(tasks.map((t) => t.state))).map((s) => {
            const n = tasks.filter((x) => x.state === s).length
            return (
              <div key={s} className="row nowrap">
                {stateLabel(s)}
                <progress value={n} max={tasks.length} />
                {n}
              </div>
            )
          })}
          <h3>已载入工单</h3>
        </>
      )}
      {!report && (
        <div className="row">
          <button className="primary" onClick={() => newOrder('campaigns')}>
            新目标
          </button>
          <button className="action" onClick={() => go('horizons')}>
            三视野
          </button>
          <button className="action" onClick={() => go('expected-runs')}>
            漏办核对
          </button>
          <button className="action" onClick={() => go('incidents')}>
            追查异常
          </button>
        </div>
      )}
      {body.map((r) => (
        <button className="entry" key={r.id} onClick={() => go('tasks', r.id)}>
          <span>
            <b>{r.title}</b>
            <small>{r.stage || r.desc}</small>
          </span>
          <small>{stateLabel(r.state)} ›</small>
        </button>
      ))}
    </div>
  )
}
export function Replay() {
  const { data, set } = useTown(),
    [n, step] = useState(0),
    [play, toggle] = useState(false),
    [at, when] = useState(''),
    [err, fail] = useState('')
  const rows = demo ? [...(data.archives || [])].reverse() : data.replay || []
  const current = rows[n]
  useEffect(() => {
    if (play && n < rows.length - 1) {
      const t = setTimeout(() => step(n + 1), 1800)
      return () => clearTimeout(t)
    }
    toggle(false)
  }, [play, n])
  useEffect(() => {
    if (!demo) void loadRows('replay')
    return () => set({ missing: {} })
  }, [])
  useEffect(() => {
    if (demo && current)
      set({
        missing: {
          zones: data.zones,
          agents: data.agents.filter(
            (x) => x.id === 'mayor' || x.zoneId === (n % 2 ? 'zone.archives' : 'zone.library'),
          ),
        },
      })
    else if (!demo && current?.at) {
      const id = current.id
      void request('/replay/snapshot?at=' + encodeURIComponent(current.at))
        .then((v) => {
          if (town().screen.at(-1)?.tab === 'replay' && town().data.replay[n]?.id === id)
            set({ missing: v })
        })
        .catch((e) => fail(e.message))
    }
  }, [n])
  async function read() {
    try {
      fail('')
      const q = '?at=' + encodeURIComponent(new Date(at).toISOString())
      const v = await request('/replay/snapshot' + q)
      set({
        missing: {
          ...v,
          zones: (v.zones || []).map((r: Row) => normalize('zones', r)),
          agents: (v.agents || []).map((r: Row) => normalize('agents', r)),
        },
      })
      await loadRows('replay', q)
      step(0)
    } catch (e: any) {
      fail(e.message)
    }
  }
  return (
    <div className="stack">
      <p className="hint">{demo ? '演示回放 · 示意时间切片' : '只读时间线 · 未取得快照时隐藏现场对象'}</p>
      {!demo && (
        <div className="row nowrap">
          <input type="datetime-local" value={at} onChange={(e) => when(e.target.value)} />
          <button className="action" disabled={!at} onClick={read}>
            读取快照
          </button>
        </div>
      )}
      <ErrorLine msg={err || town().errors.replay} />
      <input
        type="range"
        min="0"
        max={Math.max(0, rows.length - 1)}
        value={n}
        onChange={(e) => step(+e.target.value)}
      />
      <div className="row">
        <button
          className="primary"
          disabled={!rows.length}
          onClick={() => {
            if (n === rows.length - 1) step(0)
            toggle(!play)
          }}
        >
          {play ? '暂停' : '播放'}
        </button>
        {rows.length ? n + 1 + ' / ' + rows.length : '暂无事件'}
      </div>
      {current && (
        <>
          <h3>{current.title}</h3>
          <p>{current.desc}</p>
          <Raw v={current} />
        </>
      )}
    </div>
  )
}
