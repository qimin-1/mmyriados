import { useState } from 'react'
import {
  ArrowUpRight,
  ChevronRight,
  ChevronLeft,
  LandPlot,
  Plus,
  Box,
  Flag,
  Compass,
  Search,
  FolderGit2,
} from 'lucide-react'
import { town, useTown } from './store'
import { Row, demo, uid } from './domain'
import { useAtlas, layout, sail } from './atlas'
import { newOrder, locate } from './Quick'

const models: Row = {
  project: '研发中心',
  skill_hub: '生态穹顶',
  foundry: '工业工坊',
  depot: '航空站',
  nexus: '数据枢纽',
  library: '知识展馆',
}
export const districtName = (page: number) => '扩展岛 ' + String(page).padStart(2, '0')
export function Registry({ slot }: { slot?: string }) {
  const { data, open, go } = useTown()
  const page = useAtlas((s) => s.page)
  const book = layout(data.zones || []),
    groups = book.pages
  const [view, choose] = useState(Math.min(groups.length, page || 1)),
    [q, query] = useState('')
  if (slot) {
    const [pg, n] = slot.split('/').map(Number),
      lot = groups[pg - 1]?.[n]
    if (!lot) return <p>地块已变更，请重新定位。</p>
    if (!lot.empty)
      return (
        <div className="stack">
          <h3>{lot.title}</h3>
          <p>{lot.desc}</p>
          <button className="primary" onClick={() => locate(lot)}>
            进入现场
          </button>
        </div>
      )
    return <Reservation pg={pg} n={n} />
  }
  const rows = groups[view - 1],
    projects = groups.flat().filter((x) => !x.empty)
  const found = projects.filter((x) =>
    [x.title, x.desc, x.repoUrl].join(' ').toLowerCase().includes(q.toLowerCase()),
  )
  return (
    <div className="stack">
      <div className="row">
        <LandPlot size={24} />
        <b className="grow">
          {projects.length} 个项目 · {groups.length} 片群岛
        </b>
        <button className="action" onClick={() => sail(0)}>
          回主城
        </button>
      </div>
      <p className="hint">每片群岛有 6 个独立地块，住满后自动开放下一片。主城的建筑位置始终保留。</p>
      <input
        type="search"
        placeholder="搜索所有扩展岛的项目或仓库"
        value={q}
        onChange={(e) => query(e.target.value)}
      />
      {q ? (
        <>
          {!found.length && <small>没有找到匹配项目</small>}
          {found.map((z) => (
            <button key={z.id} className="entry" onClick={() => locate(z)}>
              <Box size={17} />
              <span className="grow">
                {z.title}
                <small>
                  {districtName(z.district)} · {z.baySlot + 1} 号
                </small>
              </span>
              <ArrowUpRight size={16} />
            </button>
          ))}
        </>
      ) : (
        <>
          <div className="row">
            <button disabled={view === 1} onClick={() => choose(view - 1)}>
              <ChevronLeft />
            </button>
            <select title="选择群岛" value={view} onChange={(e) => choose(+e.target.value)}>
              {groups.map((pg, i) => (
                <option key={i} value={i + 1}>
                  {districtName(i + 1)} · {pg.filter((r) => !r.empty).length} / 6
                </option>
              ))}
            </select>
            <button disabled={view === groups.length} onClick={() => choose(view + 1)}>
              <ChevronRight />
            </button>
            <button className="action end" onClick={() => sail(view)}>
              前往
            </button>
          </div>
          <div>
            {rows.map((z, i) => (
              <button
                key={i}
                className="entry"
                onClick={() => (z.empty ? open('extension', 'extension', view + '/' + i) : locate(z))}
              >
                <span className="plotNo">{String(i + 1).padStart(2, '0')}</span>
                <span className="grow">
                  <b>{z.empty ? '可入驻' : z.title}</b>
                  <small>{z.empty ? '预留地块' : z.desc}</small>
                </span>
                {z.empty ? <Plus size={18} /> : <ArrowUpRight size={18} />}
              </button>
            ))}
          </div>
          <div className="row">
            <button className="action" onClick={() => go('foundry')}>
              造区工坊
            </button>
            <button className="action" onClick={() => go('capability-readiness')}>
              能力黄页
            </button>
          </div>
        </>
      )}
    </div>
  )
}
const held = new Map<string, Row>()
function Reservation({ pg, n }: { pg: number; n: number }) {
  const key = pg + '/' + n
  const [draft, edit] = useState<Row>(held.get(key) || { name: '', repo: '', type: 'project', summary: '' })
  const [error, fail] = useState('')
  const change = (patch: Row) => {
    const v = { ...draft, ...patch }
    edit(v)
    held.set(key, v)
  }
  function create() {
    const { data, update, set, toast } = town()
    const projects = data.zones || []
    if (!layout(projects).pages[pg - 1]?.[n]?.empty) return fail('地块已占用，请重选')
    const title = draft.name.trim(),
      repo = draft.repo.trim()
    if (!title) return fail('请填写项目名称')
    if (projects.some((z) => z.title === title)) return fail('该名称已被使用')
    if (repo) {
      try {
        const url = new URL(repo)
        if (
          !['https:', 'http:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw Error()
      } catch {
        return fail('请使用不含凭据、查询参数和片段的 HTTP 或 HTTPS 仓库地址')
      }
    }
    const z: Row = {
      id: 'sandbox.project.' + uid(),
      key: 'project',
      district: pg,
      baySlot: n,
      modelStyle: draft.type,
      title,
      repoUrl: repo,
      desc: draft.summary.trim() || models[draft.type],
      state: 'DRAFT',
      version: 1,
    }
    update('zones', [...projects, z])
    held.delete(key)
    locate(z)
    toast('已在沙盘放置项目 · 未下载或运行代码')
  }
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        if (demo) create()
        else newOrder('foundry', '+import-repo', { repoUrl: draft.repo.trim() })
      }}
    >
      <h3>
        {districtName(pg)} · {n + 1} 号地块
      </h3>
      <p className="hint">
        {demo
          ? '只在本地规划位置和外观。可以先不填仓库，项目会标记为草稿。'
          : '提交到造区工坊进行导入核对。正式位置由服务器分配。'}
      </p>
      {demo && (
        <label>
          项目名称
          <input
            maxLength={28}
            required
            value={draft.name}
            onChange={(e) => change({ name: e.target.value })}
            placeholder="例如，知识检索引擎"
          />
        </label>
      )}
      <label>
        开源仓库地址
        <input
          type="url"
          placeholder="https://…"
          value={draft.repo}
          required={!demo}
          onChange={(e) => change({ repo: e.target.value })}
        />
      </label>
      {demo && (
        <>
          <label>
            用途
            <input
              maxLength={80}
              value={draft.summary}
              onChange={(e) => change({ summary: e.target.value })}
              placeholder="职责、可提供的服务"
            />
          </label>
          <label>
            建筑风格
            <select value={draft.type} onChange={(e) => change({ type: e.target.value })}>
              {Object.keys(models).map((k) => (
                <option value={k} key={k}>
                  {models[k]}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {error && (
        <p className="warn" role="alert">
          {error}
        </p>
      )}
      <button className="primary">
        <FolderGit2 size={16} />
        {demo ? '放置演示项目' : '前往导入核对'}
      </button>
    </form>
  )
}
