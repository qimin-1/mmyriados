import { zones, type Row, type RecordsByTab, titles, groups } from './domain'
export function fixtures(): RecordsByTab {
  const d: RecordsByTab = Object.fromEntries([...new Set(Object.values(groups).flat())].map((k) => [k, []]))
  const add = (k: string, title: string, state: string, desc: string, more: Row = {}) => {
    const a = d[k] ?? (d[k] = [])
    a.push({ id: k.replace('/', '-') + '-' + (a.length + 1), version: 1, title, state, desc, ...more })
  }
  d.zones = zones.map((z) => ({ ...z, maxActionSlots: 3 }))
  const staff = [
    ['林屿', '镇长', 'citadel', 'mayor'],
    ['夏禾', '资料整理官', 'library', 'curator'],
    ['乔木', '设备哨兵', 'perception', 'sentinel'],
    ['阿岚', '工坊建筑师', 'foundry', 'architect'],
    ['顾白', '独立验收官', 'audit_ops', 'auditor'],
    ['小满', '驿站管理员', 'depot', 'porter'],
    ['陆星', '技能猎手', 'skill_hub', 'hunter'],
    ['南风', '档案管理员', 'archives', 'archivist'],
    ['柯宁', '资源调度员', 'vault', 'ledger'],
    ['小池', '关系管理员', 'nexus', 'nexus'],
  ]
  staff.forEach(([title, role, z, id], i) =>
    add('agents', title, i < 4 ? 'RUNNING' : i < 8 ? 'IDLE' : 'OFFLINE', role, {
      id,
      role,
      zoneId: 'zone.' + z,
      model: i === 1 ? '本地轻量模型' : 'DeepSeek V4',
      tokens: 14870 - i * 1232,
      shift: '08:00 – 20:00',
      activeTaskId: i < 4 ? 'tasks-' + (i + 1) : null,
    }),
  )
  add('campaigns', '每日设备健康简报', 'ACTIVE', '每天 08:00 · 感知站 → 总署 → 驿站', {
    ownerAgentId: 'mayor',
    metrics: ['按时验收', '站内交付'],
    trigger: '每天 08:00',
    budget: 50000,
    plan: ['采集设备快照', '核对异常状态', '生成简报', '签收归档'],
  })
  add('campaigns', '整理本周知识资料', 'ACTIVE', '周五 18:00 · 图书馆', {
    ownerAgentId: 'curator',
    trigger: '周五 18:00',
    plan: ['检查收件', '合并重复项', '复核后入库'],
  })
  add('campaigns', '扩展表格清洗能力', 'WAITING', '需确认建设方案 · 造区工坊', {
    ownerAgentId: 'architect',
    plan: ['寻源', '隔离试单', '确认上线'],
  })
  ;[
    ['复核晨间设备简报', 'RUNNING', '等待感知站的完整快照', 0],
    ['合并资料库中的重复条目', 'RUNNING', '已处理 12 份，待整理 6 份', 1],
    ['采集家庭设备状态', 'RUNNING', '客厅已接收，书房待同步', 0],
    ['测试表格清洗工具', 'VERIFY_PENDING', '试单已归档，等待验收', 2],
    ['校验上周归档摘要', 'COMPLETED', '验收人 顾白 · 原件可查', 1],
    ['同步已通过的日报', 'COMPLETED', '站内已送达 · 未外发', 0],
  ].forEach(([title, state, desc, c], i) =>
    add('tasks', String(title), String(state), String(desc), {
      campaignId: 'campaigns-' + (Number(c) + 1),
      agentId: staff[i][3],
      zoneId: 'zone.' + staff[i][2],
      reviewer: '顾白',
      attempt: 1,
      stage: ['gateway.wait', 'dedupe.scan', 'sensor.read', 'await.review'][i],
      tokenLimit: 50000,
      tokens: 3580 + i * 354,
      evidenceRefs: i >= 3 ? ['archives-1'] : [],
      time: ['09:36', '09:30', '09:23', '09:15', '08:45', '08:23'][i],
    }),
  )
  add('decision-items', '选择表格清洗方案', 'OPEN', '造区工坊 · 两个可用方案，首次上线需要确认', {
    owner: '阿岚',
    deadline: '明天 12:00',
    cost: '预计 8,000 Token',
    impact: '新增 1 个区域，先隔离试用',
    campaignId: 'campaigns-3',
    factsDigest: 'demo-1',
    decisionRev: 1,
  })
  add('approvals', '发布新一版整理规则', 'PENDING', '图书馆 · 记忆整理 v1.3 → v1.4', {
    actionHash: 'demo-hash',
    owner: '夏禾',
    cost: '无额外费用',
    impact: '影响 2 条排班，可回退',
    expires: '核对后 30 分钟',
    reason: '拒绝后沿用旧版',
    evidenceRefs: ['archives-1'],
  })
  add('incidents', '书房采集器暂未回应', 'BLOCKED', '乔木 · 依赖家庭网关，10:00 再检查', {
    zoneId: 'zone.perception',
    taskId: 'tasks-3',
    owner: '乔木',
    nextCheck: '10:00',
    evidenceRefs: ['archives-1'],
  })
  add('waits', '等待设备恢复', 'WAITING', '下一次检查 10:00 · 自动续办', {
    taskId: 'tasks-3',
    mode: 'AUTO',
  })
  add('schedules', '设备巡检', 'ACTIVE', '每日 08:00 · 仅检查', {
    expression: '0 8 * * *',
    timezone: 'Asia/Shanghai',
    targetRef: 'campaigns-1',
    kind: 'USER_CUSTOM',
    tokenLimit: 20000,
  })
  add('schedules', '每周整理', 'ACTIVE', '周五 18:00 · 先核对清单', {
    expression: '0 18 * * 5',
    targetRef: 'campaigns-2',
  })
  for (const k of ['runs', 'expected-runs'])
    add(k, '设备简报 · 今日 08:00', 'RUNNING', '3 个步骤已启动，1 个等待收件', {
      campaignId: 'campaigns-1',
      taskId: 'tasks-1',
    })
  add('blackboard', '本周材料口径', 'ACTIVE', '以确认收齐时间为准', { campaignId: 'campaigns-2' })
  add('horizons', '今日 · 完成设备核查', 'ACTIVE', '本周 · 归档知识 / 长期 · 提高自主恢复率')
  add('war-rooms', '本周整理策略', 'DRAFT', '林屿、夏禾、顾白')
  add('intakes', '需要保留编号前导零', 'WAITING', '正在比选兼容的表格工具', { campaignId: 'campaigns-3' })
  add('jobs', '表格独立试单', 'COMPLETED', '隔离运行 · 3 项通过', { taskId: 'tasks-4' })
  add('business-intents', '站内交付 · 昨日日报', 'COMPLETED', '同一业务期次只交付一次')
  add('deliveries', '站内日报', 'HANDLED', '昨日 08:23 · 已处理', { taskId: 'tasks-6' })
  add('handover-receipts', '设备状态快照', 'RECEIVED', '感知站 → 总署 · 已收件，待处理', {
    upstream: 'zone.perception',
    downstream: 'zone.citadel',
    timeline: ['09:23 上游已完成', '09:24 材料已交出', '09:25 总署接收', '待处理', '待验收'],
    taskId: 'tasks-1',
  })
  add('depot', '设备日报.md', 'VERIFIED', '8.2 KB · 昨日 08:23', {
    taskId: 'tasks-6',
    source: '驿站',
    preview: '家庭设备 3 台，在线 3 台。昨日报告已核验。',
  })
  add('depot', '每周收件.csv', 'READY', '42 KB · 待整理', {
    preview: '编号,来源,状态\n001,书房,已确认\n002,客厅,已确认',
  })
  add('input-snapshots', '本期收件 · 08:00', 'READY', '入选 2 · 重复 1 · 排除 1 · 不含自身产物')
  add('devices', '客厅网关', 'ONLINE', '刚刚同步 · 状态读取已授权', { freshness: '正常', role: '家庭桥' })
  add('devices', '书房采集器', 'OFFLINE', '09:21 最后心跳 · 数据过期', { freshness: '过期' })
  add('devices', '随身手机', 'ONLINE', 'Android · 仅提醒', { freshness: '正常' })
  add('sensor-rules', '网关连续离线', 'ACTIVE', '持续 3 分钟提醒，恢复后合并')
  add('channels', '城镇站内信', 'ACTIVE', '23:30 – 08:00 静默')
  add('concierge', '整理水电账单', 'OPEN', '每月 15 日 · 仅提醒')
  add('archives', '资料整理验收记录', 'VERIFIED', '顾白 · 08:45 · 独立验收', {
    taskId: 'tasks-5',
    path: '市政 / 图书馆 / 每周整理 / 归档 / 验收记录',
    preview: '摘要一致，原件 12 份，归档编号 041。',
  })
  add('archives', '昨日日报站内签收', 'VERIFIED', '昨日 08:23 · 驿站', { taskId: 'tasks-6' })
  add('library/docs', '家庭设备清单', 'READY', '版本 3 · 索引完成')
  add('library/memories', '周一只看简报', 'ACTIVE', '仅本人 · 长期', { source: '镇长会话', scope: '个人' })
  add('library/memories', '编号保留前导零', 'ACTIVE', '本目标 · 资料整理', { source: '整理规则' })
  add('library/playbooks', '断线后先核对收件状态', 'VERIFIED', '已采用 6 次 · 可信度 0.86', {
    evidenceRefs: ['archives-1'],
  })
  add('skills', '表格字段校验', 'PUBLISHED', 'v1.3 · 资料整理官可借阅')
  add('skills', '简报排版', 'PUBLISHED', 'v2.0 · 总署')
  add('candidates', '日期格式统一', 'REVIEW', '待复测 · 本地导入')
  add('quota', '今日算力', 'ACTIVE', '全镇 · 含后台任务', { limit: 500000, used: 184000, reserved: 12000 })
  add('endpoints', '本地推理节点', 'ONLINE', '低延迟 · 本地运行')
  add('endpoints', '云端模型服务', 'ONLINE', '按授权调用 · 每日限额')
  add('models', 'DeepSeek V4', 'READY', '工具调用 · 128K · 均衡', {
    window: '128K',
    latency: '820 ms',
    price: '按渠道账单',
  })
  add('models', '本地轻量模型', 'READY', '32K · 优先本地', {
    window: '32K',
    latency: '410 ms',
    price: '本地',
  })
  add('spend-mandates', '日常巡查', 'ACTIVE', '只限巡查 · 每日 ¥2.00')
  add('vault/secrets', '本地渠道引用', 'ACTIVE', '只展示代号 · 版本 2')
  staff.slice(0, 8).forEach(([name, , z, id], i) =>
    add(
      'requests',
      name + ' · ' + (i % 2 ? '知识整理' : '设备巡检'),
      'COMPLETED',
      (14870 - i * 1232).toLocaleString() + ' Token · 已结算',
      {
        tokens: 14870 - i * 1232,
        agentId: id,
        zoneId: 'zone.' + z,
        model: d.agents[i].model,
        time: '0' + (9 - (i % 2)) + ':' + (36 - i * 2),
        cost: '¥' + (0.18 - i * 0.014).toFixed(2),
      },
    ),
  )
  add('foundry', '表格清洗工作室', 'VERIFY_PENDING', '已完成隔离试单 · 待发布确认', {
    candidate: '本地包',
    source: '已授权离线包',
    round: 1,
    taskId: 'tasks-4',
  })
  add('releases', '表格清洗 v1.0', 'DRAFT', '旧版保留 · 试单已通过', { zoneId: 'zone.foundry' })
  d.zones.forEach((z) =>
    add('capability-readiness', z.title, z.key === 'perception' ? 'BLOCKED' : 'READY', z.desc, {
      zoneId: z.id,
    }),
  )
  add('nexus', '设备采集 → 健康简报', 'ACTIVE', '已声明 · 依赖家庭网关', {
    upstream: 'zone.perception',
    downstream: 'zone.citadel',
  })
  add('nexus', '简报 → 站内交付', 'ACTIVE', '已观测 · 最近一次 08:23', {
    upstream: 'zone.citadel',
    downstream: 'zone.depot',
  })
  add('changes', '调整巡查间隔', 'DRAFT', '影响两个排班，待预演')
  add('telemetry', '主服务', 'ONLINE', 'CPU 24% · 内存 38% · 队列 3')
  add('backups', '每日备份 · 03:00', 'VERIFIED', '文件齐备 · 依赖待复核', {
    statusDetail: '未做独立换机演练',
  })
  add('observation', '独立观察端', 'OFFLINE', '未配置。主机整体失联时无法自行提醒')
  add('prompts', '镇长工作说明', 'ACTIVE', 'v3 · 总署', { content: '先核查事实，再向主人汇报。' })
  add('preferences', '显示方案', 'ACTIVE', '跟随本机')
  add('sessions', '当前设备', 'ONLINE', '仅本次演示')
  add('permissions', '读取设备状态', 'ACTIVE', '感知站 · 只读')
  add('bootstrap', '本机检查', 'READY', '演示环境 · 无真实服务连接')
  add('conversations', '镇长会话', 'ACTIVE', '林屿', { agentId: 'mayor' })
  for (const k of Object.keys(d)) if (!titles[k]) delete d[k]
  return d
}
