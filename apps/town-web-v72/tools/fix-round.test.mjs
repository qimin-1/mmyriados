import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'

// Regression coverage for the console-side fixes found during the exhaustive real-usage pass.
const bundle = buildSync({
  stdin: {
    contents: ['domain', 'actions', 'store', 'transport']
      .map((k) => 'export * from "./src/' + k + '"')
      .join(';'),
    resolveDir: process.cwd(),
    loader: 'tsx',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  jsx: 'automatic',
}).outputFiles[0].text

function boot(mode = 'v72') {
  const m = { exports: {} }
  new Function('module', 'require', 'window', 'localStorage', bundle)(
    m,
    createRequire(import.meta.url),
    { TOWN_CONFIG: { mode }, setInterval, clearInterval },
    { getItem: () => null, setItem: () => {} },
  )
  return m.exports
}

test('normalize never renders object-valued summary/description as [object Object]', () => {
  const { normalize } = boot()
  const r = normalize('runs', { run_id: 'r1', summary: { note: 'x' }, description: { a: 1 }, status: 'SETTLED' }, 0)
  assert.equal(r.id, 'r1')
  assert.equal(r.noRef, false)
  assert.notEqual(r.title, '[object Object]')
  assert.notEqual(r.desc, '[object Object]')
})

test('normalize exposes expected-runs, permissions and depot identifiers and friendly titles', () => {
  const { normalize } = boot()
  const p = normalize('permissions', { grant_id: 'g1', principal: 'agent:mayor', resource: 'zone.citadel' }, 0)
  assert.equal(p.id, 'g1')
  assert.equal(p.noRef, false)
  assert.match(p.title, /agent:mayor/)
  const e = normalize('expected-runs', { expected_id: 'e1', stream_key: 'daily', period_key: '2026-12-16' }, 0)
  assert.equal(e.id, 'e1')
  assert.equal(e.noRef, false)
  assert.match(e.title, /daily/)
  const d1 = normalize('depot', { artifact_uri: 'depot://sha256:x/f.txt' }, 0)
  assert.equal(d1.id, 'depot://sha256:x/f.txt')
  assert.equal(d1.noRef, false)
  const d2 = normalize('depot', { link_id: 'l1', artifact_uri: 'depot://sha256:x/f.txt' }, 0)
  assert.equal(d2.id, 'l1')
  assert.equal(d2.noRef, false)
})

test('new action fields match the console forms and defaults', () => {
  const { keys, defaults, build } = boot()
  assert.deepEqual(keys({ k: 'devices', a: 'pair' }), ['deviceType'])
  assert.equal(defaults({ k: 'devices', a: 'pair' }).deviceType, 'ANDROID_PIXEL_APP')
  assert.equal(defaults({ k: 'quota', a: 'topup' }).scopeType, 'ZONE')
  assert.deepEqual(keys({ k: 'depot', a: 'share' }), ['recipientRef!'])
  assert.deepEqual(keys({ k: 'endpoints', a: 'clone' }), ['newEndpointId!', 'displayName!'])
  const clone = build({ k: 'endpoints', a: 'clone' }, { newEndpointId: 'ep2', displayName: 'E' }, '')
  assert.deepEqual(clone, { newEndpointId: 'ep2', displayName: 'E' })
  assert.deepEqual(keys({ k: 'nexus', a: 'confirm-relation' }), ['edgeId!'])
  assert.deepEqual(keys({ k: 'incidents', a: 'create' }), ['fingerprint!', 'severity', 'ownerAgentId', 'deadline', 'impact'])
  const inc = defaults({
    k: 'incidents',
    a: 'edit',
    r: { ownerRef: 'mayor', dueAt: '2026-12-20T02:00:00.000Z' },
  })
  assert.equal(inc.ownerAgentId, 'mayor')
  assert.equal(inc.deadline, '2026-12-20T10:00')
  const quota = build({ k: 'quota', a: 'topup' }, { scopeType: 'ZONE', scopeId: 'zone.citadel', amount: '1234', ledgerDate: '2026-12-16', reason: 'e2e' }, '')
  assert.equal(quota.amount, 1234)
  assert.equal(quota.ledgerDate, '2026-12-16')
})
