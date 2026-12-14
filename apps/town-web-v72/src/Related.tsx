import { useState } from 'react'
import { demo, legacy, Row, safe, pretty } from './domain'
import { enc, endpoint, request, base } from './transport'
import { schema } from './actions'
import { ErrorLine } from './Forms'
const sub: Row = {
  me: '我的身份',
  health: '健康状态',
  'host-doctor': '安装诊断',
  history: '历史版本',
  effective: '生效范围',
  capabilities: '可用能力',
  forecast: '用量预估',
  usage: '用量追踪',
  timeline: '履历',
  versions: '版本差异',
  messages: '消息',
  readiness: '就绪检查',
  runs: '运行记录',
  nodes: '节点',
  outcomes: '成果',
  waiters: '等待对象',
  evidence: '验收证据',
  progress: '当前进度',
  diff: '版本差异',
  reports: '测试报告',
  refs: '使用关系',
  search: '全文检索',
  sources: '来源',
  events: '事件',
  occurrences: '办理期次',
  deliveries: '投递记录',
  proof: '投递证据',
  definitions: '指标定义',
  manifest: '备份清单',
  gaps: '待补项',
  report: '处理报告',
  items: '清单明细',
  costs: '费用',
  activations: '唤醒',
  resources: '资源',
  queue: '队列',
}
const collection: Row = {
  bootstrap: ['/health', '/bootstrap/host-doctor', '/town/capabilities', '/auth/me'],
  config: ['/config/effective', '/config/history'],
  permissions: ['/permissions/effective'],
  quota: ['/quota/forecast'],
  'library/docs': ['/library/search'],
  archives: ['/archives/search'],
  telemetry: ['activations', 'costs', 'resources', 'outcomes', 'queue', 'definitions'].map(
    (k) => '/telemetry/' + k,
  ),
}
export function Related({ k, row }: { k: string; row?: Row }) {
  const [output, show] = useState<any>(),
    [err, fail] = useState(''),
    [query, find] = useState(''),
    [busy, set] = useState(false)
  if (demo || legacy || row?.noRef) return null
  const opts: string[] = row
    ? Array.from(String(schema[k]?.detail || '').matchAll(/\{id\}\/([a-z-]+)/g), (m) => m[1])
        .filter((x) => !!sub[x])
        .map((x) => endpoint(k, true) + '/' + enc(row.id) + '/' + x)
    : collection[k] || []
  if (!opts.length && !(row && k === 'depot')) return null
  async function run(path: string) {
    set(true)
    fail('')
    show(undefined)
    try {
      show(safe(await request(path + (path.endsWith('/search') ? '?q=' + enc(query) : ''))))
    } catch (e: any) {
      fail(e.message)
    } finally {
      set(false)
    }
  }
  return (
    <div className="stack">
      {opts.some((x) => x.endsWith('/search')) && (
        <input
          type="search"
          aria-label="全文检索"
          placeholder="检索历史与关联内容"
          value={query}
          onChange={(e) => find(e.target.value)}
        />
      )}
      <div className="row">
        {opts.map((path) => (
          <button key={path} className="action" disabled={busy} onClick={() => run(path)}>
            {sub[path.split('/').at(-1)!]}
          </button>
        ))}
        {row && k === 'depot' && (
          <a className="action" href={base + '/depot/' + enc(row.id) + '/file'} download>
            下载原件
          </a>
        )}
      </div>
      {busy && <progress />}
      <ErrorLine msg={err} />
      {output && <pre>{pretty(output)}</pre>}
    </div>
  )
}
