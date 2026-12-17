import { Registry } from './Expansion'
import { Evidence, Usage, Diagnostics } from './Workflow'
import { Related } from './Related'
import { parents, selectedParent } from './transport'
import { useEffect, useState, useRef, ReactNode } from 'react'
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ChevronRight,
  ClipboardCopy,
  Clock,
  Compass,
  ExternalLink,
  Flag,
  Layers3,
  MapPin,
  MessageSquare,
  MoreHorizontal,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Settings2,
  Target,
  UserRound,
  X,
} from 'lucide-react'
import {
  demo,
  legacy,
  Row,
  groups,
  pretty,
  short,
  severity,
  stateLabel,
  titles,
  zoneName,
  active,
  safe,
} from './domain'
import { useTown, town, Page } from './store'
import { Portrait } from './Art'
import { actions, Command, fieldNames, nameOf, schema } from './actions'
import { loadRows, detail, canRead, cursors, enc, request, available } from './transport'
import { Login, Form, Raw, ErrorLine, Uploader } from './Forms'
import { locate, newOrder } from './Quick'
import { Chat } from './Chat'
import { MiniMap, Settings, Config, Sky, Stream, Summary, Replay } from './Views'
import './panel.css'
export { ConfirmStop } from './Forms'
export { Quick } from './Quick'
const misc: Row = {
  extension: '扩展群岛',
  sky: '现实环境',
  autonomy: '自治模式',
  stream: '运行流',
  add: '新的行动',
  order: '行动指令',
  auth: '身份管理',
}
const labels: Row = {
  ...fieldNames,
  owner: '负责人',
  time: '时间',
  stage: '执行阶段',
  used: '已用',
  limit: '上限',
  reserved: '预留',
  tokens: '算力消耗',
  reviewer: '验收人',
  expires: '到期',
  cost: '费用',
  model: '模型',
  state: '状态',
  statusDetail: '核验情况',
  nextCheck: '下次检查',
  activeSlots: '已占工位',
  attempt: '尝试次数',
  latency: '延迟',
  window: '上下文',
  price: '价格',
  source: '来源',
  path: '路径',
  upstream: '上游',
  downstream: '下游',
  version: '版本',
  actionHash: '动作摘要',
  createdAt: '建立于',
  updatedAt: '变更于',
  lastNote: '最近备注',
  freshness: '新鲜度',
  candidate: '方案',
  round: '轮次',
  taskId: '工单',
  role: '角色',
}
const linked: Row = {
  taskId: 'tasks',
  activeTaskId: 'tasks',
  agentId: 'agents',
  ownerAgentId: 'agents',
  campaignId: 'campaigns',
  zoneId: 'zones',
  modelId: 'models',
  endpointId: 'endpoints',
  runId: 'runs',
  deviceId: 'devices',
  incidentId: 'incidents',
  approvalId: 'approvals',
  upstream: 'zones',
  downstream: 'zones',
  operationId: 'operations',
}
function Badge({ r }: { r: Row }) {
  return <span className={'badge ' + severity(r.state)}>{stateLabel(r.state)}</span>
}
function Actions({ k, r, cmd }: { k: string; r?: Row; cmd: (c: Command) => void }) {
  const items = actions(k, r)
  if (!items.length) return null
  return (
    <div className="row">
      {items.map((a, i) => (
        <button key={a} className={i ? 'action' : 'primary'} onClick={() => cmd({ k, a, r })}>
          {['create', '+wish'].includes(a) && <Plus size={15} />}
          {nameOf(a)}
        </button>
      ))}
    </div>
  )
}
function Entry({ r, k }: { r: Row; k: string }) {
  const { data, go, open } = useTown()
  return (
    <div className="row nowrap line">
      <button className="entry" onClick={() => go(k, r.id)}>
        {k === 'agents' && <Portrait i={Math.max(0, data.agents.indexOf(r))} size={36} />}
        <span className="grow">
          <b>
            {r.pinned ? '★ ' : ''}
            {r.title}
          </b>
          <small>{r.stage || r.desc || r.id}</small>
        </span>
        {r.state && <Badge r={r} />}
        <ChevronRight size={14} />
      </button>
      {['agents', 'zones'].includes(k) && (
        <button title="地图定位" onClick={() => locate(r)}>
          <MapPin size={17} />
        </button>
      )}
      {k === 'agents' && (
        <button title="对话" onClick={() => open('team', 'agents', undefined, r.id)}>
          <MessageSquare size={17} />
        </button>
      )}
    </div>
  )
}
function Detail({ k, id, cmd }: { k: string; id: string; cmd: (c: Command) => void }) {
  const { data, open, go, toast } = useTown()
  const [row, store] = useState<Row>(),
    [error, fail] = useState(''),
    [busy, wait] = useState(false)
  const current = data[k]?.find((x) => x.id === id)
  const r =
    row && (!current || !current.version || row.version >= current.version)
      ? { ...current, ...row }
      : current
  async function read() {
    if (demo || current?.noRef || legacy || !(schema[k]?.ops.includes('G') || k === 'archives')) return
    wait(true)
    fail('')
    try {
      store(await detail(k, id))
    } catch (e: any) {
      fail(e.message)
    } finally {
      wait(false)
    }
  }
  useEffect(() => {
    void read()
  }, [k, id, current?.version])
  if (!r)
    return (
      <>
        <ErrorLine msg={error} />
        <p>{busy ? '读取中…' : '当前范围内没有对应记录'}</p>
        <button className="action" onClick={() => go(k)}>
          返回列表
        </button>
      </>
    )
  const key =
    k === 'agents'
      ? 'agentId'
      : k === 'zones'
        ? 'zoneId'
        : k === 'tasks'
          ? 'taskId'
          : k === 'campaigns'
            ? 'campaignId'
            : ''
  const related = key
    ? [
        'tasks',
        'agents',
        'incidents',
        'handover-receipts',
        'depot',
        'waits',
        'archives',
        'runs',
        'requests',
      ]
        .filter((t) => t !== k)
        .flatMap((t) => (data[t] || []).filter((x) => x[key] === id).map((x) => ({ t, x })))
    : []
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id)
      toast('已复制引用')
    } catch {
      toast('可直接选中下方编号复制')
    }
  }
  return (
    <div className="stack">
      <div className="row">
        <Badge r={r} />
        <small>{titles[k]}</small>
        <button title="复制引用" className="end" onClick={copy}>
          <ClipboardCopy size={15} />
          {id}
        </button>
      </div>
      <h2>{r.title}</h2>
      <p>{r.desc}</p>
      <ErrorLine msg={error} />
      {['agents', 'zones'].includes(k) && (
        <div className="row">
          <button className="primary" onClick={() => locate(r)}>
            <MapPin size={16} />
            去现场
          </button>
          {k === 'agents' && (
            <button className="action" onClick={() => open('team', 'agents', undefined, id)}>
              对话
            </button>
          )}
          <button
            className="action"
            onClick={() =>
              newOrder('tasks', 'create', {
                zoneId: r.zoneId || id,
                agentId: k === 'agents' ? id : undefined,
              })
            }
          >
            派工
          </button>
        </div>
      )}
      {k === 'campaigns' && (
        <button
          className="action"
          onClick={() => newOrder('tasks', 'create', { campaignId: id, agentId: r.ownerAgentId })}
        >
          拆分为工单
        </button>
      )}
      {k === 'tasks' && (
        <div className="trace">
          <b>{r.stage || stateLabel(r.state)}</b>
          <p>{r.waitReason || r.objective || r.desc}</p>
          {r.state === 'RUNNING' && <progress />}
          {r.zoneId && data.zones?.some((x) => x.id === r.zoneId) && (
            <button onClick={() => locate(data.zones.find((x) => x.id === r.zoneId)!)}>
              前往 {zoneName(r.zoneId, data.zones)} <ArrowRight size={15} />
            </button>
          )}
        </div>
      )}
      {r.preview && <pre>{pretty(r.preview)}</pre>}
      {Array.isArray(r.timeline || r.plan) && (
        <ol className="track">
          {(r.timeline || r.plan).map((s: any, i: number) => (
            <li key={i}>{pretty(s)}</li>
          ))}
        </ol>
      )}
      <dl>
        {Object.keys(labels)
          .filter(
            (n) =>
              r[n] != null &&
              !['title', 'name', 'displayName', 'state', 'secret', 'oldPassword', 'newPassword'].includes(
                n,
              ),
          )
          .map((n) => {
            const t = linked[n],
              v = t ? data[t]?.find((x) => x.id === r[n]) : null
            const rawVal = n === 'acceptance' && (!r[n] || (typeof r[n] === 'object' && !Array.isArray(r[n]) && !Object.keys(r[n]).length))
              ? (r.objectiveSpec?.acceptance ?? r[n])
              : r[n]
            const showVal = rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal) && !Object.keys(rawVal).length ? '—' : rawVal
            return (
              <div className="pair" key={n}>
                <dt>{labels[n]}</dt>
                <dd>{v ? <button onClick={() => go(t, v.id)}>{v.title} ›</button> : pretty(showVal)}</dd>
              </div>
            )
          })}
      </dl>
      {Array.isArray(r.evidenceRefs) &&
        r.evidenceRefs.map((id: string) => (
          <button key={id} className="action" onClick={() => go('archives', id)}>
            查看证据 · {id}
          </button>
        ))}
      {k === 'approvals' && (
        <p className="hint">批准只代表授权，实际执行仍需另查结果。过期或变更后请重新核对。</p>
      )}
      {!busy && !error && <Actions k={k} r={r} cmd={cmd} />}
      {error && (
        <button className="action" onClick={read}>
          重新读取详情
        </button>
      )}
      <Evidence k={k} r={r} />
      <Related k={k} row={r} />
      <Raw v={r} title="完整记录与版本" />
      {related.length > 0 && (
        <>
          <h3>关联记录 · {related.length}</h3>
          {related.map(({ t, x }) => (
            <Entry key={t + x.id} r={x} k={t} />
          ))}
        </>
      )}
    </div>
  )
}
function Visual({ k, rows }: { k: string; rows: Row[] }) {
  const { data, go } = useTown(),
    [scale, zoom] = useState(1)
  const r = rows[0]
  if (!r) return null
  if (k === 'quota' && r.limit > 0)
    return (
      <div className="hero">
        <div className="grow">
          <small>
            已用 {short(r.used)} / {short(r.limit)}
          </small>
          <progress max={r.limit} value={r.used} />
          <p>
            预留 {short(r.reserved)} · 可用 {short(Math.max(0, r.limit - r.used - (r.reserved || 0)))}
          </p>
        </div>
      </div>
    )
  if (['nexus', 'handover-receipts'].includes(k))
    return (
      <div className="links">
        {rows.slice(0, 6).map((x) => {
          const left =
            k === 'nexus'
              ? String(x.sourceNodeId || x.upstream || x.nodeType || x.title)
              : zoneName(x.upstream || x.fromZoneId, data.zones)
          const right =
            k === 'nexus'
              ? String(x.targetNodeId || x.downstream || x.refId || stateLabel(x.state) || x.desc || '节点')
              : zoneName(x.downstream || x.toZoneId, data.zones)
          return (
            <button key={x.id} onClick={() => go(k, x.id)}>
              <b>{left}</b>
              <i />
              <b>{right}</b>
            </button>
          )
        })}
      </div>
    )
  if (['devices', 'library/memories', 'skills', 'agents', 'zones', 'telemetry'].includes(k)) {
    return (
      <div className="space">
        <div className="radar smallMap">
          {rows.slice(0, 10).map((x, i) => {
            const a = i * 2.4,
              rad = (i ? 22 + 9 * (i % 2) : 0) * scale,
              lx = Math.max(18, Math.min(82, 50 + Math.cos(a) * rad)),
              ty = Math.max(16, Math.min(84, 50 + Math.sin(a) * rad))
            return (
              <button
                key={x.id}
                onClick={() => go(k, x.id)}
                style={{ left: lx + '%', top: ty + '%' }}
              >
                <i className={'dot ' + severity(x.state)} />
                {x.title}
              </button>
            )
          })}
        </div>
        <input
          aria-label="缩放"
          type="range"
          min=".55"
          max="1.25"
          step=".05"
          value={scale}
          onChange={(e) => zoom(+e.target.value)}
        />
      </div>
    )
  }
  return null
}
const searches: Row = {}
function List({ k, cmd }: { k: string; cmd: (c: Command) => void }) {
  const { data, errors, open } = useTown()
  const [busy, wait] = useState(false),
    [q, query] = useState<string>(searches[k]?.q || ''),
    [f, filter] = useState<string>(searches[k]?.f || ''),
    [sort, order] = useState(false)
  const parent = parents[k],
    parentRows = data[parent] || []
  const [parentId, select] = useState(selectedParent[k] || '')
  const all = (data[k] || []).filter(
    (r) => !demo || !parentId || r[parent === 'campaigns' ? 'campaignId' : 'zoneId'] === parentId,
  )
  const rows = all.filter(
    (x) =>
      (!f || x.state === f) &&
      (x.title + ' ' + x.desc + ' ' + x.id).toLowerCase().includes(q.toLowerCase()),
  )
  if (sort) rows.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh-CN'))
  async function reload(more = false) {
    wait(true)
    const p = new URLSearchParams()
    if (q) p.set('q', q)
    if (f) p.set('status', f)
    if (more) p.set('cursor', cursors[k])
    await loadRows(k, p.size ? '?' + p : '', more)
    wait(false)
  }
  useEffect(() => {
    if (!demo && parent && !parentRows.length) void loadRows(parent)
  }, [k])
  useEffect(() => {
    if (!demo && (!parent || parentId)) {
      selectedParent[k] = parentId
      void reload()
    }
  }, [k, parentId])
  useEffect(() => {
    searches[k] = { q, f }
  }, [q, f])
  return (
    <div className="stack">
      {k === 'devices' && (
        <button className="action" onClick={() => open('sky')}>
          时间、气象与季节
        </button>
      )}
      {parent && (
        <select
          aria-label="上级对象"
          value={parentId}
          onChange={(e) => {
            select(e.target.value)
            selectedParent[k] = e.target.value
            if (!demo) town().update(k, [])
          }}
        >
          <option value="">选择{titles[parent]}</option>
          {parentRows.map((x) => (
            <option key={x.id} value={x.id}>
              {x.title}
            </option>
          ))}
        </select>
      )}
      {(!parent || parentId || demo) && <Actions k={k} cmd={cmd} />}
      {k === 'bootstrap' && <Diagnostics />}
      {k === 'quota' && !legacy && <Usage />}
      <Related k={k} />
      <div className="row nowrap">
        <input
          type="search"
          value={q}
          onChange={(e) => query(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void reload()
          }}
          placeholder={'查找' + titles[k]}
        />
        <select aria-label="状态" value={f} onChange={(e) => filter(e.target.value)}>
          <option value="">全部状态</option>
          {Array.from(new Set(all.map((x) => x.state).filter(Boolean))).map((s) => (
            <option key={s} value={s}>
              {stateLabel(s)}
            </option>
          ))}
        </select>
        <button title="排序" className="action" onClick={() => order(!sort)}>
          {sort ? '默认' : '名称'}
        </button>
        {!demo && (
          <button title="重新读取" disabled={busy} onClick={() => reload()}>
            <RefreshCw size={17} />
          </button>
        )}
      </div>
      {k === 'schedules' && <small>预览只看时间。选择一条排班后，可分别模拟或正式触发。</small>}
      <ErrorLine msg={errors[k]} />
      {errors[k] && !!all.length && <small>以下为上次载入的结果</small>}
      {busy && <progress />}
      <Visual k={k} rows={rows} />
      {!rows.length && !busy && !errors[k] && (
        <p className="hint">{q || f ? '没有匹配结果' : '目前没有' + titles[k]}</p>
      )}
      <div>
        {rows.map((r) => (
          <Entry k={k} r={r} key={r.id} />
        ))}
      </div>
      {cursors[k] && (
        <button className="action" disabled={busy} onClick={() => reload(true)}>
          更多记录
        </button>
      )}
    </div>
  )
}
function Add() {
  return (
    <div className="stack">
      <button className="entry" onClick={() => town().open('extension')}>
        <Plus size={18} />
        <b className="grow">安排外接项目入驻</b>
        <ChevronRight size={16} />
      </button>
      {[
        ['tasks', 'create', '派发单次任务'],
        ['campaigns', 'create', '设定长期目标'],
        ['intakes', 'create', '先受理未匹配的需求'],
        ['schedules', 'create', '添加定时排班'],
        ['agents', 'create', '招募镇民'],
        ['foundry', '+wish', '许愿建造新区域'],
        ['depot', '+uploads', '上传材料'],
        ['concierge', 'create', '新增生活提醒'],
        ['devices', '+pair', '配对设备'],
      ].map(([k, a, label]) => (
        <button className="entry" key={k} disabled={!actions(k).includes(a)} onClick={() => newOrder(k, a)}>
          <Plus size={18} />
          <b className="grow">{label}</b>
          <ChevronRight size={16} />
        </button>
      ))}
    </div>
  )
}
function Content({ p, cmd }: { p: Page; cmd: (c: Command) => void }) {
  const k = p.tab,
    done = town().back
  if (p.group === 'extension') return <Registry slot={p.id} />
  if (p.group === 'order')
    return p.id === '+uploads' ? (
      <Uploader done={done} />
    ) : (
      <Form c={{ k, a: p.id!, seed: p.chat ? JSON.parse(p.chat) : {} }} done={done} />
    )
  if (p.chat) return <Chat id={p.chat} />
  if (p.id) return <Detail k={k} id={p.id} cmd={cmd} />
  const special: Record<string, ReactNode> = {
    sky: <Sky />,
    settings: <Settings />,
    config: (
      <>
        <Related k="config" />
        <Config />
      </>
    ),
    autonomy: <Config autonomy />,
    stream: <Stream />,
    map: <MiniMap />,
    brief: <Summary />,
    reports: <Summary report />,
    replay: <Replay />,
    add: <Add />,
  }
  return special[k] || <List k={k} cmd={cmd} />
}
export function Panel() {
  const { screen, health, back, open, close, set, data } = useTown(),
    p = screen.at(-1) || { group: 'auth', tab: 'auth' }
  const [action, cmd] = useState<Command>(),
    [full, expand] = useState(false)
  const key = [p.group, p.tab, p.id, p.chat, screen.length].join('|')
  const tabs = groups[p.group] || [],
    body = useRef<HTMLDivElement>(null)
  const name = health.login
    ? '城镇身份'
    : p.chat && p.group !== 'order'
      ? '会话'
      : titles[p.group] ||
        misc[p.group] ||
        data.zones?.find((z) => z.key === p.group)?.title ||
        titles[p.tab]
  function done() {
    cmd(undefined)
  }
  useEffect(() => {
    done()
    expand(false)
  }, [key])
  useEffect(() => {
    if (body.current) body.current.scrollTop = 0
  }, [key, action])
  useEffect(() => {
    function keypress(e: KeyboardEvent) {
      if (e.key === 'Escape' && action) {
        e.stopImmediatePropagation()
        done()
      }
    }
    window.addEventListener('keydown', keypress, true)
    return () => window.removeEventListener('keydown', keypress, true)
  }, [action])
  const change = (k: string) => set({ screen: [...screen.slice(0, -1), { group: p.group, tab: k }] })
  const showTabs = !action && !p.chat && !p.id && tabs.length > 0 && !health.login
  return (
    <section className="panel glass" role="dialog" aria-label={name}>
      <div className="panelHead row">
        {!health.login && screen.length > 1 && (
          <button title="上一步" onClick={action ? done : back}>
            <ArrowLeft size={20} />
          </button>
        )}
        <h2 className="grow">{name}</h2>
        <small>{demo ? '本地演练' : legacy ? 'x79' : 'V7.2'}</small>
      </div>
      {showTabs && (
        <div className="tabs">
          {(full ? tabs : [...new Set([...tabs.slice(0, 4), p.tab])]).map((k) => (
            <button key={k} className={'pill ' + (p.tab === k ? 'on' : '')} onClick={() => change(k)}>
              {titles[k]}
            </button>
          ))}
          {tabs.length > 4 && (
            <button className="pill" onClick={() => expand(!full)}>
              {full ? '收起' : '更多 ▾'}
            </button>
          )}
        </div>
      )}
      <div ref={body} className="scroll" key={key}>
        {health.login ? (
          <Login />
        ) : action ? (
          action.a === '+uploads' ? (
            <Uploader done={done} />
          ) : (
            <Form c={action} done={done} />
          )
        ) : (
          <Content p={p} cmd={cmd} />
        )}
      </div>
    </section>
  )
}
