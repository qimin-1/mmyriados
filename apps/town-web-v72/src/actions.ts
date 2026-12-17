import { demo, legacy, now, Row, safe, titles, uid } from './domain'
import { town } from './store'
import { enc, endpoint, loadRows, request, snapshot } from './transport'
import catalog from './catalog.json'
export const schema: Row = catalog
const names: Row = {}
for (const pair of `create 新建|edit 修改|delete 退役或移除|setup 初次认领|login 登录|logout 退出|change-password 修改密码|logout-all 退出全部设备|save-step 保存进度|install-uv 安装运行环境|recheck 重新核对|finish 结束|preview 预览|restore 恢复|request 申请|revoke 撤销|rotate 轮换|impact 影响范围|disable 停用|test 测试|fetch-models 拉取模型|resume-fetch 继续拉取|import-models 导入模型|probe 体检|clone 复制|unban 解除限制|enable 启用|preview-switch 切换预演|diagnostic-preview 体检预览|test-chat 测试对话|reorder 调整顺序|compare 比较|price 价格规则|topup 增额|reset 重置|reserve-grant 授予储备|import-statement 导入账单|reconcile 核实结果|pause 暂停|resume 恢复|revise 修订|set-duty 设置值班|return-duty 结束值班|recall 召回|handover-preview 交接预演|handover 交接|retire 退役|abort 中止|publish 发布|rollback 回退|invite 邀请|archive 归档|export 导出|merge-preview 合并预览|merge 合并|cancel-merge 取消合并|validate 校验|publish-plan 发布计划|start 启动|run-now 立即运行|review 验收|cancel 取消|roll 滚动更新|clarify 补充信息|repeat-preview 重办预览|repeat 重新办理|assign 派工|reassign 改派|retry 重试|inspect 检查|refresh 刷新|decide 审批|withdraw 撤回|remind-later 稍后提醒|request-info 补充资料|simulate 模拟|skip-next 跳过下次|trigger-now 立即触发|drain 排空|restart 重启|quarantine 隔离|move 移动|upgrade-preview 升级预览|upgrade 升级|retire-preview 退役预览|verify 核验|trial 试单|request-publish 申请发布|activate 激活|wish 许愿造区|import-repo 导入仓库|import-package 导入包|select 选择方案|build 开始构建|uploads 上传文件|cleanup-preview 清理预览|cleanup 清理|pin 置顶|unpin 取消置顶|rename 更名|share 分享|revoke-share 取消分享|upload 导入文档|reindex 重建索引|replace 更换|resolve-conflict 解决冲突|deprecate 弃用|correct-score 修正评分|retest 复测|hunt 搜寻|sync 同步|ignore-until 暂时忽略|correction 追加更正|preview-blast 影响预演|confirm-relation 确认关联|mark-unrelated 排除关联|diagnose 诊断|request-approval 发起审批|apply 应用|pair 开始配对|confirm-pair 确认设备|exchange 兑换|split 拆分|snooze 稍后提醒|done 已办|stop-series 停止系列|dismiss 忽略|delegate 委托|accept 接手|decline 拒绝|reschedule 改期|change-device 更换设备|report-done 回报完成|stop 停止|return 交还|bind-owner 绑定主人|mute-until 临时静音|unmute 取消静音|check-source 核对来源|claim 认领|heal 修复|escalate 升级处理|resolve 解决|reopen 重新打开|restore-preview 恢复预演|drill 演练|check 检查|resume-preview 放行预览|confirm 确认|check-and-open 核实并打开|correction-preview 更正预演|correct 更正|redeliver 补交|recover-preview 补办预演|recover 补办|contribute 发言|save 保存配置`.split(
  '|',
)) {
  const [k, v] = pair.split(' ')
  names[k] = v
}
export const nameOf = (a: string) => names[a.replace(/^\+/, '')] || a
export function actions(k: string, row?: Row): string[] {
  const s = schema[k]
  if (!s || row?.noRef) return []
  if (legacy)
    return (
      (
        (row
          ? {
              tasks: ['heal'],
              approvals: ['decide'],
              zones: ['pause', 'resume'],
              agents: ['recall', 'abort'],
              schedules: ['trigger-now'],
            }
          : { tasks: ['create'], foundry: ['+wish', '+import-repo'] }) as Row
      )[k] || []
    )
  const ops = s.ops,
    acts = s.actions.filter((a: string) => a.startsWith('+') === !row && a !== '+exchange')
  const all = [
    ...(!row && ops.includes('C') ? ['create'] : []),
    ...acts,
    ...(row && ops.includes('P') ? ['edit'] : []),
    ...(row && ops.includes('D') ? ['delete'] : []),
  ]
  return all
    .filter((a) => a !== 'resume' || !demo || row?.state === 'PAUSED')
    .filter((a) => a !== 'pause' || row?.state !== 'PAUSED')
    .filter((a) => k !== 'approvals' || !demo || row?.state === 'PENDING')
}
export interface Command {
  k: string
  a: string
  r?: Row
  seed?: Row
}
const fields: Row = {
  tasks: 'title! objective! zoneId! capability! acceptance! agentId! campaignId tokenLimit deadline inputs',
  campaigns: 'title! rawGoal! ownerAgentId! scope! trigger! metrics! stopRule! reviewAt! budget! notify!',
  schedules: 'title! timezone! mode! expression runAt targetRef! misfire! zoneId tokenLimit kind!',
  intakes: 'sourceRef! goal! acceptance! capabilityHint inputs deadline',
  agents: 'displayName! role! zoneId! modelId shift supervisorId',
  zones: 'displayName maxActionSlots',
  models: 'endpointId! name! kind! priority tags',
  endpoints: 'name! protocol! baseUrl! secretRef',
  prompts: 'content!',
  conversations: 'title! agentId! participants',
  'vault/secrets': 'displayName! purpose! secret!',
  permissions: 'subjectRef! resource! action! validTo!',
  preferences: 'scope key! value!',
  'spend-mandates': 'channelScope! purposes! currency! perCall! perDay! mode! validTo! approvalId',
  changes: 'subjectRef! changes! scope! reason!',
  blackboard: 'entryKey! content! sourceRef scope',
  horizons: 'scope content',
  'war-rooms': 'title! participants!',
  'sensor-rules': 'name! scope! condition! duration recovery quiet',
  concierge: 'title! kind! trigger! notify',
  devices: 'name scope',
  channels: 'name! kind! secretRef quiet priority',
  'library/docs': 'title! sourceRef! tags scope',
  'library/memories': 'content! scope',
  'library/playbooks': 'title! problem! solution! sourceRef',
  skills: 'title! sourceRef! scope',
  privacy: 'subjectRef! scope! kind!',
  incidents: 'ownerAgentId deadline impact',
  'tasks/review': 'verdict! evidenceRefs! feedback',
  'approvals/decide': 'verdict! note',
  'war-rooms/decide': 'verdict! note',
  'decision-items/check-and-open': 'factsDigest! decisionRev!',
  'schedules/preview': 'timezone! mode! expression runAt targetRef! misfire!',
  'spend-mandates/preview': 'channelScope! purposes! currency! perCall! perDay! mode! validTo!',
  'bootstrap/save-step': 'step! value!',
  'backups/export': 'scope! protectionRef! previewDigest expectedVersion',
  'backups/restore': 'backupId! protectionRef! previewDigest! expectedVersion!',
  'backups/restore-preview': 'backupId! protectionRef!',
  'restore-cases/resume': 'scope! previewDigest! takeoverRef! confirmationRef!',
  'deliveries/retry': 'reason! absenceEvidenceRef!',
  'business-intents/repeat': 'reason! previewDigest! confirmationRef! approvalId',
  'models/probe': 'tests! diagnosticBudget! sampleRef',
  'tasks/assign': 'agentId! reason',
  'tasks/reassign': 'newAgentId! reason! handoverPolicy!',
  'intakes/clarify': 'answers! reason!',
  'changes/apply': 'previewDigest! approvalId batchPlan!',
  'quota/topup': 'scopeType! scopeId! amount! ledgerDate! reason! expiresAt',
  'foundry/wish': 'wish! requiredCapabilities! acceptance! limits! sourceRef',
  'foundry/import-repo': 'repoUrl!',
  'config/save': 'key! value!',
  'config/preview': 'key! value!',
  'auth/change-password': 'oldPassword! newPassword!',
  'library/playbooks/correct-score': 'delta! reason',
  'endpoints/clone': 'newEndpointId! displayName!',
  'models/clone': 'targetEndpointId! newModelId!',
  'quota/reserve-grant': 'scopeType! scopeId! amount!',
  'quota/import-statement': 'entries!',
  'quota/reconcile': 'entries!',
  'tasks/inspect': 'reviewerAgentId! zoneId! probeType',
  'campaigns/validate': 'graph!',
  'campaigns/publish-plan': 'graph!',
  'campaigns/merge-preview': 'sourceCampaignId!',
  'campaigns/merge': 'sourceCampaignId! previewDigest reason',
  'business-intents/reconcile': 'observedState! reason',
  'deliveries/reconcile': 'outcome! reason',
  'library/docs/upload': 'title! content! category',
  'skills/ignore-until': 'until!',
  'archives/correction': 'correctionOf! content! reason',
  'nexus/preview-blast': 'nodeId! maxDepth',
  'nexus/confirm-relation': 'edgeId!',
  'nexus/mark-unrelated': 'edgeId!',
  'nexus/diagnose': 'targetRef',
  'changes/verify': 'previewDigest!',
  'devices/pair': 'deviceType',
  'input-snapshots/correction-preview': 'candidates!',
  'input-snapshots/correct': 'candidates! reason!',
  'resource-conflicts/resolve': 'selectedAction! currentFactRev! reason',
  'config/restore': 'targetRev!',
  'foundry/import-package': 'wishKey! packageDigest! sourceRef!',
  'zones/upgrade': 'releaseId!',
  'releases/trial': 'trialRef! capability',
  'depot/share': 'recipientRef!',
  'incidents/create': 'fingerprint! severity ownerAgentId deadline impact',
}
const shared: Row = {
  move: 'gridX! gridZ!',
  request: fields.permissions,
  'set-duty': 'shift!',
  'mute-until': 'validTo! reason',
  'test-chat': 'content!',
  contribute: 'content!',
  rename: 'name!',
  rotate: 'secret!',
  invite: 'participants!',
  handover: 'newAgentId! reason!',
  pair: 'name! scope!',
  'confirm-pair': 'pairId! confirmationRef!',
  'resume-preview': 'scope!',
  snooze: 'runAt!',
  price: 'currency! input! output!',
  reschedule: 'runAt!',
  select: 'candidateId!',
  'import-package': 'sourceRef!',
  upload: 'sourceRef!',
  replace: 'sourceRef!',
  delegate: 'agentId!',
  'change-device': 'deviceId!',
  'bind-owner': 'confirmationRef!',
  merge: 'targetRef! reason',
  export: 'scope',
  preview: 'scope',
  resolve: 'reason!',
  correct: 'content!',
  correction: 'content! reason!',
  hunt: 'goal!',
  'request-info': 'note!',
  'remind-later': 'runAt!',
  decide: 'verdict! note',
  apply: 'previewDigest!',
  rollback: 'targetRef! reason!',
  reorder: 'order!',
  'import-models': 'order!',
  test: 'content',
  compare: 'targetRef!',
  verify: 'evidenceRefs',
  trial: 'inputs',
  restore: 'targetRef!',
  reconcile: 'reason',
  revise: 'changes!',
  reset: 'scope reason!',
  publish: 'reason',
  resume: 'reason',
  pause: 'reason',
  cancel: 'reason!',
  delete: 'reason!',
  return: 'note',
  reject: 'reason!',
  approve: 'note',
}
export function keys({ k, a }: Command): string[] {
  const verb = a.replace(/^\+/, '')
  const text =
    fields[k + '/' + verb] ?? (['edit', 'create'].includes(verb) ? fields[k] : shared[verb]) ?? ''
  return text ? text.split(' ') : []
}
export const fieldNames: Row = {
  title: '标题',
  objective: '要完成什么',
  zoneId: '负责区域',
  capability: '所需能力',
  acceptance: '验收条件',
  agentId: '执行镇民',
  campaignId: '关联目标',
  tokenLimit: '算力上限',
  deadline: '截止时间',
  inputs: '材料引用',
  rawGoal: '目标原话',
  ownerAgentId: '负责人',
  scope: '作用范围',
  trigger: '触发条件',
  metrics: '衡量指标',
  stopRule: '何时停止',
  reviewAt: '下次复盘',
  budget: '预算',
  notify: '通知方式',
  timezone: '时区',
  mode: '模式',
  expression: 'Cron 表达式',
  runAt: '指定时间',
  targetRef: '目标引用',
  misfire: '漏跑处理',
  kind: '类别',
  sourceRef: '来源引用',
  goal: '需求说明',
  capabilityHint: '建议能力',
  displayName: '显示名',
  role: '岗位',
  modelId: '模型',
  shift: '班次',
  supervisorId: '上级',
  maxActionSlots: '并发工位',
  endpointId: '模型渠道',
  name: '名称',
  priority: '优先级',
  tags: '标签',
  protocol: '协议',
  baseUrl: '服务地址',
  secretRef: '密钥代号',
  content: '正文',
  participants: '参与人',
  purpose: '用途',
  secret: '一次性提交的值',
  subjectRef: '对象引用',
  resource: '资源',
  action: '动作',
  validTo: '有效期至',
  key: '配置项',
  value: '值',
  channelScope: '渠道范围',
  purposes: '用途',
  currency: '货币',
  perCall: '单次上限',
  perDay: '每日上限',
  approvalId: '审批编号',
  changes: '变更内容',
  reason: '原因',
  entryKey: '条目名称',
  condition: '触发条件',
  duration: '持续秒数',
  recovery: '恢复条件',
  quiet: '免打扰',
  problem: '问题',
  solution: '解法',
  impact: '影响',
  verdict: '决定',
  evidenceRefs: '证据编号',
  feedback: '反馈',
  note: '备注',
  factsDigest: '事实摘要',
  decisionRev: '决策版本',
  step: '步骤',
  protectionRef: '保护配置引用',
  previewDigest: '预演摘要',
  expectedVersion: '预期版本',
  backupId: '备份编号',
  takeoverRef: '接管证明',
  confirmationRef: '确认引用',
  absenceEvidenceRef: '未送达证据',
  tests: '测试项目',
  diagnosticBudget: '体检预算',
  sampleRef: '样本',
  newAgentId: '接手镇民',
  handoverPolicy: '交接方式',
  answers: '补充答复',
  batchPlan: '批次计划',
  scopeType: '费用范围',
  scopeId: '范围编号',
  amount: '增量',
  ledgerDate: '账日',
  expiresAt: '失效时间',
  wish: '希望建设什么',
  requiredCapabilities: '所需能力',
  limits: '约束',
  repoUrl: '仓库地址',
  gridX: '横坐标',
  gridZ: '纵坐标',
  pairId: '配对编号',
  candidateId: '方案编号',
  deviceId: '设备',
  order: '排序后的编号',
  oldPassword: '原密码',
  newPassword: '新密码',
  delta: '评分调整幅度（如 -0.2）',
  newEndpointId: '新渠道编号',
  targetEndpointId: '目标渠道',
  newModelId: '新模型编号',
  reviewerAgentId: '验收镇民',
  probeType: '检查类型',
  graph: '流程计划',
  sourceCampaignId: '源目标',
  observedState: '观察结论',
  outcome: '核实结果',
  until: '忽略至',
  correctionOf: '被更正事件',
  nodeId: '节点',
  maxDepth: '深度',
  edgeId: '关联边',
  candidates: '候选材料',
  selectedAction: '选定处理',
  currentFactRev: '当前事实版本',
  targetRev: '目标版本',
  releaseId: '目标版本',
  wishKey: '造区标识',
  packageDigest: '包摘要',
  fingerprint: '指纹',
  severity: '级别',
  recipientRef: '接收方',
  input: '输入单价',
  output: '输出单价',
  category: '分类',
  deviceType: '设备类型',
}
export const refs: Row = {
  agentId: 'agents',
  newAgentId: 'agents',
  supervisorId: 'agents',
  ownerAgentId: 'agents',
  reviewerAgentId: 'agents',
  zoneId: 'zones',
  modelId: 'models',
  endpointId: 'endpoints',
  targetEndpointId: 'endpoints',
  campaignId: 'campaigns',
  sourceCampaignId: 'campaigns',
  deviceId: 'devices',
  backupId: 'backups',
}
export const numbers =
  'delta budget priority tokenLimit maxActionSlots perCall perDay duration amount decisionRev expectedVersion gridX gridZ diagnosticBudget maxDepth targetRev correctionOf'.split(
    ' ',
  )
export const dates = 'deadline reviewAt runAt validTo expiresAt until'.split(' ')
export const arrays =
  'acceptance metrics participants tests purposes inputs tags evidenceRefs answers requiredCapabilities order'.split(
    ' ',
  )
export const jsons = ['changes', 'limits', 'batchPlan', 'entries', 'candidates', 'graph', 'selectedAction']
function toLocalInput(v: any): string {
  if (typeof v !== 'string' || !v) return ''
  const d = new Date(v)
  if (!Number.isFinite(d.getTime())) return ''
  return d.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace(' ', 'T').slice(0, 16)
}
function editFieldVal(k: string, n: string, r?: Row): any {
  if (!r) return undefined
  if (k === 'campaigns' && (n === 'scope' || n === 'stopRule') && r[n] != null) {
    let obj = r[n]
    for (let i = 0; i < 3; i += 1) {
      if (typeof obj === 'string' && obj.trim().startsWith('{')) {
        try { obj = JSON.parse(obj) } catch { break }
      } else if (obj && typeof obj === 'object') {
        obj = n === 'scope' ? (obj.note ?? obj.target ?? '') : (obj.rule ?? '')
      } else break
    }
    return obj
  }
  if (r[n] !== undefined && r[n] !== null) {
    if (dates.includes(n)) return toLocalInput(r[n])
    if (k === 'endpoints' && n === 'name' && r.displayName) return r.displayName
    if (k === 'library/playbooks' && n === 'title' && r.pitfallWarning) return r.pitfallWarning
    if (k === 'skills' && n === 'title' && r.displayName) return r.displayName
    if (k === 'schedules' && n === 'title' && r.wakeReason) return r.wakeReason
    return r[n]
  }
  const spec = r.objectiveSpec && typeof r.objectiveSpec === 'object' ? r.objectiveSpec : {}
  const map: Row = {
    tasks: { objective: spec.objective, capability: spec.capability, acceptance: spec.acceptance, zoneId: r.targetZoneId, tokenLimit: r.virtualTokenLimit, deadline: toLocalInput(r.deadline ?? spec.deadline) },
    campaigns: {
      rawGoal: r.userRawGoal,
      trigger: typeof r.triggerSpec === 'object' ? (r.triggerSpec.expression ?? '') : r.triggerSpec,
      metrics: r.outcomeMetricsJson?.metrics ?? r.outcomeMetricsJson,
      stopRule: typeof r.stopRule === 'object' ? (r.stopRule.rule ?? '') : r.stopRule,
      reviewAt: toLocalInput(r.reviewAt),
      budget: r.dailyTokenBudget,
      notify: typeof r.notification === 'object' ? (r.notification.channel ?? '') : r.notification,
      scope: typeof r.scope === 'object' ? (r.scope.note ?? '') : r.scope,
    },
    schedules: { title: r.wakeReason, mode: r.cronExpr ? 'CRON' : (r.mode ?? 'ONCE'), expression: r.cronExpr, targetRef: r.targetAgentId, tokenLimit: r.perRunTokenBudget, misfire: r.misfire },
    endpoints: { name: r.displayName, protocol: r.protocolType, baseUrl: r.baseUrl, secretRef: r.apiKeyVaultRef },
    models: { name: r.modelName, kind: r.modelKind, priority: r.priorityWeight, tags: r.routingTags },
    'library/playbooks': { title: r.pitfallWarning, problem: r.whenScenario, solution: r.provenSolution ?? r.doRule },
    skills: { title: r.displayName, sourceRef: r.fullSkillMarkdown, scope: r.domainCategory },
    prompts: { content: r.activePromptText ?? r.content ?? r.text ?? r.templateBody },
    'sensor-rules': { condition: r.conditions?.expression ?? r.conditions, duration: r.durationSec, quiet: r.silenceSec, scope: r.scope?.target ?? r.scope },
    concierge: { kind: r.category, trigger: toLocalInput(r.nextDueAt) },
    devices: { name: r.label },
    incidents: { ownerAgentId: r.ownerRef, deadline: toLocalInput(r.dueAt) },
  }
  return map[k]?.[n]
}
export function defaults(cmd: Command) {
  const { k, r, a, seed } = cmd
  const init: Row = {
    timezone: 'Asia/Shanghai',
    currency: 'CNY',
    mode: k === 'schedules' ? 'CRON' : k === 'spend-mandates' ? 'STANDING' : '',
    kind: k === 'schedules' ? 'USER_CUSTOM' : k === 'models' ? 'CHAT' : k === 'concierge' ? 'REMINDER' : k === 'privacy' ? 'EXPORT' : '',
    protocol: k === 'endpoints' ? 'OPENAI_COMPAT' : '',
    expression: k === 'schedules' ? '0 8 * * *' : '',
    misfire: 'SKIP',
    handoverPolicy: 'WAIT',
    limits: '{}',
    notify: 'INBOX',
    ledgerDate: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }),
    scopeType: k === 'quota' ? 'ZONE' : 'TOWN',
    deviceType: k === 'devices' ? 'ANDROID_PIXEL_APP' : '',
    validTo: '',
    verdict: '',
    reason: '',
    delta: '-0.2',
  }
  const out: Row = {}
  for (const key of keys(cmd)) {
    const n = key.replace('!', '')
    const fromRow = a === 'edit' ? editFieldVal(k, n, r) : ['factsDigest', 'decisionRev', 'evidenceRefs'].includes(n) ? r?.[n] : undefined
    const val = seed?.[n] ?? fromRow ?? init[n] ?? ''
    out[n] = val == null ? '' : Array.isArray(val) ? val.join('\n') : typeof val === 'object' ? (Object.keys(val).length ? JSON.stringify(val) : '') : val
  }
  return out
}
export function build(c: Command, values: Row, advanced: string): Row {
  const { k, a, r } = c,
    body: Row = JSON.parse(advanced || '{}')
  if (!body || Array.isArray(body) || typeof body !== 'object') throw Error('附加参数必须是 JSON 对象')
  for (const key of keys(c)) {
    const n = key.replace('!', ''),
      v = String(values[n] ?? '').trim()
    if (!v) {
      if (key.endsWith('!') && a !== 'edit') throw Error('请填写' + fieldNames[n])
      continue
    }
    body[n] = numbers.includes(n)
      ? Number(v)
      : dates.includes(n)
        ? new Date(v).toISOString()
        : arrays.includes(n)
          ? v
              .split(/[\n,，]/)
              .map((x) => x.trim())
              .filter(Boolean)
          : jsons.includes(n)
            ? JSON.parse(v)
            : n === 'value' && k === 'config'
              ? JSON.parse(v)
              : v
    if (a === 'edit' && JSON.stringify(r?.[n]) === JSON.stringify(body[n])) delete body[n]
  }
  if (a === 'edit' && !Object.keys(body).length) throw Error('还没有修改内容')
  if (k === 'schedules' && ['create', '+preview'].includes(a)) {
    if (body.mode === 'ONCE') {
      delete body.expression
      if (!body.runAt) throw Error('请选择时间')
    } else if (!body.expression) throw Error('请填写时间表达式')
  }
  if (k === 'tasks' && a === 'review') {
    if (body.verdict === 'REJECT' && !body.feedback) throw Error('请填写返工意见')
    body.attempt = r?.attempt
  }
  if (k === 'approvals' && a === 'decide') {
    if (!legacy && !r?.actionHash) throw Error('缺少审批快照，请重新加载')
    body.actionHash = r?.actionHash
  }
  if (k === 'tasks' && a === 'review' && !demo && r?.attempt == null)
    throw Error('缺少任务轮次，请先刷新详情')
  if (r?.version != null && a !== 'edit' && !legacy) body.expectedVersion = r.version
  if (k === 'business-intents' && a === 'repeat') body.originalIntentId = r?.id
  if (k === 'deliveries') body.deliveryId = r?.id
  if (k === 'restore-cases') body.restoreId = r?.id
  if (k === 'intakes' && a === 'clarify') body.intakeId = r?.id
  return body
}
function local({ k, a, r }: Command, params: Row) {
  const b = safe(params),
    { data, update, set, record } = town(),
    verb = a.replace(/^\+/, '')
  const log = (txt: string) => {
    record('[LOCAL] ' + txt)
    return { simulation: true, summary: txt }
  }
  const id = uid(),
    rows = data[k] || []
  if (/preview|simulate|impact|compare|validate|inspect/.test(a))
    return {
      previewDigest: 'demo-' + id.slice(0, 8),
      simulation: true,
      summary: '本地预览 · 不执行',
      target: r?.title || titles[k],
      params: b,
    }
  if (k === 'config' && a === 'save') {
    if (b.key === 'global.autonomy_mode') set({ health: { ...town().health, mode: b.value } })
    update(k, [{ id: b.key, ...b }, ...rows.filter((x) => x.id !== b.key)])
    return log('已更新沙盘设置')
  }
  if (verb === 'create' || verb === 'wish') {
    const title = b.title || b.displayName || b.name || b.goal || b.wish || b.entryKey || b.key || titles[k]
    const item = {
      ...b,
      id,
      title,
      state: k === 'tasks' ? 'QUEUED' : k === 'schedules' ? 'ACTIVE' : 'DRAFT',
      desc: b.objective || b.rawGoal || b.expression || b.role || '本地草稿',
      time: now(),
      version: 1,
      ...(k === 'tasks' ? { attempt: 1, simulationStep: 0 } : {}),
    }
    update(k, [item, ...rows])
    if (k === 'tasks') simulateTask(item)
    return { ...log('已加入沙盘 · ' + title), id }
  }
  if (a === '+topup' && rows.length && b.amount > 0) {
    update(k, [{ ...rows[0], limit: rows[0].limit + b.amount }, ...rows.slice(1)])
    return log('已增加沙盘额度')
  }
  if (r) {
    if (k === 'decision-items' && a === 'check-and-open' && r.state === 'OPEN') {
      update('approvals', [
        {
          id,
          title: r.title,
          version: 1,
          state: 'PENDING',
          actionHash: 'demo-' + id,
          impact: r.impact,
          desc: '来自待决定事项 · 需正式审批',
        },
        ...data.approvals,
      ])
      update(
        k,
        rows.map((x) => (x.id === r.id ? { ...x, state: 'AWAITING_APPROVAL', approvalId: id } : x)),
      )
      return log('已转入正式审批')
    }
    const status: Row = {
      pause: 'PAUSED',
      resume: 'ACTIVE',
      start: 'ACTIVE',
      enable: 'ACTIVE',
      disable: 'PAUSED',
      retire: 'ARCHIVED',
      delete: 'ARCHIVED',
      archive: 'ARCHIVED',
      resolve: 'RESOLVED',
      reopen: 'OPEN',
      done: 'COMPLETED',
      cancel: 'CANCELLED',
      revoke: 'REVOKED',
      withdraw: 'CANCELLED',
      publish: 'PUBLISHED',
      assign: 'QUEUED',
      reassign: 'QUEUED',
      accept: 'ACTIVE',
      decline: 'REJECTED',
      dismiss: 'ARCHIVED',
      review: b.verdict === 'APPROVE' ? 'COMPLETED' : 'QUEUED',
      decide: b.verdict === 'APPROVE' ? 'APPROVED' : 'REJECTED',
      return: 'WAITING',
    }
    if (status[a] || ['edit', 'rename', 'pin', 'unpin'].includes(a)) {
      const row = {
        ...r,
        ...(a === 'edit' ? b : {}),
        title: b.name || b.title || b.displayName || r.title,
        state: status[a] || r.state,
        version: r.version + 1,
        agentId: b.newAgentId || b.agentId || r.agentId,
        pinned: a === 'pin' || (a !== 'unpin' && r.pinned),
        lastNote: b.note || b.reason,
      }
      update(
        k,
        rows.map((x) => (x.id === r.id ? row : x)),
      )
      if (k === 'tasks' && a === 'review' && b.verdict === 'APPROVE') {
        update(
          'handover-receipts',
          data['handover-receipts'].map((x) =>
            x.taskId === r.id
              ? { ...x, state: 'VERIFIED', timeline: [...(x.timeline || []), now() + ' 验收通过'] }
              : x,
          ),
        )
        update(
          'archives',
          data.archives.map((x) => (x.id === 'proof-' + r.id ? { ...x, state: 'VERIFIED' } : x)),
        )
      }
      if (k === 'approvals' && a === 'decide')
        update(
          'decision-items',
          data['decision-items'].map((x) => (x.approvalId === r.id ? { ...x, state: row.state } : x)),
        )
      if (
        k === 'tasks' &&
        (['resume', 'assign', 'reassign', 'edit'].includes(a) || (a === 'review' && b.verdict === 'REJECT'))
      )
        simulateTask(row)
      return log(r.title + ' · ' + nameOf(a))
    }
  }
  update('jobs', [
    {
      id,
      title: titles[k] + ' · ' + nameOf(a),
      desc: '演练记录，未交给服务器',
      params: b,
      state: 'DRAFT',
      time: now(),
    },
    ...data.jobs,
  ])
  return log('已登记在后台作业 · 未执行真实动作')
}
const handles = new Map<string, number>()
export function reviveDemo() {
  if (!demo) return
  for (const row of town().data.tasks || [])
    if (row.simulationStep != null && ['QUEUED', 'RUNNING', 'ACTIVE'].includes(row.state)) simulateTask(row)
}
function simulateTask(r: Row) {
  clearInterval(handles.get(r.id))
  let step = (r.simulationStep || 0) % 5
  const handle = window.setInterval(() => {
    const { paused, data, update, record } = town()
    const item = data.tasks.find((x) => x.id === r.id)
    if (!item || !['QUEUED', 'RUNNING', 'ACTIVE'].includes(item.state) || item.version !== r.version) {
      clearInterval(handle)
      return
    }
    if (paused || document.hidden) return
    const stage = ['read.input', 'match.zone', 'agent.run', 'collect.evidence', 'await.review'][step]
    record('[SIM] ' + stage + '  ' + (step === 4 ? 'WAIT' : 'RUN'))
    const worker = data.agents.find((x) => x.id === item.agentId)
    if (worker && step === 1 && worker.zoneId !== item.zoneId) {
      const link = {
        id: 'route-' + item.id,
        title: item.title,
        desc: '演示 · 工单交接',
        upstream: worker.zoneId,
        downstream: item.zoneId,
        taskId: item.id,
        kind: 'TOOL_CALL',
        state: 'RECEIVED',
        timeline: [now() + ' 交出工单', now() + ' 目的地收件'],
      }
      update(
        'handover-receipts',
        [link, ...data['handover-receipts'].filter((x) => x.id !== link.id)].slice(0, 30),
      )
    }
    if (worker && step === 2)
      update(
        'agents',
        data.agents.map((x) =>
          x === worker ? { ...x, zoneId: item.zoneId, state: 'RUNNING', activeTaskId: item.id } : x,
        ),
      )
    if (worker && step === 4 && worker.activeTaskId === item.id)
      update(
        'agents',
        data.agents.map((x) => (x === worker ? { ...x, state: 'IDLE', activeTaskId: null } : x)),
      )
    if (step === 4) {
      const proof = {
        id: 'proof-' + item.id,
        taskId: item.id,
        title: item.title + ' · 演示轨迹',
        state: 'REVIEW',
        desc: '仅为模拟记录，不代表完成真实工作',
        timeline: item.timeline,
      }
      update('archives', [proof, ...data.archives.filter((x) => x.id !== proof.id)])
      update(
        'handover-receipts',
        data['handover-receipts'].map((x) =>
          x.taskId === item.id
            ? { ...x, state: 'HANDLED', timeline: [...x.timeline, now() + ' 抵达验收环节'] }
            : x,
        ),
      )
    }
    const next = {
      ...item,
      stage,
      simulationStep: step + 1,
      ...(step === 4 ? { evidenceRefs: ['proof-' + item.id] } : {}),
      timeline: [...(item.timeline || []), now() + '  ' + stage],
      state: step === 4 ? 'VERIFY_PENDING' : 'RUNNING',
    }
    update(
      'tasks',
      data.tasks.map((x) => (x.id === r.id ? next : x)),
    )
    if (step++ === 4) clearInterval(handle)
  }, 2200)
  handles.set(r.id, handle)
}
export async function dispatch(c: Command, b: Row, key: string) {
  const { k, a, r } = c
  if (demo) return local(c, b)
  let path =
    endpoint(k, true) +
    (r ? '/' + enc(r.id) : '') +
    (['edit', 'delete', 'create', 'save'].includes(a) ? '' : '/' + a.replace(/^\+/, ''))
  if (k === 'config' && ['save', '+preview'].includes(a))
    b = { changes: { [b.key]: b.value }, previewDigest: b.previewDigest }
  if (legacy) {
    if (k === 'tasks' && a === 'create')
      b = {
        title: b.title,
        targetZoneId: b.zoneId,
        assignedAgentId: b.agentId,
        reviewerAgentId: b.reviewerAgentId,
        virtualTokenLimit: b.tokenLimit,
        objectiveSpec: { objective: b.objective, capability: b.capability, acceptance: b.acceptance },
      }
    if (k === 'approvals') b = { decision: b.verdict === 'APPROVE' ? 'APPROVED' : 'REJECTED', note: b.note }
    if (a === '+wish') b = { wishText: b.wish }
  }
  const res = await request(
    path,
    a === 'edit' || a === 'save' ? 'PATCH' : a === 'delete' ? 'DELETE' : 'POST',
    b,
    key,
    legacy ? undefined : (r?.version ?? (k === 'config' && a === 'save' ? town().data.config?.[0]?.version : undefined)),
  )
  town().record('[ACK] ' + k + '.' + a + '  ' + (res.state || 'received'))
  if (k !== 'auth') void loadRows(k)
  if (['zones', 'agents', 'config'].includes(k)) void snapshot()
  return safe(res)
}
