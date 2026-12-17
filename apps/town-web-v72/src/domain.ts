export type Row = Record<string, any>
declare global {
  interface Window {
    TOWN_CONFIG?: {
      mode: 'demo' | 'legacy' | 'v72'
      townName?: string
      base?: string
      timezone?: string
      contextBridge?: boolean
    }
  }
}
export const config = window.TOWN_CONFIG ?? { mode: 'demo' }
export const demo = config.mode === 'demo',
  legacy = config.mode === 'legacy'
export const uid = () =>
  globalThis.crypto?.randomUUID?.() ?? Date.now() + '-' + Math.random().toString(36).slice(2)
export const now = () =>
  new Date().toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    timeZone: config.timezone || 'Asia/Shanghai',
  })
export const buildings = [
  ['citadel', '市政总署', 0, 0, '目标与排班', 'Landmark', '#31877f'],
  ['library', '图书馆', -2, 5, '知识与记忆', 'BookOpen', '#497bb1'],
  ['archives', '档案馆', 2, 5, '档案与回放', 'Archive', '#a66742'],
  ['vault', '金库', 0, 5, '模型与额度', 'Coins', '#c58b2c'],
  ['depot', '驿站', 0, 2, '材料与交付', 'Package', '#b76b3e'],
  ['perception', '感知站', -4, 0, '设备与生活', 'Radar', '#357eab'],
  ['audit_ops', '督察局', 5, 2, '故障与恢复', 'ShieldCheck', '#407297'],
  ['foundry', '造区工坊', 5, 0, '建设与发布', 'Hammer', '#c76538'],
  ['skill_hub', '技能阁', 5, -2, '版本与试用', 'Sparkles', '#9865bd'],
  ['nexus', '关系枢纽', 0, 0, '依赖与变更', 'Network', '#6651ad'],
] as const
export const zones: Row[] = buildings.map(([key, title, x, z, desc, icon, color]) => ({
  id: 'zone.' + key,
  key,
  title,
  x,
  z,
  desc,
  icon,
  color,
  state: 'ONLINE',
  version: 1,
}))
export const groups: Record<string, string[]> = {
  citadel: [
    'brief',
    'campaigns',
    'tasks',
    'agents',
    'schedules',
    'runs',
    'expected-runs',
    'intakes',
    'horizons',
    'war-rooms',
    'blackboard',
    'jobs',
    'waits',
    'resource-conflicts',
    'business-intents',
  ],
  perception: ['devices', 'sensor-rules', 'concierge', 'handoffs', 'channels', 'deliveries'],
  depot: ['depot', 'input-snapshots', 'handover-receipts', 'deliveries', 'business-intents'],
  archives: ['archives', 'reports', 'replay', 'privacy', 'conversations'],
  library: ['library/memories', 'library/docs', 'library/playbooks', 'candidates'],
  vault: ['quota', 'models', 'endpoints', 'spend-mandates', 'vault/secrets', 'requests'],
  foundry: ['foundry', 'capability-readiness', 'zones', 'releases', 'intakes'],
  skill_hub: ['skills', 'candidates', 'library/playbooks', 'agents'],
  audit_ops: [
    'incidents',
    'waits',
    'telemetry',
    'backups',
    'restore-cases',
    'observation',
    'expected-runs',
  ],
  nexus: ['nexus', 'changes', 'resource-conflicts', 'handover-receipts'],
  inbox: ['decision-items', 'approvals', 'incidents', 'handoffs', 'deliveries'],
  prefs: [
    'settings',
    'config',
    'bootstrap',
    'sessions',
    'permissions',
    'prompts',
    'preferences',
    'privacy',
    'backups',
    'restore-cases',
    'observation',
  ],
  stats: ['reports', 'telemetry', 'requests', 'quota', 'expected-runs', 'replay'],
  team: ['agents', 'tasks', 'schedules', 'conversations', 'prompts'],
  plan: [
    'campaigns',
    'tasks',
    'schedules',
    'intakes',
    'runs',
    'expected-runs',
    'waits',
    'jobs',
    'horizons',
    'war-rooms',
    'blackboard',
    'resource-conflicts',
  ],
  map: ['map', 'zones', 'agents', 'capability-readiness', 'incidents', 'nexus'],
}
export const titles: Record<string, string> = {
  brief: '镇长简报',
  campaigns: '长期目标',
  tasks: '任务工单',
  schedules: '排班',
  agents: '镇民',
  runs: '运行批次',
  'expected-runs': '应办核对',
  intakes: '需求受理',
  horizons: '三视野',
  'war-rooms': '圆桌',
  blackboard: '黑板',
  jobs: '后台作业',
  waits: '等待续办',
  'resource-conflicts': '冲突处理',
  'business-intents': '办理记录',
  devices: '设备',
  'sensor-rules': '感知规则',
  concierge: '生活事项',
  handoffs: '人机接力',
  channels: '消息渠道',
  deliveries: '投递记录',
  depot: '文件与材料',
  'input-snapshots': '收件清单',
  'handover-receipts': '跨区交接',
  archives: '历史档案',
  reports: '数据战报',
  replay: '历史回放',
  privacy: '隐私治理',
  conversations: '会话记录',
  'library/memories': '记忆星图',
  'library/docs': '知识资料',
  'library/playbooks': '经验库',
  candidates: '待评估',
  quota: '算力水表',
  models: '模型矩阵',
  endpoints: '模型渠道',
  'spend-mandates': '费用授权',
  'vault/secrets': '密钥代号',
  requests: '用量明细',
  foundry: '建设工地',
  'capability-readiness': '能力黄页',
  zones: '区域管理',
  releases: '版本发布',
  skills: '技能树',
  incidents: '异常信箱',
  telemetry: '运行监测',
  backups: '备份演练',
  'restore-cases': '恢复放行',
  observation: '独立观察',
  nexus: '依赖关系',
  changes: '变更计划',
  'decision-items': '等我决定',
  approvals: '正式审批',
  settings: '偏好设置',
  config: '全局配置',
  bootstrap: '安装与诊断',
  sessions: '登录设备',
  permissions: '授权范围',
  prompts: '角色提示词',
  preferences: '个人设置',
  map: '快速定位',
  inbox: '待处理',
  prefs: '城镇设置',
  team: '镇民名册',
  plan: '工作中心',
  stats: '城镇战报',
}
export const labels: Record<string, string> = {
  ONLINE: '在线',
  OFFLINE: '离线',
  ACTIVE: '进行中',
  APPROVED: '已批准',
  REJECTED: '已拒绝',
  RUNNING: '执行中',
  WAITING: '等待中',
  PAUSED: '已暂停',
  PENDING: '待审批',
  OPEN: '待决定',
  QUEUED: '已排队',
  SUSPENDED_QUOTA: '额度不足',
  READY: '就绪',
  RECEIVED: '已接收',
  HANDLED: '已处理',
  COMPLETED: '已完成',
  IDLE: '空闲',
  CANCELLED: '已取消',
  BLOCKED: '受阻',
  FAILED: '失败',
  FAILED_ESCALATED: '已升级',
  VERIFIED: '已核验',
  UNKNOWN: '待核实',
  DRAFT: '草稿',
  REVIEW: '待复核',
  REVOKED: '已撤销',
  VERIFY_PENDING: '待验收',
  ARCHIVED: '已归档',
  EXPIRED: '已到期',
  SENT: '已发送',
  DISPATCHED: '已派工',
  PUBLISHED: '已发布',
  SUCCESS: '成功',
  MISSING: '遗漏',
  HEALTHY: '正常',
  AWAITING_APPROVAL: '待审批',
  PAUSED_BUDGET: '预算暂停',
  UPCOMING: '即将到来',
  DONE: '已完成',
  PREVIEWED: '已预演',
  CREATED: '已创建',
  DRILLED: '已演练',
  STANDING: '持续有效',
  ONCE: '单次',
  VOID: '已作废',
  OWNER: '镇长',
  WITHDRAWN: '已撤回',
  STOPPED: '已急停',
  SUSPENDED: '已挂起',
  DISMISSED: '已忽略',
  SNOOZED: '已推迟',
  DELEGATED: '已委托',
  QUARANTINED: '已隔离',
  SAFE: '安全',
}
export function fmtTime(v: any): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(v)) return v == null ? '—' : String(v)
  const d = new Date(v)
  if (!Number.isFinite(d.getTime())) return v
  return d.toLocaleString('sv-SE', { timeZone: config.timezone || 'Asia/Shanghai' }).slice(0, 16)
}
export const stateLabel = (s: string) => labels[s] || s || '待同步'
export const severity = (s: string) =>
  /FAILED|OFFLINE|MISSING|BLOCKED|REJECTED|EXPIRED|REVOKED/.test(s)
    ? 'red'
    : /READY|VERIFIED|ONLINE|COMPLETED|ACTIVE|RUNNING|APPROVED|SUCCESS|HEALTHY|PUBLISHED|HANDLED/.test(s)
      ? 'green'
      : /WAIT|PENDING|OPEN|REVIEW|UNKNOWN|QUEUE/.test(s)
        ? 'gold'
        : 'neutral'
export const zoneName = (id?: string, items = zones) =>
  items.find((z) => z.id === id)?.title || id || '未分配'
export const pending = (r: Row) =>
  /^(PENDING|OPEN|REVIEW|CHECKING|RECHECK_REQUIRED|REQUESTED)$/.test(r.state)
export const active = (r: Row) =>
  !/^(COMPLETED|ARCHIVED|CANCELLED|EXPIRED|REVOKED|REJECTED|FAILED_ESCALATED|RESOLVED)$/.test(r.state)
export const short = (v: number) =>
  Number.isFinite(v) ? (v >= 1e4 ? (v / 1e4).toFixed(1) + '万' : v.toLocaleString('zh-CN')) : '—'
export function pretty(v: any): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return fmtTime(v)
  return typeof v === 'object'
    ? JSON.stringify(v, null, 2)
    : typeof v === 'boolean'
      ? v
        ? '是'
        : '否'
      : String(v)
}
export const safe = (v: any) =>
  JSON.parse(
    JSON.stringify(v ?? {}, (k, v) =>
      /password|^secret$|^valuePlain$|secretValue|api[_-]?key(?!_vault_ref|VaultRef)|token$|ticket$|cookie|bearer|private[_-]?key|base64|cipher|frozen[_-]?call[_-]?args/i.test(
        k,
      )
        ? undefined
        : v,
    ),
  )
export type RecordsByTab = Record<string, Row[]>
export const demoModes: Record<string, string> = {
  BALANCED_GUARDED: '平衡自治',
  STRICT_SUPERVISED: '严格监督',
  FULL_OPEN_SANDBOX: '沙盒开放',
}
