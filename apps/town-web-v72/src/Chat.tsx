import { useState, useRef, useEffect } from 'react'
import { Bookmark, Check, ChevronDown, Forward, Paperclip, Send, Search } from 'lucide-react'
import { fmtTime, Row, demo, legacy, now, safe, uid, stateLabel } from './domain'
import { town, useTown } from './store'
import { newOrder } from './Quick'
import { Portrait } from './Art'
import { enc, loadRows, request } from './transport'
import { ErrorLine } from './Forms'
const drafts = new Map<string, string>()
const modes: Row = { SIDEBAND: '旁聊', DIRECTIVE: '纠偏', TASK: '工单', GOAL: '目标', CONFIG: '配置建议' }
export function Chat({ id }: { id: string }) {
  const { data, open, update, toast, go } = useTown(),
    agents = data.agents || [],
    a = agents.find((x) => x.id === id)
  const [scope, scopeTo] = useState('STEP')
  const [conv, select] = useState(''),
    [mode, switchTo] = useState('SIDEBAND'),
    [text, type] = useState(drafts.get(id) || ''),
    [task, bind] = useState(''),
    [file, attach] = useState(''),
    [query, find] = useState(''),
    [err, fail] = useState(''),
    [busy, wait] = useState(false),
    [more, before] = useState(''),
    [mid, change] = useState(uid),
    [action, choose] = useState<Row>(),
    [target, forward] = useState('')
  const conversations = (data.conversations || []).filter(
    (x) => x.agentId === id || x.subjectRef === 'agent:' + id || x.participants?.includes(id),
  )
  const thread = conv || conversations[0]?.id || '',
    k = 'chat/' + id + '/' + thread,
    path = '/agents/' + enc(id) + '/messages'
  const messages = data[k] || [],
    box = useRef<HTMLDivElement>(null)
  function edit(x: string) {
    change(uid())
    type(x)
    drafts.set(id, x)
  }
  async function fetchMessages(cursor = '', silent = false) {
    if (demo) return
    try {
      const q = new URLSearchParams({ limit: cursor ? '20' : '15' })
      if (cursor) q.set(legacy ? 'before_seq' : 'beforeSeq', cursor)
      if (thread && !legacy) q.set('conversationId', thread)
      const out = await request(path + '?' + q)
      const raw: Row[] = safe(out.messages || out.items || out)
      if (!Array.isArray(raw)) throw Error('消息格式不一致')
      // Server rows are snake_case (message_seq, sender_type, chat_mode...); the
      // component keys by messageSeq, so normalise once here.
      const rows: Row[] = raw.map((r) => ({
        ...r,
        messageSeq: r.messageSeq ?? r.message_seq ?? r.seq ?? r.id,
        senderType: r.senderType ?? r.sender_type,
        chatMode: r.chatMode ?? r.chat_mode,
        createdAt: r.createdAt ?? r.created_at,
        replyTo: r.replyTo ?? r.reply_to,
      }))
      const m = new Map<string, Row>()
      for (const r of [...(town().data[k] || []), ...rows])
        m.set(String(r.messageSeq ?? r.seq ?? r.message_id ?? r.id), r)
      update(
        k,
        [...m.values()].sort((a, b) => Number(a.messageSeq ?? a.seq ?? 0) - Number(b.messageSeq ?? b.seq ?? 0)),
      )
      if (!silent)
        before(out.hasMore ? String(out.nextBeforeSeq ?? out.nextCursor ?? rows[0]?.messageSeq ?? '') : '')
      fail('')
    } catch (e: any) {
      fail(e.message)
    }
  }
  useEffect(() => {
    if (!legacy && !demo) {
      void loadRows('conversations')
      void loadRows('depot')
    }
  }, [])
  useEffect(() => {
    before('')
    void fetchMessages()
    const t = setInterval(() => {
      if (!document.hidden) void fetchMessages('', true)
    }, 6000)
    return () => clearInterval(t)
  }, [k])
  useEffect(() => {
    if (box.current && !query) box.current.scrollTop = box.current.scrollHeight
  }, [messages.at(-1)?.content, k])
  async function send() {
    if ((!text.trim() && !file) || busy) return
    const t = data.tasks?.find((x) => x.id === task)
    if (mode === 'DIRECTIVE' && !t) return fail('请选择要纠偏的任务')
    if (demo && (mode === 'TASK' || mode === 'GOAL')) {
      newOrder(mode === 'TASK' ? 'tasks' : 'campaigns', 'create', {
        title: text.slice(0, 46),
        rawGoal: text,
        objective: text,
        agentId: id,
        ownerAgentId: id,
        zoneId: a?.zoneId,
        inputs: file ? [file] : [],
      })
      return
    }
    wait(true)
    fail('')
    try {
      if (demo) {
        const out = [
          ...messages,
          { content: text, role: 'USER', mode, time: now(), attachment: file, id: mid },
        ]
        update(k, out)
        setTimeout(() => {
          const s = town()
          s.update(k, [
            ...(s.data[k] || []),
            {
              id: uid(),
              role: 'AGENT',
              content:
                mode === 'DIRECTIVE'
                  ? '纠偏意见已登记在沙盘中，真实任务没有变化。'
                  : mode === 'CONFIG'
                    ? '可以在设置里查看配置项和修改范围。'
                    : '这是离线演示。可以把这条消息转成工单，观察从排队到验收的过程。',
              time: now(),
            },
          ])
        }, 700)
      } else {
        const body = legacy
          ? { content: text, mode, attachments: file ? [file] : [] }
          : {
              clientMsgId: mid,
              ...(thread ? { conversationId: thread } : {}),
              chatMode: mode,
              content: text,
              attachmentIds: file ? [file] : [],
              ...(mode === 'DIRECTIVE'
                ? { taskId: task, expectedVersion: Number(t!.version), directiveScope: scope }
                : {}),
            }
        const v = await request(path, 'POST', body, mid)
        toast(v.deduplicated ? '已受理（重复提交已忽略）' : v.queuedDirective || v.mode === 'DIRECTIVE' ? '纠偏已登记' : '消息已受理')
        if (!thread && v.conversationId) {
          // First turn bound/created the thread on the server; selecting it makes
          // the effect below reload the conversation's own page.
          select(String(v.conversationId))
          void loadRows('conversations')
        } else {
          await fetchMessages()
        }
      }
      edit('')
      attach('')
    } catch (e: any) {
      fail(e.message)
    } finally {
      wait(false)
    }
  }
  async function act(verb: string) {
    const r = action!,
      seq = r.messageSeq ?? r.seq ?? r.id
    try {
      if (verb === 'to-task' || verb === 'to-goal') {
        newOrder(verb === 'to-task' ? 'tasks' : 'campaigns', 'create', {
          objective: r.content,
          rawGoal: r.content,
          title: r.content?.slice(0, 45),
          agentId: id,
          zoneId: a?.zoneId,
          ownerAgentId: id,
        })
        return
      }
      if (demo) {
        if (verb === 'forward') {
          const next =
            'chat/' + target + '/' + (data.conversations.find((x) => x.agentId === target)?.id || '')
          update(next, [...(data[next] || []), { ...r, id: uid(), role: 'USER' }])
          toast('已转到沙盘会话')
        } else if (verb === 'remember') {
          newOrder('library/docs', 'create', { title: r.content?.slice(0, 30), sourceRef: r.id })
          return
        } else
          update(
            k,
            messages.map((x) =>
              x === r
                ? {
                    ...x,
                    bookmarked: verb === 'bookmark',
                    ...(verb === 'withdraw' ? { content: '已撤回' } : {}),
                  }
                : x,
            ),
          )
      } else {
        await request(path + '/' + enc(String(seq)) + '/' + verb, 'POST', {
          conversationId: thread,
          targetAgentId: target || undefined,
          expectedVersion: r.version,
        })
        if (verb === 'bookmark' || verb === 'unbookmark' || verb === 'withdraw') {
          update(
            k,
            messages.map((x) =>
              x === r
                ? {
                    ...x,
                    ...(verb === 'bookmark' || verb === 'unbookmark' ? { bookmarked: verb === 'bookmark', is_bookmarked: verb === 'bookmark' } : {}),
                    ...(verb === 'withdraw' ? { status: 'WITHDRAWN', content: '[已撤回] ' + String(x.content || '') } : {}),
                  }
                : x,
            ),
          )
        }
        await fetchMessages()
      }
      choose(undefined)
    } catch (e: any) {
      fail(e.message)
    }
  }
  return (
    <div className="chat stack">
      <div className="row">
        <Portrait i={Math.max(0, agents.indexOf(a!))} />
        <div className="grow">
          <h3>
            {a?.title} · {a?.role}
          </h3>
          <small>
            {stateLabel(a?.state)} ·{' '}
            {demo ? '沙盘会话' : legacy ? '现有会话' : thread ? '已选会话' : '未选择会话'}
          </small>
        </div>
        <button className="action" onClick={() => go('agents', id)}>
          档案
        </button>
      </div>
      {!legacy && (
        <div className="row nowrap">
          {!!conversations.length && (
            <select title="会话" value={thread} onChange={(e) => select(e.target.value)}>
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
          )}
          <button className="action" onClick={() => newOrder('conversations', 'create', { agentId: id })}>
            新会话
          </button>
        </div>
      )}
      <input
        type="search"
        placeholder="查找已载入的消息"
        value={query}
        onChange={(e) => find(e.target.value)}
      />
      <div className="messages" ref={box}>
        {more && (
          <button className="action" onClick={() => fetchMessages(more)}>
            更早的 20 条
          </button>
        )}
        {!messages.length && (
          <p className="hint">
            {demo ? '可以试试派工、纠偏或把消息转成目标。沙盘回复是演示文本。' : '还没有载入消息'}
          </p>
        )}
        {messages
          .filter((r) => String(r.content).includes(query))
          .map((r, i) => (
            <button
              key={i}
              className={
                'bubble ' + (/OWNER|USER/i.test(r.role || r.senderType || r.sender_type) ? 'mine' : '')
              }
              onClick={() => choose(action === r ? undefined : r)}
            >
              <small>
                {(r.bookmarked || r.isBookmarked || r.is_bookmarked || (Array.isArray(r.attachmentsJson) && r.attachmentsJson.some((a: any) => a?._bookmark))) ? '★ ' : ''}
                {fmtTime(r.time || r.createdAt)} {modes[r.mode || r.chatMode]}
                {r.status === 'WITHDRAWN' ? ' · 已撤回' : ''}
              </small>
              {r.status === 'WITHDRAWN' ? '[消息已撤回]' : r.content}
              {r.attachment && <small>附件 · {r.attachment}</small>}
            </button>
          ))}
      </div>
      {action && (
        <div className="row">
          {Object.entries({
            'to-task': '转工单',
            'to-goal': '转目标',
            ...(!legacy
              ? {
                  [action.bookmarked ? 'unbookmark' : 'bookmark']: action.bookmarked ? '移除收藏' : '收藏',
                  withdraw: '撤回',
                  remember: '记住',
                  ...(!demo
                    ? {
                        regenerate: '重生成',
                        retry: '重试',
                        correct: '纠正',
                        'rebind-attachment': '重绑附件',
                      }
                    : {}),
                }
              : {}),
          }).map(([x, n]) => (
            <button className="action" key={x} onClick={() => act(x)}>
              {n}
            </button>
          ))}
          {!legacy && (
            <>
              <select value={target} onChange={(e) => forward(e.target.value)}>
                <option value="">转交给…</option>
                {agents
                  .filter((x) => x.id !== id)
                  .map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.title}
                    </option>
                  ))}
              </select>
              <button disabled={!target} onClick={() => act('forward')}>
                转发
              </button>
            </>
          )}
        </div>
      )}
      <div className="row">
        {Object.keys(modes)
          .slice(0, legacy ? 2 : 5)
          .map((m) => (
            <button
              key={m}
              className={'pill ' + (mode === m ? 'on' : '')}
              onClick={() => {
                switchTo(m)
                change(uid())
              }}
            >
              {modes[m]}
            </button>
          ))}
      </div>
      {mode === 'DIRECTIVE' && !legacy && (
        <select
          aria-label="纠偏范围"
          value={scope}
          onChange={(e) => {
            scopeTo(e.target.value)
            change(uid())
          }}
        >
          <option value="STEP">只改本步</option>
          <option value="RUN">只改本期</option>
          <option value="FUTURE">以后每期</option>
          <option value="SUGGESTION">仅作为建议</option>
        </select>
      )}
      {mode === 'DIRECTIVE' && (
        <select
          value={task}
          onChange={(e) => {
            bind(e.target.value)
            change(uid())
          }}
        >
          <option value="">选择纠偏任务</option>
          {data.tasks
            ?.filter((r) => r.agentId === id)
            .map((r) => (
              <option key={r.id} value={r.id}>
                {r.title}
              </option>
            ))}
        </select>
      )}
      <textarea
        placeholder="写下想法… Ctrl + Enter 发送"
        value={text}
        onChange={(e) => edit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.ctrlKey) void send()
        }}
      />
      <ErrorLine msg={err} />
      <div className="row nowrap">
        <Paperclip size={17} />
        <select
          aria-label="选择材料"
          value={file}
          onChange={(e) => {
            attach(e.target.value)
            change(uid())
          }}
        >
          <option value="">驿站材料</option>
          {data.depot?.map((r) => (
            <option value={r.id} key={r.id}>
              {r.title}
            </option>
          ))}
        </select>
        <button className="primary end" disabled={busy || (!text.trim() && !file)} onClick={send}>
          <Send size={15} />
          {busy ? '等待回执' : '发送'}
        </button>
      </div>
    </div>
  )
}
