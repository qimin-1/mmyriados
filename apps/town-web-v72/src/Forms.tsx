import { ExtraFields } from './Workflow'
import { useState, useEffect, useRef } from 'react'
import { ArrowRight, Check, X, UploadCloud, ShieldAlert, ChevronLeft } from 'lucide-react'
import { demo, pretty, Row, safe, titles, uid } from './domain'
import { town, useTown } from './store'
import {
  schema,
  Command,
  keys,
  nameOf,
  defaults,
  refs,
  arrays,
  numbers,
  dates,
  jsons,
  fieldNames,
  build,
  dispatch,
} from './actions'
import { request, enc, loadRows, snapshot } from './transport'
import QRCode from 'qrcode'
export function Raw({ v, title = '查看数据' }: { v: any; title?: string }) {
  return (
    <details>
      <summary>{title}</summary>
      <pre>{pretty(safe(v))}</pre>
    </details>
  )
}
export function ErrorLine({ msg }: { msg: any }) {
  return msg ? (
    <p className="warn" role="alert">
      {String(msg)}
    </p>
  ) : null
}
export function Login() {
  const { health } = useTown()
  const [error, fail] = useState(''),
    [loading, wait] = useState(false)
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault()
        const data = Object.fromEntries(new FormData(e.currentTarget))
        wait(true)
        try {
          await request('/auth/' + (health.setup ? 'setup' : 'login'), 'POST', data)
          town().set({
            connected: false,
            health: { setup: false, login: false, checked: false },
            data: {},
            logs: [],
            selected: '',
            screen: [],
          })
          const bootFn = (window as any).__townBoot
          if (typeof bootFn === 'function') {
            bootFn()
            wait(false)
          } else {
            location.reload()
          }
        } catch (e: any) {
          fail(e.message)
          wait(false)
        }
      }}
    >
      <h2>{health.setup ? '认领城镇' : '登录城镇'}</h2>
      <label>
        用户名
        <input required name="username" autoComplete="username" />
      </label>
      <label>
        密码
        <input
          required
          name="password"
          type="password"
          autoComplete={health.setup ? 'new-password' : 'current-password'}
        />
      </label>
      <ErrorLine msg={error} />
      <button className="primary" disabled={loading}>
        {health.setup ? '创建主人账号' : '进入城镇'} <ArrowRight size={16} />
      </button>
    </form>
  )
}
export function ConfirmStop({ close }: { close: () => void }) {
  const { paused, set, record, toast } = useTown()
  const [busy, wait] = useState(false),
    [err, fail] = useState(''),
    [preview, view] = useState<Row>(),
    [id] = useState(uid)
  async function act() {
    wait(true)
    fail('')
    try {
      if (paused && !preview) {
        view(
          demo
            ? { summary: '沙盘将恢复运行，不补发旧指令' }
            : await request('/town/resume-preview', 'POST', {}),
        )
        return
      }
      if (!demo) {
        const result = await request(
          paused ? '/town/resume' : '/town/emergency-stop',
          'POST',
          paused
            ? { previewDigest: preview?.previewDigest, expectedVersion: preview?.version }
            : { reason: '主人通过城镇界面手动急停' },
          id,
        )
        await snapshot()
        toast(result.operationId ? '已受理 · 等待状态同步' : '请核对最新全镇状态')
      } else {
        set({ paused: !paused })
        record(paused ? '[SIM] RESUME' : '[SIM] STOP')
      }
      close()
    } catch (e: any) {
      fail(e.message)
    } finally {
      wait(false)
    }
  }
  return (
    <div
      className="stopLayer"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) close()
      }}
    >
      <section role="alertdialog" aria-modal="true" className="glass stack">
        <ShieldAlert color="#d14e37" />
        <h2>{paused ? '恢复全镇运行' : '全镇急停'}</h2>
        <p>
          {paused
            ? '核对未决事项和暂停范围后，再恢复调度。'
            : '暂停新的自动调度。已在外部执行的动作可能仍会完成，请核实回执。'}
        </p>
        {demo && <small>只影响本机演示</small>}
        {preview && <pre>{pretty(safe(preview))}</pre>}
        <ErrorLine msg={err} />
        <div className="row">
          <button className="action" onClick={close}>
            返回
          </button>
          <button className={'primary ' + (!paused ? 'destruct' : '')} disabled={busy} onClick={act}>
            {busy ? '等待回执' : paused ? (preview ? '确认放行' : '获取恢复预览') : '确认急停'}
          </button>
        </div>
      </section>
    </div>
  )
}
function Operation({ v }: { v: Row }) {
  const [result, show] = useState<Row>(v),
    [err, fail] = useState(''),
    [qr, set] = useState('')
  const path = '/operations/' + enc(result.operationId || '')
  useEffect(() => {
    if (result.pairingUri) QRCode.toDataURL(result.pairingUri).then(set)
    if (!v.operationId || demo) return
    const h = setInterval(async () => {
      if (document.hidden) return
      try {
        const next = await request(path)
        show(next)
        if (/COMPLETED|FAILED|CANCELLED|SUCCESS/.test(next.state)) clearInterval(h)
      } catch (e: any) {
        fail(e.message)
        clearInterval(h)
      }
    }, 3500)
    return () => clearInterval(h)
  }, [v])
  return (
    <>
      <h3>{result.summary || (result.operationId ? '操作追踪 · ' + result.state : '已收到服务端回执')}</h3>
      {qr && <img src={qr} alt="设备配对" width={176} />}
      <pre>{pretty(safe(result))}</pre>
      <ErrorLine msg={err} />
      {result.cancellable && (
        <button
          className="action"
          onClick={() =>
            request(path + '/cancel', 'POST', {})
              .then(show)
              .catch((e) => fail(e.message))
          }
        >
          申请取消此操作
        </button>
      )}
    </>
  )
}
const secret = (k: string) => /password|^secret$/i.test(k)
const formDrafts = new Map<string, Row>()
export function Form({ c, done }: { c: Command; done: () => void }) {
  const { k, a, r } = c,
    { data, go, paused } = useTown()
  const draftId = ['auth', 'vault/secrets', 'config'].includes(k)
    ? ''
    : [k, a, r?.id || '', JSON.stringify(c.seed ?? {})].join('|')
  const [values, val] = useState<Row>(() => formDrafts.get(draftId) ?? defaults(c)),
    [more, add] = useState(''),
    [err, fail] = useState(''),
    [body, stage] = useState<Row>(),
    [busy, wait] = useState(false),
    [result, receipt] = useState<Row>()
  const [key, change] = useState(uid),
    [extra, options] = useState<Row>({})
  useEffect(() => {
    if (!demo)
      for (const n of keys(c)) {
        const t = refs[n.replace('!', '')]
        if (t && !data[t]) void loadRows(t)
      }
  }, [])
  const changeValue = (n: string, v: string) => {
    const next = { ...values, [n]: v }
    if (draftId && !keys(c).some((s) => /secret|password/i.test(s))) formDrafts.set(draftId, next)
    val(next)
    change(uid())
  }
  const label = nameOf(a) + ' · ' + (r?.title || titles[k] || '账号')
  const back = () => {
    if (body && !result) {
      stage(undefined)
      fail('')
    } else done()
  }
  const submit = async () => {
    fail('')
    try {
      if (!body) {
        stage({ ...extra, ...build(c, values, more) })
        return
      }
      wait(true)
      const res = await dispatch(c, body, key)
      receipt(res)
      if (k === 'auth' && a.includes('logout')) {
        town().set({
          connected: false,
          health: { setup: false, login: true, checked: true },
          data: {},
          weather: {},
          logs: [],
          selected: '',
          screen: [],
        })
      }
    } catch (e: any) {
      fail(e.message || String(e))
    } finally {
      wait(false)
    }
  }
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <div className="row">
        <button type="button" title="返回" disabled={busy} onClick={back}>
          <ChevronLeft size={21} />
        </button>
        <h3>{label}</h3>
      </div>
      {result ? (
        <>
          <Operation v={result} />
          <div className="row">
            <button className="primary" type="button" onClick={done}>
              完成
            </button>
            {result.id && (
              <button
                type="button"
                className="action"
                onClick={() => {
                  done()
                  go(k, result.id)
                }}
              >
                查看进度
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          {k === 'schedules' && (
            <small>
              {a === '+preview'
                ? '只看未来时间与冲突，不触发。'
                : a === 'simulate'
                  ? '用样本模拟，先核对资源消耗。'
                  : a === 'trigger-now'
                    ? '正式触发，可能产生费用和通知，请确认下次排班时间。'
                    : '请核对时区与错过执行窗口时的处理方式。'}
            </small>
          )}
          {k === 'models' && a === 'probe' && (
            <small>
              已选{' '}
              {
                String(values.tests)
                  .split(/[，,\n]/)
                  .filter(Boolean).length
              }{' '}
              项，可能产生多次付费调用。
            </small>
          )}
          {body ? (
            <>
              <p className="hint">
                {demo
                  ? '只更改本机演示数据。'
                  : '提交后可能影响真实资源或产生费用，请核对对象、范围和参数。'}
                {r?.version != null ? ' · v' + r.version : ''}
              </p>
              <pre>{pretty(safe(body))}</pre>
              {Object.keys(body).some(secret) && <small>敏感字段已隐藏</small>}
            </>
          ) : (
            <>
              {schema[k]?.description && !/\b(GET|POST|PATCH|DELETE|D\d{2})\b/.test(schema[k].description) && <small>{schema[k].description.split('→')[0]}</small>}
              {keys(c).map((f) => {
                const n = f.replace('!', ''),
                  required = f.endsWith('!') && a !== 'edit',
                  options = refs[n]
                    ? data[refs[n]] || []
                    : n === 'verdict'
                      ? [
                          { title: k === 'tasks' ? '通过' : '批准', id: 'APPROVE' },
                          { title: k === 'tasks' ? '返工' : '拒绝', id: 'REJECT' },
                        ]
                      : n === 'mode' && k === 'schedules'
                        ? [
                            { id: 'CRON', title: '重复 (Cron)' },
                            { id: 'ONCE', title: '单次执行' },
                          ]
                        : n === 'protocol' && k === 'endpoints'
                          ? [
                              { id: 'OPENAI_COMPAT', title: 'OpenAI 兼容 (OPENAI_COMPAT)' },
                              { id: 'OPENAI_RESPONSES', title: 'OpenAI Responses' },
                              { id: 'ANTHROPIC', title: 'Anthropic Claude' },
                              { id: 'GEMINI', title: 'Google Gemini' },
                            ]
                          : n === 'kind' && k === 'models'
                            ? [
                                { id: 'CHAT', title: '对话模型 (CHAT)' },
                                { id: 'EMBEDDING', title: '向量模型 (EMBEDDING)' },
                              ]
                            : n === 'mode' && k === 'spend-mandates'
                              ? [
                                  { id: 'STANDING', title: '持续有效 (STANDING)' },
                                  { id: 'ONCE', title: '单次授权 (ONCE)' },
                                ]
                              : n === 'kind' && k === 'privacy'
                                ? [
                                    { id: 'EXPORT', title: '导出数据 (EXPORT)' },
                                    { id: 'DELETE', title: '删除数据 (DELETE)' },
                                    { id: 'ANONYMIZE', title: '匿名化 (ANONYMIZE)' },
                                  ]
                                : n === 'kind' && k === 'concierge'
                                  ? [
                                      { id: 'REMINDER', title: '生活提醒' },
                                      { id: 'ERRAND', title: '待办事项' },
                                      { id: 'BILL', title: '账单缴费' },
                                      { id: 'HABIT', title: '日常习惯' },
                                    ]
                                  : n === 'observedState'
                                    ? [
                                        { id: 'CONFIRMED', title: '确认存在' },
                                        { id: 'PROVEN_ABSENT', title: '确认不存在' },
                                        { id: 'UNKNOWN', title: '仍未知' },
                                        { id: 'CANCELLED', title: '已取消' },
                                      ]
                                    : n === 'outcome'
                                      ? [
                                          { id: 'DELIVERED', title: '已送达' },
                                          { id: 'FAILED', title: '已失败' },
                                          { id: 'UNKNOWN', title: '仍未知' },
                                        ]
                                      : n === 'probeType'
                                        ? [
                                            { id: 'inspect_state_probe', title: '状态探测' },
                                            { id: 'inspect_workspace_diff', title: '工作区差异' },
                                            { id: 'inspect_terminal_tail', title: '终端末尾' },
                                          ]
                                        : null
                const p = {
                  value: values[n],
                  onChange: (e: any) => changeValue(n, e.target.value),
                  required,
                }
                if (
                  k === 'schedules' &&
                  ((n === 'expression' && values.mode === 'ONCE') ||
                    (n === 'runAt' && values.mode !== 'ONCE'))
                )
                  return null
                return (
                  <label key={n}>
                    {fieldNames[n] || n}
                    {required ? ' *' : ''}
                    {options?.length ? (
                      <select {...p}>
                        <option value="">请选择</option>
                        {options.map((x: Row) => (
                          <option key={x.id} value={x.id}>
                            {x.title}
                          </option>
                        ))}
                      </select>
                    ) : arrays.includes(n) ||
                      jsons.includes(n) ||
                      ['objective', 'rawGoal', 'wish', 'content', 'goal', 'solution'].includes(n) ? (
                      <textarea
                        {...p}
                        placeholder={
                          arrays.includes(n) ? '每行一项' : jsons.includes(n) ? 'JSON' : undefined
                        }
                      />
                    ) : (
                      <input
                        {...p}
                        placeholder={
                          n === 'value' && k === 'config'
                            ? 'JSON 值，例如 20、true、"文本"'
                            : refs[n]
                              ? '资源编号'
                              : undefined
                        }
                        type={
                          secret(n)
                            ? 'password'
                            : numbers.includes(n)
                              ? 'number'
                              : dates.includes(n)
                                ? 'datetime-local'
                                : n === 'ledgerDate'
                                  ? 'date'
                                  : 'text'
                        }
                        step="any"
                        autoComplete="off"
                      />
                    )}
                  </label>
                )
              })}
              <ExtraFields
                c={c}
                onChange={(v) => {
                  options(v)
                  change(uid())
                }}
              />
              {k !== 'auth' && (
                <details open={!keys(c).length}>
                  <summary>附加参数 · JSON</summary>
                  <textarea
                    value={more}
                    placeholder="{}"
                    onChange={(e) => {
                      add(e.target.value)
                      change(uid())
                    }}
                  />
                </details>
              )}
            </>
          )}
          {paused && <small>急停中，真实执行以服务端限制为准。</small>}
          <ErrorLine msg={err} />
          <button disabled={busy} className="primary">
            {busy ? '等待回执…' : body ? (demo ? '确认演练' : '确认提交') : '核对操作'}{' '}
            <ArrowRight size={16} />
          </button>
        </>
      )}
    </form>
  )
}
export function Uploader({ done }: { done: () => void }) {
  const [file, choose] = useState<File>(),
    [busy, wait] = useState(false),
    [err, fail] = useState(''),
    [progress, set] = useState(0),
    job = useRef<Row>({})
  async function send() {
    if (!file || busy) return
    wait(true)
    fail('')
    try {
      if (demo) {
        const r = {
          id: uid(),
          title: file.name,
          desc: file.size + ' B · 本地文件信息',
          state: 'READY',
          preview: /\.(txt|md|csv|json)$/i.test(file.name)
            ? await file.slice(0, 4096).text()
            : '只登记文件名与大小，未上传',
        }
        town().update('depot', [r, ...town().data.depot])
        done()
        return
      }
      if (!job.current.uploadId) {
        const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
        // V7.2 chunked-upload contract: fileName / expectedBytes / expectedSha256,
        // and the server wraps the session row as { upload }.
        const created: Row = await request('/depot/uploads', 'POST', {
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          expectedBytes: file.size,
          expectedSha256: [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join(''),
          purpose: 'ATTACHMENT',
        })
        const up: Row = created?.upload ?? created ?? {}
        const uploadId = String(up.uploadId ?? up.upload_id ?? '')
        const partBytes = Number(up.partBytes ?? up.part_bytes ?? 0)
        if (!uploadId || !(partBytes > 0)) throw Error('服务未返回上传编号或分片大小')
        job.current = { uploadId, partBytes }
      }
      const { uploadId, partBytes } = job.current
      if (!uploadId || !(partBytes > 0)) throw Error('服务未返回上传编号或分片大小')
      const path = '/depot/uploads/' + enc(uploadId)
      const status: Row = await request(path)
      const loaded: Row = status?.upload ?? status ?? {}
      const have = Array.isArray(loaded.receivedParts)
        ? loaded.receivedParts
        : Array.isArray(loaded.received_parts)
          ? loaded.received_parts
          : []
      for (let i = 0; i * partBytes < file.size; i++) {
        if (!have.map(Number).includes(i + 1))
          await request(
            path + '/parts/' + (i + 1),
            'PUT',
            file.slice(i * partBytes, (i + 1) * partBytes),
            uploadId + '-' + (i + 1),
          )
        set(Math.min(100, Math.round((((i + 1) * partBytes) / file.size) * 100)))
      }
      await request(path + '/complete', 'POST', {}, uploadId + '-complete')
      await loadRows('depot')
      done()
    } catch (e: any) {
      fail(e.message)
    } finally {
      wait(false)
    }
  }
  return (
    <div className="stack">
      <h3>材料送往驿站</h3>
      <p>
        {demo
          ? '仅登记名称、大小及文本前 4 KB，保存在此浏览器，请使用测试材料。'
          : '普通附件 · SHA-256 校验 · 中断后可在此继续上传。'}
      </p>
      <input
        type="file"
        disabled={busy || !!job.current.uploadId}
        onChange={(e) => choose(e.target.files?.[0])}
      />
      <progress max="100" value={progress} />
      <ErrorLine msg={err} />
      <div className="row">
        <button
          className="action"
          disabled={busy}
          onClick={async () => {
            try {
              if (job.current.uploadId)
                await request('/depot/uploads/' + enc(job.current.uploadId), 'DELETE')
              done()
            } catch (e: any) {
              fail(e.message)
            }
          }}
        >
          取消
        </button>
        <button className="primary" disabled={!file || busy} onClick={send}>
          <UploadCloud size={16} />
          {busy ? '传输中' : demo ? '登记材料' : '开始或继续上传'}
        </button>
      </div>
    </div>
  )
}
