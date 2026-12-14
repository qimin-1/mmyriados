import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { buildSync } from 'esbuild'
import { readFileSync as read } from 'node:fs'
import { createRequire } from 'node:module'
const bundle = buildSync({
  stdin: {
    contents: ['domain', 'actions', 'store', 'transport', 'ContextBridge', 'atlas']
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
function boot(mode = 'demo') {
  const m = { exports: {} }
  new Function('module', 'require', 'window', 'localStorage', bundle)(
    m,
    createRequire(import.meta.url),
    { TOWN_CONFIG: { mode }, setInterval, clearInterval },
    { getItem: () => null, setItem: () => {} },
  )
  return m.exports
}
test('offline preview has no CDN scripts or separate bundles', () => {
  const file = read('Town-Preview.html', 'utf8')
  assert(!file.includes('./assets/'))
  assert(!file.match(/<script[^>]+src=/))
  assert(file.includes('mode:"demo"'))
})
test('routes have readable Chinese names and menu groups', () => {
  const { schema, titles, nameOf, groups } = boot()
  for (const [k, v] of Object.entries(schema)) {
    if (!['auth', 'town'].includes(k)) {
      assert(titles[k], k)
      assert(Object.values(groups).flat().includes(k), k)
    }
    for (const a of v.actions)
      if (!['+ws-ticket', '+emergency-stop'].includes(a)) assert.match(nameOf(a), /[一-龥]/, a)
  }
})
test('both live modes boot without demo objects', () => {
  for (const mode of ['v72', 'legacy']) {
    const api = boot(mode)
    assert.deepEqual(api.town().data, {})
    assert(!api.town().connected)
  }
})
test('route scoping and opaque identifiers', () => {
  const { endpoint, selectedParent, enc } = boot('v72')
  assert.throws(() => endpoint('blackboard'))
  selectedParent.blackboard = '目标/1'
  assert.equal(endpoint('blackboard'), '/campaigns/' + encodeURIComponent('目标/1') + '/blackboard')
  selectedParent.releases = 'zone.1'
  assert.equal(endpoint('releases'), '/zones/zone.1/releases')
  assert.equal(endpoint('candidates', true), '/library/candidates')
  assert.throws(() => enc('..'))
})
test('weather preview cannot change observed context or upload hidden data', () => {
  const { town, environmentContext, getSky } = boot('v72')
  const weather = {
    weather: 'rain',
    temperatureC: 12,
    indoorTemperatureC: 26,
    latitude: 21,
    observedAt: new Date().toISOString(),
  }
  town().set({ weather })
  town().prefs({ weather: 'snow', season: 'summer' })
  assert.equal(getSky(town()).weather, 'snow')
  const out = environmentContext().observation
  assert.equal(out.weather, 'rain')
  assert.equal(out.latitude, undefined)
  assert.equal(out.indoorTemperatureC, undefined)
  town().set({ weather: { ...weather, observedAt: '1999-01-01T00:00:00Z' } })
  assert.equal(environmentContext().observation, undefined)
})
test('approval must match a snapshot and use its version', () => {
  const { build } = boot('v72'),
    c = { k: 'approvals', a: 'decide', r: { version: 3, actionHash: 'h' } }
  assert.throws(() => build({ ...c, r: {} }, { verdict: 'REJECT' }, ''))
  assert.deepEqual(build(c, { verdict: 'APPROVE' }, ''), {
    verdict: 'APPROVE',
    expectedVersion: 3,
    actionHash: 'h',
  })
})
test('intake is valid before finding a zone, ordinary tasks require one', () => {
  const { build } = boot()
  const data = { sourceRef: 'a', goal: 'b', acceptance: 'A\nB' }
  assert.deepEqual(build({ k: 'intakes', a: 'create' }, data, '').acceptance, ['A', 'B'])
  assert.throws(() => build({ k: 'tasks', a: 'create' }, { ...data, title: 'x', objective: 'b' }, ''))
})
test('demo decisions become a separate approval before execution', async () => {
  const { dispatch, town } = boot()
  const r = town().data['decision-items'][0]
  await dispatch({ k: 'decision-items', a: 'check-and-open', r }, {}, '1')
  const item = town().data['decision-items'][0]
  assert.equal(item.state, 'AWAITING_APPROVAL')
  assert.equal(town().data.approvals[0].id, item.approvalId)
})
test('credentials excluded from projections and receipts', () => {
  const { safe } = boot('v72')
  assert.deepEqual(
    safe({
      api_key: 'x',
      password: 'x',
      ticket: 'x',
      ciphertext: 'x',
      secretRef: 'id',
      data: { accessToken: 'x' },
    }),
    { secretRef: 'id', data: {} },
  )
})

test('600 extension projects stay outside the ten original islands, with 6 parcels in reserve', () => {
  const { layout, zones } = boot()
  const extra = Array.from({ length: 600 }, (_, i) => ({ id: 'repo-' + i, key: 'repo-' + i }))
  const a = layout([...zones, ...extra])
  assert.equal(a.core.length, 10)
  assert.equal(a.pages.length, 101)
  assert.equal(new Set(extra.map((z) => JSON.stringify(a.lookup.get(z.id)))).size, 600)
  assert(a.pages[100].every((x) => x.empty))
  const b = layout([...extra, ...zones].reverse())
  assert.deepEqual(b.pages, a.pages)
})
test('occupied cells are retained and conflicting parcels follow deterministic fallback', () => {
  const { layout } = boot()
  const a = layout([
    { id: 'a', district: 2, baySlot: 5 },
    { id: 'b', district: 2, baySlot: 5 },
    { id: 'c', baySlot: -1 },
  ])
  assert.equal(a.pages[1][5].id, 'a')
  assert.equal(a.pages[0][0].id, 'b')
  assert.equal(a.pages[0][1].id, 'c')
})
test('blank dismissal clears all overlays without requesting a camera reset', () => {
  const { town, dismiss } = boot()
  town().set({ selected: 'mayor', focus: 'zone.citadel' })
  dismiss()
  assert.equal(town().focus, '')
  assert.equal(town().selected, '')
  town().open('plan')
  town().open('prefs')
  dismiss()
  assert.equal(town().screen.length, 0)
})
