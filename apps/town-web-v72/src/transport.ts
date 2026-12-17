import { config, demo, fmtTime, legacy, now, Row, safe, uid, zones } from './domain'
import { town } from './store'
import catalog from './catalog.json'
export const base = legacy ? '/api' : (config.base || '/api/v1').replace(/\/$/, '')
export const enc = (s: string) => {
  if (/^\.{1,2}$/.test(s)) throw Error('标识无效')
  return encodeURIComponent(s)
}
export async function request(
  path: string,
  method = 'GET',
  body?: any,
  key: string = uid(),
  version?: any,
) {
  if (demo || !/^\/(?!\/)/.test(base) || new URL(base + path, location.href).origin !== location.origin)
    throw Error('请在同源服务中连接城镇')
  const headers: Row = { Accept: 'application/json' }
  if (method !== 'GET') {
    headers['Idempotency-Key'] = key
    if (version != null) headers['If-Match'] = '"' + version + '"'
  }
  const binary = body instanceof Blob
  if (body !== undefined) headers['Content-Type'] = binary ? 'application/octet-stream' : 'application/json'
  const r = await fetch(base + path, {
    method,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(binary ? 120000 : 18000),
    headers,
    body: binary ? body : JSON.stringify(body),
  }).catch(() => {
    throw Error(method === 'GET' ? '连接超时，请检查服务' : '回执未到，请先核实结果。原样重试沿用本次编号')
  })
  if (r.status === 204) return {}
  const json = await r.json().catch(() => null)
  if (!r.ok || !json || json.error) {
    if (r.status === 401) {
      /*
       * One login surface: this console is the root app now, so a 401 shows its
       * own login form instead of leaving for another page. The form posts to
       * `/auth/login` (or `/auth/setup` on a fresh town) and reloads on success.
       */
      town().set({
        connected: false,
        health: { ...town().health, login: true },
        data: {},
        weather: {},
        logs: [],
        selected: '',
        screen: [],
      })
    }
    const e = json?.error || {},
      m = (
        {
          401: '请先登录',
          403: '当前账号无权限',
          404: '服务端未提供此资源',
          409: '版本有变化，请刷新并重新核对',
          410: '快照已过期，请重新加载',
          428: '需要当前版本，请先刷新',
        } as Row
      )[r.status]
    throw Object.assign(
      Error(
        [
          m || e.message || json?.message || '响应格式不匹配',
          ...(e.fieldErrors || []).map((x: Row) => x.path + ' ' + x.reason),
          ...(Array.isArray(json?.issues)
            ? json.issues.map((x: Row) => `${(x.path || []).join('.')} ${x.message || ''}`.trim())
            : []),
          json?.requestId,
        ]
          .filter(Boolean)
          .join(' · '),
      ),
      { status: r.status },
    )
  }
  const v = json.data ?? json
  if (json.version != null && v && typeof v === 'object' && !Array.isArray(v)) v.version ??= json.version
  return v
}
const old: Row = {
  bootstrap: 'bootstrap/status',
  quota: 'quota/ledgers',
  devices: 'edge/devices',
  channels: 'im/channels',
  incidents: 'audit/exceptions',
  archives: 'archives/events',
  nexus: 'nexus/graph',
  telemetry: 'telemetry/overview',
  horizons: 'strategy/horizons',
  replay: 'replay/events',
}
const routes: Row = {
  ...old,
  devices: 'devices',
  channels: 'channels',
  incidents: 'incidents',
  archives: 'archives/tree',
  horizons: 'horizons',
  sessions: 'auth/sessions',
  candidates: 'library/candidates',
  requests: 'quota/requests',
  replay: 'replay/events',
  observation: 'observation/summary',
}
const supported = new Set([
  ...Object.keys(old),
  'agents',
  'tasks',
  'schedules',
  'approvals',
  'zones',
  'models',
  'endpoints',
  'depot',
  'library/playbooks',
  'library/memories',
  'skills',
  'concierge',
  'foundry',
  // Served by this server since 2026-12-15 (campaign chain, intakes, decisions, replay).
  'campaigns',
  'intakes',
  'expected-runs',
  'decision-items',
  'replay',
])
export const parents: Row = { blackboard: 'campaigns', releases: 'zones' }
export const selectedParent: Row = {}
export function endpoint(k: string, write = false): string {
  if (parents[k] && !legacy) {
    if (!selectedParent[k]) throw Error(k === 'blackboard' ? '先选一个目标' : '先选一个区域')
    return '/' + parents[k] + '/' + enc(selectedParent[k]) + '/' + k
  }
  if (write && !['sessions', 'candidates'].includes(k)) return '/' + k
  return '/' + ((legacy ? old : routes)[k] || k)
}
export const available = (k: string) => !legacy || supported.has(k)
export const canRead = (k: string) => k in catalog || ['requests'].includes(k)
const singular: Row = {
  'business-intents': 'intent',
  depot: 'artifact',
  foundry: 'build',
  archives: 'event',
  incidents: 'incident',
  'restore-cases': 'restore',
  'library/memories': 'memory',
  'library/docs': 'document',
  'library/playbooks': 'playbook',
  'expected-runs': 'expectedRun',
  'handover-receipts': 'receipt',
  telemetry: 'metric',
  'decision-items': 'decisionItem',
  'spend-mandates': 'mandate',
  'capability-readiness': 'readiness',
  'sensor-rules': 'rule',
  'input-snapshots': 'snapshot',
  'resource-conflicts': 'conflict',
  concierge: 'item',
  'vault/secrets': 'secret',
  blackboard: 'entry',
  quota: 'ledger',
  nexus: 'node',
  changes: 'change',
  prompts: 'prompt',
  sessions: 'session',
  backups: 'backup',
  privacy: 'privacy',
}
export function normalize(k: string, o: Row, i = 0): Row {
  const a: Row = Object.fromEntries(
    Object.entries(safe(o)).map(([k, v]) => [k.replace(/_([a-z])/g, (_, s) => s.toUpperCase()), v]),
  )
  const stem = singular[k] || k.replace(/s$/, '').replace(/-([a-z])/g, (_, s) => s.toUpperCase())
  let raw =
    (k === 'blackboard' ? a.entryKey ?? a.blackboardId : null) ??
    a.id ??
    (k === 'expected-runs' ? a.expectedId : null) ??
    (k === 'permissions' ? a.grantId : null) ??
    (k === 'depot' ? a.linkId ?? a.artifactUri : null) ??
    (k === 'library/docs' ? a.documentId ?? a.docId : null) ??
    a[stem + 'Id'] ??
    a.secretAlias ??
    a.actionId ??
    a.requestId ??
    a.decisionId ??
    a.templateKey ??
    (k === 'quota' && a.scopeType && a.scopeId
      ? `${a.ledgerDate ? String(a.ledgerDate).slice(0, 10) + ':' : ''}${a.scopeType}:${a.scopeId}`
      : null) ??
    (k === 'nexus'
      ? a.nodeId ?? a.edgeId ?? (a.sourceNodeId && a.targetNodeId ? `${a.sourceNodeId}->${a.targetNodeId}` : null)
      : null) ??
    (k === 'telemetry' ? a.metricKey ?? a.runtimeStatus ?? a.lifecycleState ?? (a.totals || a.totalTasks != null ? 'overview' : null) : null) ??
    (k === 'observation' ? a.checkId ?? (a.status || a.observedAt ? 'summary' : null) : null) ??
    (k === 'bootstrap' ? a.step ?? (a.hasOwner != null ? 'status' : a.checks || a.allGreen != null ? 'host-doctor' : null) : null) ??
    a.key ??
    a.ref ??
    a.eventId
  const id = String(raw ?? 'row-' + i),
    z =
      k === 'zones'
        ? zones.find(
            (z) => z.id === id || z.key === id || z.key === a.adapterType || z.title === a.displayName,
          )
        : undefined
  const edge = k === 'nexus' && (a.upstreamNodeId || a.downstreamNodeId)
  const edgeTitle = edge ? `${String(a.upstreamNodeId ?? '?')} → ${String(a.downstreamNodeId ?? '?')}` : ''
  const title = String(
    edgeTitle ||
      a.title ||
      a.displayName ||
      a.name ||
      a.wakeReason ||
      a.entryKey ||
      a.pitfallWarning ||
      a.whenScenario ||
      a.secretAlias ||
      a.aliasRef ||
      a.subject ||
      (typeof a.summary === 'string' ? a.summary : '') ||
      (k === 'permissions' && a.principal
        ? `${String(a.principal)} · ${String(a.resource ?? '')}`.trim()
        : '') ||
      (k === 'expected-runs' && a.periodKey
        ? `${String(a.streamKey ?? '')} · ${String(a.periodKey)}`.trim()
        : '') ||
      a.fileName ||
      a.modelName ||
      a.topic ||
      a.label ||
      (a.proposedAction && typeof a.proposedAction === 'object'
        ? String((a.proposedAction as Row).actionSummary ?? '')
        : '') ||
      (k === 'decision-items' && a.purpose ? String(a.purpose) : '') ||
      (a.payloadJson && typeof a.payloadJson === 'object'
        ? String((a.payloadJson as Row).fileName ?? '')
        : '') ||
      (a.messageKey ? String(a.messageKey) : '') ||
      (a.businessKey ? String(a.businessKey) : '') ||
      (k === 'library/memories' && typeof a.content === 'string'
        ? a.content.split('\n')[0].slice(0, 80)
        : '') ||
      (k === 'foundry' && a.zoneId ? String(a.zoneId) : '') ||
      (k === 'privacy'
        ? `${a.action ? String(a.action) + ' · ' : ''}${
            typeof a.subjectRef === 'string'
              ? a.subjectRef
              : a.subjectRef
                ? JSON.stringify(a.subjectRef).slice(0, 60)
                : ''
          }`.trim()
        : '') ||
      (k === 'preferences' && a.key ? String(a.key) : '') ||
      ((a.scopeType && a.scopeId ? `${a.scopeType} · ${a.scopeId}` : '') as string) ||
      (k === 'telemetry' ? '系统运行遥测总览' : k === 'observation' ? '独立观察检查总览' : k === 'bootstrap' ? '主机运行环境体检' : '') ||
      (a.backupId ? `备份 ${String(a.backupId).slice(0, 8)}` : '') ||
      z?.title ||
      id,
  )
  const rawDesc =
    (typeof a.desc === 'string' ? a.desc : '') ||
    (typeof a.description === 'string' ? a.description : '') ||
    (typeof a.role === 'string' ? a.role : '') ||
    (typeof a.message === 'string' ? a.message : '') ||
    (typeof a.summary === 'string' ? a.summary : '') ||
    (typeof a.contentJson?.text === 'string' ? a.contentJson.text : '') ||
    (edge ? String(a.relationType ?? a.bindingMode ?? '') : '') ||
    (a.cronExpr ? `${a.cronExpr}` : '') ||
    (typeof a.lastScoutBrief === 'string' ? a.lastScoutBrief : '') ||
    z?.desc ||
    (a.createdAt ? fmtTime(a.createdAt) : '') ||
    ''
  const rawVersion = a.version ?? a.revision ?? a.versionNum ?? a.version_num
  const version =
    rawVersion != null && rawVersion !== '' && Number.isFinite(Number(rawVersion))
      ? Number(rawVersion)
      : rawVersion
  return {
    ...z,
    ...a,
    ...(edge ? { upstream: a.upstream ?? a.upstreamNodeId, downstream: a.downstream ?? a.downstreamNodeId } : {}),
    id,
    noRef: raw == null,
    key: z?.key || a.key || id,
    title,
    desc: String(rawDesc === title ? '' : rawDesc),
    state: String(
      a.state ||
        a.status ||
        a.runtimeStatus ||
        a.lifecycleState ||
        (k === 'schedules' && typeof a.enabled === 'boolean' ? (a.enabled ? 'ACTIVE' : 'PAUSED') : '') ||
        '',
    ),
    zoneId: a.currentZoneId || a.zoneId || a.targetZoneId || a.homeZoneId,
    agentId: a.agentId || a.assignedAgentId,
    version,
  }
}
function list(k: string, v: any) {
  const name = k.split('/').pop()!
  const arr = Array.isArray(v)
    ? v
    : [
        v.items,
        v[name],
        v.rows,
        v.records,
        v.entries,
        v.edges,
        v.artifacts,
        v.ledgers,
        v.events,
        v.children,
        v.exceptions,
        v.nodes,
        v.results,
        v.mandates,
        v.intents,
        v.deliveries,
        v.waits,
        v.handovers,
        v.snapshots,
        v.conflicts,
        v.rules,
        v.builds,
        v.readiness,
        v.releases,
        v.backups,
        v.restoreCases,
        v.privacyActions,
        v.preferences,
        v.warRooms,
        v.horizons,
        v.prompts,
        v.conversations,
        v.docs,
        v.candidates,
        v.devices,
        v.channels,
        v.handoffs,
        v.changes,
        v.incidents,
        v.expected,
        v.decisions,
        v.intakes,
        v.campaigns,
        v.runs,
        v.jobs,
        v.permissions,
        v.sessions,
        v.secrets,
        v.requests,
        v.playbooks,
        v.memories,
        v.skills,
        v.tasks,
        v.schedules,
        v.approvals,
        v.zones,
        v.agents,
        v.models,
        v.endpoints,
        v.tree,
      ].find(Array.isArray)
  return (arr || [v]).map((x: Row, i: number) => normalize(k, x, i))
}
const revisions: Row = {}
export const cursors: Row = {}
export async function loadRows(k: string, query = '', append = false) {
  if (demo || !canRead(k)) return
  const rev = (revisions[k] = 1 + (revisions[k] || 0))
  try {
    if (!available(k)) throw Error('此页面需要 V7.2 服务端')
    const v = await request(endpoint(k) + query)
    if (revisions[k] !== rev) return
    cursors[k] = v.nextCursor
    const rows = list(k, v)
    if (town().health.login) return
    const { update, errors, set, data } = town()
    const combined = append ? [...(data[k] || []), ...rows] : rows
    update(k, [...new Map<string, Row>(combined.map((r: Row) => [r.id, r])).values()])
    set({ errors: { ...errors, [k]: '' } })
  } catch (e: any) {
    if (revisions[k] === rev) town().set({ errors: { ...town().errors, [k]: e.message } })
  }
}
const entityKeys = [
  'task', 'campaign', 'schedule', 'endpoint', 'model', 'playbook', 'skill', 'prompt', 'plan',
  'item', 'entry', 'mandate', 'agent', 'zone', 'approval', 'incident', 'device', 'rule',
  'doc', 'memory', 'candidate', 'backup', 'restoreCase', 'horizon', 'warRoom', 'intake',
  'decision', 'run', 'intent', 'handoff', 'delivery', 'receipt', 'conversation', 'secret',
  'channel', 'release', 'build', 'event', 'artifact', 'ledger', 'session', 'permission',
]
export async function detail(k: string, id: string) {
  const p = k === 'archives' ? '/archives/events' : endpoint(k, true)
  const v = await request(p + '/' + enc(id))
  const foundKey = v && typeof v === 'object' ? entityKeys.find((ek) => v[ek] && typeof v[ek] === 'object' && !Array.isArray(v[ek])) : undefined
  const flat = foundKey ? { ...v, ...v[foundKey] } : v
  if (k !== 'blackboard' && flat.id == null) flat.id = id
  return normalize(k, flat)
}
export function ingest(v: Row) {
  const { set, data } = town(),
    next = { ...data }
  if (Array.isArray(v.zones)) next.zones = list('zones', v.zones)
  if (Array.isArray(v.agents)) next.agents = list('agents', v.agents)
  if (!Array.isArray(v.zones)) throw Error('快照缺少区域数据')
  set({
    data: next,
    connected: true,
    sync: now(),
    ...(!legacy ? { weather: safe(v.environment || v.weather || {}) } : {}),
  })
}
let updating = false
export async function snapshot() {
  if (demo || updating) return
  updating = true
  try {
    const [v, h] = await Promise.all([
      request(legacy ? '/world/snapshot' : '/town/world'),
      request(legacy ? '/health' : '/town/state'),
    ])
    if (town().health.login) return
    ingest(v)
    town().set({
      health: { ...safe(h), contextState: town().health.contextState, login: false, checked: true },
      paused: !!(h.emergencyStopped || h.stopState === 'STOPPED'),
    })
  } catch (e: any) {
    town().set({ connected: false })
    town().record('[SYNC] ' + e.message)
  } finally {
    updating = false
  }
}
async function climate() {
  if (legacy)
    try {
      town().set({ weather: safe(await request('/world/weather')) })
    } catch {
      town().set({ weather: {} })
    }
}
const tickers = [
  'tasks',
  'approvals',
  'decision-items',
  'quota',
  'schedules',
  'incidents',
  'handover-receipts',
]
export function syncAll() {
  if (demo) return
  void snapshot()
  void climate()
  for (const k of tickers) if (available(k)) void loadRows(k)
}
export function connect() {
  if (demo) return () => {}
  let ws: WebSocket | undefined,
    timer = 0,
    queued = 0,
    watch = 0,
    stopped = false,
    retries = 0,
    seen = Date.now(),
    epoch = '',
    seq: Row = {},
    lastPoll = 0
  function retry() {
    clearTimeout(timer)
    if (!stopped) timer = window.setTimeout(start, Math.min(60000, 2000 * 2 ** Math.min(5, retries++)))
  }
  function refresh() {
    if (queued) return
    queued = window.setTimeout(() => {
      queued = 0
      void snapshot()
      const k = town().screen.at(-1)?.tab
      if (k && !cursors[k]) void loadRows(k)
      if (Date.now() - lastPoll > 9000) {
        lastPoll = Date.now()
        for (const t of tickers.slice(0, 3)) if (available(t) && k !== t) void loadRows(t)
      }
    }, 900)
  }
  async function start() {
    if (stopped || document.hidden || town().health.login) return
    try {
      const { ticket } = await request(legacy ? '/ws-ticket' : '/auth/ws-ticket', 'POST', {})
      if (stopped || !ticket) return
      ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss' : 'ws') +
          '://' +
          location.host +
          '/ws/town?ticket=' +
          enc(ticket),
      )
      ws.onopen = () => {
        seen = Date.now()
        if (!legacy)
          ws?.send(
            JSON.stringify({
              type: 'HELLO',
              client: 'web3d',
              protocolVersion: '7.2',
              epoch,
              cursors: seq,
              scope: ['world', 'tasks', 'alerts'],
            }),
          )
        town().record('[WS]    connected')
        watch = window.setInterval(() => {
          if (Date.now() - seen > 43000) ws?.close()
          else if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'PING' }))
        }, 20000)
      }
      ws.onclose = () => {
        clearInterval(watch)
        town().record('[WS]    断开 · 使用快照')
        retry()
      }
      ws.onmessage = ({ data }) => {
        if (town().health.login) {
          ws?.close()
          return
        }
        let e: Row
        try {
          e = JSON.parse(data)
        } catch {
          return
        }
        seen = Date.now()
        retries = 0
        const p = e.payload || {},
          kind = String(e.type || e.eventType || 'EVENT'),
          ch = e.channel || 'world'
        if (kind === 'HELLO_ACK') {
          if (p.epoch) epoch = String(p.epoch)
          return
        }
        if (kind === 'TOWN_STOPPED') {
          town().set({ paused: true })
          refresh()
        }
        if (kind === 'APPROVAL_DECIDED') void loadRows('approvals')
        if (kind === 'PING') {
          ws?.send(JSON.stringify({ type: 'PONG' }))
          return
        }
        if (kind === 'PONG' || kind === 'HEARTBEAT') return
        if (e.epoch && e.epoch !== epoch) {
          epoch = e.epoch
          seq = {}
          refresh()
        }
        if (e.seq != null) {
          if (seq[ch] != null && e.seq <= seq[ch]) return
          if (seq[ch] != null && e.prevSeq != null && e.prevSeq !== seq[ch]) {
            town().record('[GAP]   序列缺口 · 重取快照')
            refresh()
          }
          seq[ch] = e.seq
        }
        if (kind === 'WORLD_SNAPSHOT' && p.zones) ingest(p)
        if (kind === 'ENERGY_ORB_FIRED') {
          const id = uid(),
            row = { id, upstream: p.fromZoneId, downstream: p.toZoneId, kind: p.orbType }
          town().update('orbs', [...(town().data.orbs || []).slice(-20), row])
          setTimeout(
            () =>
              town().update(
                'orbs',
                (town().data.orbs || []).filter((x) => x.id !== id),
              ),
            2760,
          )
        }
        const val = [kind, p.toolName, p.step, p.state, p.durationMs != null ? p.durationMs + 'ms' : '']
          .filter(Boolean)
          .map((s) =>
            String(s)
              .replace(/[^\w.\-\u4e00-\u9fff]/g, '')
              .slice(0, 48),
          )
          .join('  ')
        town().record('[' + now() + '] ' + val)
        if (!/ORB|TOKEN|DELTA|HELLO/.test(kind)) refresh()
      }
    } catch {
      retry()
    }
  }
  async function boot() {
    try {
      const b = await request('/bootstrap/status')
      if (b.hasOwner === false) {
        town().set({ health: { setup: true, login: true, checked: true } })
        return
      }
    } catch {}
    await snapshot()
    // Checked even when the snapshot failed: the console shows its login gate or
    // its "not connected" state instead of holding a blank loading screen.
    town().set({ health: { ...town().health, checked: true } })
    if (!town().health.login && !stopped) {
      syncAll()
      void start()
    }
  }
  ;(window as any).__townBoot = () => {
    stopped = false
    clearTimeout(timer)
    ws?.close()
    ws = undefined
    void boot()
  }
  void boot()
  const poll = setInterval(() => {
    if (!document.hidden && !town().health.login) {
      if (!town().connected || ws?.readyState !== 1) syncAll()
      else {
        void snapshot()
        void climate()
      }
    }
  }, 30000)
  const visible = () => {
    if (!document.hidden && !town().health.login) {
      syncAll()
      if (!ws || ws.readyState > 1) retry()
    }
  }
  document.addEventListener('visibilitychange', visible)
  return () => {
    stopped = true
    clearInterval(poll)
    clearInterval(watch)
    clearTimeout(timer)
    clearTimeout(queued)
    ws?.close()
    document.removeEventListener('visibilitychange', visible)
  }
}
