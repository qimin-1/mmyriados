import { useEffect, useState } from 'react'
import { demo, legacy, Row, short, stateLabel, pretty, zoneName } from './domain'
import { town, useTown } from './store'
import { loadRows } from './transport'
import { newOrder } from './Quick'
import { Command } from './actions'
const options: Row = {
  schedules: {
    overlap: ['上一期未完', 'QUEUE/排队', 'LATEST/只保留最新', 'MERGE/合并统计', 'PARALLEL/允许并发'],
    backlogLimit: ['积压上限'],
    expiresAfterMinutes: ['多少分钟后过期'],
  },
  campaigns: {
    deliveryRequirement: [
      '交付标准',
      'ARCHIVED/站内归档即可',
      'RECEIVED/对方受理',
      'ACKNOWLEDGED/对方确认',
      'HANDLED/确认已处理',
    ],
    parallelPolicy: ['并行策略', 'QUEUE/排队', 'LATEST/保留最新', 'MERGE/合并', 'PARALLEL/并发'],
  },
  'campaigns/merge': {
    keepScheduleId: ['保留排班编号'],
    keepRunIds: ['保留批次编号，以逗号分隔'],
    notifyChannelId: ['通知渠道'],
  },
  'campaigns/review': { observationUntil: ['观察截止时间'], rollbackRule: ['回退标准'] },
  tasks: {
    dependencyMode: ['汇合方式', 'ALL/全部满足', 'ANY/任一即可', 'QUORUM/达到指定数量'],
    requiredCount: ['汇合数量'],
    dependsOn: ['前序工单编号，以逗号分隔'],
    reviewerAgentId: ['独立验收人编号'],
  },
  'agents/set-duty': {
    deputyAgentId: ['临时代班人'],
    validTo: ['代班截止时间'],
    returnPolicy: ['到岗后', 'TAKE_BACK/接回', 'CONTINUE/继续委托'],
  },
  'agents/edit': {
    modelPolicy: ['偏好生效方式', 'INHERIT/继承岗位', 'PIN/指定模型', 'FAILOVER/主模型恢复后切回'],
    fallbackModelId: ['备用模型编号'],
  },
  'models/probe': { authorizationScope: ['诊断授权', 'SINGLE/单次许可', 'BATCH/整组检查'] },
  'depot/share': { recipientId: ['接收者'], expiresAt: ['授权到期时间'] },
  'depot/revoke-share': { recipientId: ['收回哪位接收者的权限'] },
  'concierge/edit': { seriesScope: ['修改范围', 'THIS/仅这一次', 'FUTURE/这次及未来', 'ALL/整组系列'] },
  'concierge/done': { cancelPending: ['未开始的提醒', 'YES/撤回', 'NO/保留'] },
  'handoffs/reschedule': { durationMinutes: ['预计耗时（分钟）'], deviceId: ['指定设备编号'] },
  'library/memories/edit': {
    retention: ['保留方式', 'SESSION/本次会话', 'CAMPAIGN/指定目标', 'LONG_TERM/长期', 'EXPIRING/到期失效'],
    campaignId: ['目标编号'],
    expiresAt: ['失效时间'],
  },
  'library/docs/replace': { policy: ['替换策略', 'NORMAL/新版本就绪后切换', 'WITHDRAW/立即撤销旧版'] },
  'library/playbooks/correct-score': {
    evidenceRef: ['实际使用证据'],
    score: ['修正评分'],
    reason: ['归因说明'],
  },
  'skills/disable': { policy: ['处理方式', 'DRAIN/等旧工作结束', 'STOP/立即停用'] },
  'skills/ignore-until': { versionRef: ['忽略到指定版本'] },
  'incidents/resolve': { sourceTaskState: ['原始任务核实结果'], evidenceRef: ['复核凭证'] },
  'channels/edit': {
    notifyMode: ['提醒偏好', 'INSTANT/即时', 'DIGEST/每日汇总'],
    fallbackChannelId: ['失败后替代渠道'],
  },
}
export function ExtraFields({ c, onChange }: { c: Command; onChange: (p: Row) => void }) {
  const [out, set] = useState<Row>({})
  if (legacy) return null
  const fields: Row =
    options[c.k + '/' + c.a] || (['create', 'edit'].includes(c.a) ? options[c.k] : undefined)
  if (!fields) return null
  return (
    <details>
      <summary>范围与协作选项</summary>
      {Object.entries(fields).map(([k, raw]) => {
        const [label, ...items] = raw as string[]
        const props = {
          value: out[k] ?? '',
          onChange: (e: any) => {
            const next: Row = { ...out, [k]: e.target.value }
            set(next)
            const v: Row = {}
            for (const [key, value] of Object.entries(next)) {
              if (!value) continue
              const s = String(value)
              v[key] = /Minutes|Limit|Count|score/.test(key)
                ? Number(s)
                : /dependsOn|keepRunIds/.test(key)
                  ? s.split(/[,，]/).map((x) => x.trim())
                  : /At$|Until$|validTo/.test(key)
                    ? new Date(s).toISOString()
                    : key === 'cancelPending'
                      ? s === 'YES'
                      : s
            }
            onChange(v)
          },
        }
        return (
          <label key={k}>
            {label}
            {items.length ? (
              <select {...props}>
                <option value="">沿用默认</option>
                {items.map((x) => (
                  <option key={x} value={x.split('/')[0]}>
                    {x.split('/')[1]}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type={
                  /Minutes|Limit|Count|score/.test(k)
                    ? 'number'
                    : /At$|Until$|validTo/.test(k)
                      ? 'datetime-local'
                      : 'text'
                }
                {...props}
              />
            )}
          </label>
        )
      })}
    </details>
  )
}
const evidence: Row = {
  'capability-readiness': {
    formats: '格式',
    maxBytes: '大小上限',
    executionSite: '执行位置',
    verificationMethod: '独立验证',
    lastVerifiedAt: '上次核验',
    alternatives: '备选',
    blockedReason: '阻塞原因',
  },
  'handover-receipts': {
    completedAt: '上游完成',
    handedOverAt: '材料交出',
    receivedAt: '下游接收',
    handledAt: '实际处理',
    verifiedAt: '验收',
    missing: '尚缺材料',
  },
  devices: {
    lastHeartbeatAt: '上次心跳',
    freshness: '数据时效',
    grantedScopes: '有效授权',
    bridgeState: '接入桥状态',
  },
  backups: {
    filePresent: '文件可用',
    dependenciesReady: '依赖齐备',
    secretsRecoverable: '凭据可恢复',
    drillPassed: '演练通过',
    rpoMinutes: '容忍丢失（分钟）',
    nextDrillAt: '下次演练',
  },
  agents: {
    nextAvailableAt: '下次可用',
    preferredModelId: '首选模型',
    effectiveModelId: '实际模型',
    fallbackModelId: '备用模型',
    exclusionReason: '排除原因',
  },
  'library/docs': { searchableVersion: '可检索版本', indexState: '索引状态', consumers: '引用方' },
  incidents: {
    sourceState: '原任务状态',
    retryCount: '重试次数',
    affectedZones: '涉及区域',
    nextCheck: '复核时间',
    muteUntil: '静音截止',
  },
  deliveries: {
    ackState: '接收回执',
    handlingState: '处理回执',
    readAt: '阅读时间',
    blockedReason: '受阻原因',
  },
  foundry: { jobId: '构建作业', deadline: '截止时间', blockedReason: '等待原因', nextAction: '下一步' },
  releases: {
    supportedUntil: '旧版支持期',
    volumeReadable: '旧卷可读',
    switchAt: '订阅切换',
    rollbackTarget: '回退目标',
  },
  'business-intents': { effect: '业务结果', evidenceRefs: '结果凭证', nextCheck: '下次核实' },
  'input-snapshots': { accepted: '纳入', duplicates: '重复', excluded: '排除', missing: '缺失' },
  runs: { nodes: '步骤', blockedBy: '当前等待', outputs: '交付', missing: '尚未核实' },
  changes: { affectedVersions: '受影响版本', blocked: '未同步原因', verificationPlan: '验证方案' },
  candidates: { reviewerAgentId: '评估人', deadline: '处理期限', duplicateRefs: '重复候选' },
  'expected-runs': { periodKey: '应办期次', actualRunId: '对应批次', missingReason: '漏办原因' },
}
export function Evidence({ k, r }: { k: string; r: Row }) {
  const fields: Row = evidence[k]
  if (!fields) return null
  return (
    <details open={['handover-receipts', 'backups', 'devices'].includes(k)}>
      <summary>状态核对</summary>
      <dl>
        {Object.keys(fields).map((f) => (
          <div className="pair" key={f}>
            <dt>{fields[f]}</dt>
            <dd>{r[f] == null ? '待核实' : pretty(r[f])}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}
export function Usage() {
  const { data, go, errors } = useTown()
  const [by, group] = useState('agentId'),
    [day, date] = useState(''),
    [name, pick] = useState('')
  const rows = data.requests || []
  useEffect(() => {
    if (!demo && !legacy) void loadRows('requests', day ? '?from=' + day + '&to=' + day : '')
  }, [day])
  const key = (r: Row) => String(r[by] || '未知')
  const buckets: Row = {}
  for (const row of rows)
    buckets[key(row)] = (buckets[key(row)] || 0) + Number(row.tokens ?? row.totalTokens ?? 0)
  const max = Math.max(1, ...Object.values(buckets))
  const label = (s: string) =>
    by === 'agentId'
      ? data.agents?.find((x) => x.id === s)?.title || s
      : by === 'zoneId'
        ? zoneName(s, data.zones)
        : s
  return (
    <div className="stack">
      <div className="row nowrap">
        <select
          value={by}
          onChange={(e) => {
            group(e.target.value)
            pick('')
          }}
        >
          {Object.entries({ agentId: '按镇民', zoneId: '按区域', model: '按模型', purpose: '按用途' }).map(
            ([k, t]) => (
              <option key={k} value={k}>
                {t}
              </option>
            ),
          )}
        </select>
        {!demo && (
          <input aria-label="用量日期" type="date" value={day} onChange={(e) => date(e.target.value)} />
        )}
        <small>已载入 {rows.length} 笔</small>
      </div>
      {errors.requests && <small>{errors.requests}</small>}
      {Object.entries(buckets)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => (
          <button className="row nowrap" key={k} onClick={() => pick(k === name ? '' : k)}>
            <b style={{ minWidth: 88 }}>{label(k)}</b>
            <progress value={v} max={max} />
            {short(v)}
          </button>
        ))}
      {name &&
        rows
          .filter((x) => key(x) === name)
          .map((x) => (
            <button key={x.id} className="entry" onClick={() => go('requests', x.id)}>
              {x.title}
              <small>{x.cost || x.time}</small>
            </button>
          ))}
    </div>
  )
}
export function Diagnostics() {
  const { data, go } = useTown()
  const items = [
    ['zones', '可用区域', data.zones?.filter((x) => x.state === 'ONLINE')],
    [
      'agents',
      '可选验收人员',
      data.agents?.filter((x) => x.state !== 'OFFLINE' && /验收|review/i.test(x.role)),
    ],
    ['models', '模型就绪', data.models?.filter((x) => x.state === 'READY')],
    ['depot', '已登记材料', data.depot],
    ['spend-mandates', '费用授权', data['spend-mandates']?.filter((x) => x.state === 'ACTIVE')],
  ] as const
  useEffect(() => {
    if (!demo) for (const [k] of items) if (!data[k]) void loadRows(k)
  }, [])
  return (
    <div className="stack">
      <h3>自动运行前核对</h3>
      <small>仅统计当前载入数据。任务能否独立完成以计划就绪检查为准。</small>
      {items.map(([k, t, v]) => (
        <button className="entry" key={k} onClick={() => go(k)}>
          {t}
          <small>{v?.length || '待核实'} ›</small>
        </button>
      ))}
      <button className="action" onClick={() => go('campaigns')}>
        逐项检查计划
      </button>
    </div>
  )
}
