import { useEffect, useState } from 'react'
import { config, demo, legacy, Row } from './domain'
import { getSky, town, useTown } from './store'
import { request } from './transport'
// An explicitly enabled extension. Never use theme overrides or send nearby device identifiers.
export function environmentContext() {
  const { weather: w } = town()
  const timezone = config.timezone || 'Asia/Shanghai'
  const { season, isOld } = getSky({ weather: w, pref: { season: 'auto', theme: 'auto', weather: 'auto' } })
  const body: Row = { timezone, season, clientTime: new Date().toISOString() }
  if (!isOld && w.weather && w.observedAt) {
    const data: Row = {}
    for (const key of ['temperatureC', 'humidity', 'wind', 'windSpeed', 'airQualityIndex', 'uvIndex'])
      if (Number.isFinite(w[key])) data[key] = w[key]
    if (['clear', 'cloudy', 'overcast', 'rain', 'storm', 'fog', 'snow'].includes(w.weather))
      data.weather = w.weather
    data.observedAt = w.observedAt
    body.observation = data
  }
  return body
}
export function ContextBridge() {
  const { pref, connected, paused, health } = useTown()
  const enabled =
    !!config.contextBridge &&
    !legacy &&
    !demo &&
    pref.shareEnvironment &&
    connected &&
    !paused &&
    !health.login
  useEffect(() => {
    if (!enabled) return
    let running = false,
      closed = false
    async function post() {
      if (running || closed || document.hidden) return
      running = true
      try {
        const res = await request('/world/context', 'POST', environmentContext())
        if (!closed)
          town().set({
            health: {
              ...town().health,
              contextState: res.acceptedAt ? '服务端接收时间 ' + res.acceptedAt : '未返回接收时间',
            },
          })
      } catch (e: any) {
        if (!closed) town().set({ health: { ...town().health, contextState: e.message } })
      } finally {
        running = false
      }
    }
    void post()
    const h = setInterval(post, 300000)
    return () => {
      closed = true
      clearInterval(h)
    }
  }, [enabled])
  return null
}
export function SyncConsent() {
  const { prefs, pref, health } = useTown()
  const [ask, show] = useState(false)
  if (!config.contextBridge || legacy || demo) return null
  return (
    <div className="stack">
      <h3>让镇民了解当前环境</h3>
      <p>
        页面打开且在线时每 5
        分钟向本城服务器发送系统时间、时区、季节和有效的室外观测。不会请求定位或发送室内数据。停用后停止后续发送。
      </p>
      {ask && <pre>{JSON.stringify(environmentContext(), null, 2)}</pre>}
      {pref.shareEnvironment && <small>{health.contextState || '等待接收回执'}</small>}
      <button
        className="action"
        onClick={() => {
          if (!ask && !pref.shareEnvironment) {
            show(true)
            return
          }
          prefs({ shareEnvironment: !pref.shareEnvironment })
          show(false)
        }}
      >
        {pref.shareEnvironment ? '停止共享' : ask ? '确认开启共享' : '预览共享内容'}
      </button>
    </div>
  )
}
