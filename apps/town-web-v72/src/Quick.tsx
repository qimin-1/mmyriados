import { useEffect, useState } from 'react'
import {
  Activity,
  ArrowRight,
  Bot,
  BookOpen,
  Building2,
  Combine,
  Compass,
  FileStack,
  Fingerprint,
  Flag,
  Layers3,
  MapPin,
  MessageCircle,
  Orbit,
  RadioTower,
  Settings2,
  Sparkles,
  Target,
  Users,
  X,
} from 'lucide-react'
import { active, demo, groups, Row, stateLabel, titles, uid, zoneName } from './domain'
import { town, useTown } from './store'
import { Portrait } from './Art'
import { dispatch } from './actions'
export const locate = (r: Row) => town().set({ screen: [], focus: r.zoneId || r.id, selected: r.id })
export const newOrder = (k: string, a = 'create', seed?: Row) =>
  town().open('order', k, a, seed ? JSON.stringify(seed) : undefined)
const shortcuts: Row = {
  citadel: ['campaigns', 'tasks', 'schedules', 'runs'],
  perception: ['devices', 'sensor-rules', 'concierge', 'sky'],
  depot: ['depot', 'input-snapshots', 'handover-receipts', 'deliveries'],
  library: ['library/docs', 'library/memories', 'library/playbooks', 'candidates'],
  archives: ['archives', 'replay', 'reports', 'privacy'],
  vault: ['quota', 'models', 'endpoints', 'requests'],
  foundry: ['foundry', 'releases', 'zones', 'capability-readiness'],
  nexus: ['nexus', 'changes', 'resource-conflicts', 'handover-receipts'],
  audit_ops: ['incidents', 'telemetry', 'waits', 'backups'],
  skill_hub: ['skills', 'candidates', 'library/playbooks', 'agents'],
}
let suspended: Row = {}
export function Quick({ zone, agent }: { zone?: Row; agent?: Row }) {
  const { data, open, set, go, paused, connected } = useTown()
  const [actor, choose] = useState(''),
    [text, type] = useState(''),
    [busy, wait] = useState(false),
    [error, fail] = useState(''),
    [id, key] = useState(uid),
    [order, track] = useState('')
  useEffect(() => {
    if (!actor) track('')
    if (actor && agent) choose(agent.id)
  }, [agent?.id, zone?.id])
  const focus = agent || zone!,
    staff = data.agents || [],
    zs = data.zones || []
  const person = actor ? staff.find((x) => x.id === actor) : agent,
    here = zone?.id || agent?.zoneId
  const workers = staff.filter((a) => a.zoneId === here),
    task = (data.tasks || []).find((t) =>
      order && (data.tasks || []).some((x) => x.id === order)
        ? t.id === order
        : active(t) && (agent ? t.agentId === agent.id : t.zoneId === here),
    )
  const group = zone?.key || 'team',
    tabs = shortcuts[group] || ['zones', 'tasks', 'agents', 'telemetry']
  const chat = (a: Row) => open('team', 'agents', undefined, a.id)

  const pick = () => {
    choose(
      agent?.id ||
        (suspended.text && staff.some((x) => x.id === suspended.actor)
          ? suspended.actor
          : (workers[0] || staff[0])?.id) ||
        '',
    )
    if (suspended.text) {
      type(suspended.text)
      key(suspended.id)
      town().toast('已恢复派工草稿，请核对执行人和目的地')
    }
    track('')
    fail('')
  }
  const items: any[] = agent
    ? [
        ['交谈', MessageCircle, () => chat(agent)],
        ['派工', Flag, pick],
        [task ? '跟进' : '工作台', Activity, () => go('tasks', task?.id)],
        ['档案', Fingerprint, () => go('agents', agent.id)],
        ['排班', Orbit, () => go('schedules')],
        ['模型', Bot, () => go('models')],
      ]
    : zone?.key === 'project' || zone?.district
      ? [
          ['项目档案', Fingerprint, () => go('zones', zone?.id)],
          ['派工', Flag, pick],
          ['任务工单', Activity, () => go('tasks', task?.id)],
          ['造区工坊', Building2, () => go('foundry')],
          ['版本发布', Layers3, () => go('releases')],
          ['切换群岛', Compass, () => open('extension')],
        ]
      : [
          ...tabs.map((k: string, i: number) => [
            k === 'sky' ? '实景同步' : titles[k],
            [Layers3, BookOpen, Combine, RadioTower][i],
            () => (k === 'sky' ? open(k) : open(groups[group] ? group : 'plan', k)),
          ]),
          [
            workers[0] ? '找' + workers[0].title : '派工',
            workers[0] ? MessageCircle : Flag,
            () => (workers[0] ? chat(workers[0]) : pick()),
          ],
          ['管理区域', Settings2, () => go('zones', zone?.id)],
        ]
  const seed = {
    title: text.slice(0, 48),
    objective: text,
    zoneId: here,
    agentId: actor,
    capability: 'general',
    acceptance: ['提供结果和可核验的记录'],
  }
  async function send() {
    if (!text.trim() || !here || !person || busy) return
    wait(true)
    fail('')
    try {
      const r = await dispatch({ k: 'tasks', a: 'create' }, seed, id + '-' + here + '-' + actor)
      suspended = {}
      track(r.taskId || r.id || '')
      type('')
      key(uid())
      choose('')
      town().toast(demo ? '工单进入演练 · 观察下方进度' : '已收到受理回执，请跟进工单状态')
    } catch (e: any) {
      fail(e.message)
    } finally {
      wait(false)
    }
  }
  return (
    <>
      {!actor && (
        <div className="wheel">
          {items.map(([label, Icon, click], i) => (
            <button
              key={i}
              onClick={click}
              className="glass"
              style={{
                left: i < 3 ? '0%' : '100%',
                top: (i % 3) * 50 + '%',
                marginLeft: i % 3 === 1 ? (i < 3 ? -27 : 27) : 0,
              }}
            >
              <Icon size={22} />
              {label}
            </button>
          ))}
        </div>
      )}
      <div className={'selectBar glass ' + (actor ? 'dispatching' : '')}>
        {actor ? (
          <>
            <div className="row">
              <Flag size={16} />
              <b>点镇民选人，再点建筑指定去处</b>
              <button
                title="取消派工"
                className="end"
                onClick={() => {
                  choose('')
                  suspended = {}
                  type('')
                }}
              >
                返回
              </button>
            </div>
            <div className="row">
              <select
                aria-label="执行人"
                value={actor}
                onChange={(e) => {
                  choose(e.target.value)
                  suspended.actor = e.target.value
                }}
              >
                {staff.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title} · {a.role}
                  </option>
                ))}
              </select>
              <ArrowRight size={16} />
              <select
                aria-label="工作地点"
                value={here}
                onChange={(e) => {
                  const to = zs.find((z) => z.id === e.target.value)
                  if (to) locate(to)
                }}
              >
                {zs.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.title}
                  </option>
                ))}
              </select>
            </div>
            <div className="row nowrap">
              <input
                aria-label="工作指令"
                value={text}
                disabled={busy}
                placeholder="交给他做什么？"
                onChange={(e) => {
                  type(e.target.value)
                  const next = uid()
                  suspended = { text: e.target.value, id: next, actor }
                  key(next)
                }}
              />
              <button className="action" onClick={() => newOrder('tasks', 'create', seed)}>
                详填
              </button>
              <button
                className="primary"
                onClick={send}
                disabled={!text.trim() || !connected || busy || paused || !here}
              >
                {busy ? '提交中' : demo ? '模拟派工' : '确认派工'}
              </button>
            </div>
            <small>{error || '通用能力 · 验收要求为提供结果和可核验的记录'}</small>
          </>
        ) : (
          <>
            <div className="row nowrap">
              {agent ? <Portrait i={staff.indexOf(agent)} size={43} /> : <Building2 size={26} />}
              <div className="grow">
                <h3>
                  {focus.title} <small>{stateLabel(focus.state)}</small>
                </h3>
                <small>{focus.desc || zoneName(here, zs)}</small>
              </div>
              {zone &&
                workers.slice(0, 2).map((a) => (
                  <button title={'选择' + a.title} key={a.id} onClick={() => locate(a)}>
                    <Portrait i={staff.indexOf(a)} size={33} />
                  </button>
                ))}
              {staff.length > 0 && (
                <button className="primary" onClick={pick}>
                  <Flag size={15} />
                  派工
                </button>
              )}
            </div>
            {task && (
              <button className="taskline" onClick={() => go('tasks', task.id)}>
                <Activity size={16} />
                <b>{stateLabel(task.state)}</b>
                <span>{task.title}</span>
                <code>{task.stage || '跟进'} ›</code>
              </button>
            )}
          </>
        )}
      </div>
    </>
  )
}
