import { create } from 'zustand'
import { Row } from './domain'
import { town } from './store'
import { sites, ports } from './world'

export type Layout = { core: Row[]; pages: Row[][]; lookup: Map<string, { page: number; slot: number }> }
export const useAtlas = create<{ page: number; set: (n: number) => void }>((set) => ({
  page: 0,
  set: (page) => set({ page }),
}))
export function layout(zones: Row[]): Layout {
  const core: Row[] = [],
    pages: Row[][] = [],
    lookup = new Map<string, { page: number; slot: number }>(),
    taken = new Set<string>()
  const custom: Row[] = []
  for (const z of zones) {
    if (Object.hasOwn(sites, z.key) && !taken.has(z.key)) {
      taken.add(z.key)
      core.push(z)
      lookup.set(z.id, { page: 0, slot: 0 })
    } else custom.push(z)
  }
  core.sort((a, b) => Object.keys(sites).indexOf(a.key) - Object.keys(sites).indexOf(b.key))
  const count = ports.length
  function next() {
    const p = pages.length + 1
    pages.push(
      ports.map((_, i) => ({
        key: 'lot',
        id: 'vacant/' + p + '/' + i,
        title: '预留地 ' + (i + 1),
        empty: true,
        baySlot: i,
        district: p,
      })),
    )
  }
  next()
  // Respect assigned cells first. Unassigned or conflicting districts spill to the next free lot.
  const remaining = []
  const place = (z: Row, page: number, slot: number) => {
    pages[page - 1][slot] = { ...z, key: 'project', baySlot: slot, district: page }
    lookup.set(z.id, { page, slot })
  }
  for (const z of custom.sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
    const p = z.district,
      k = z.baySlot
    if (
      Number.isInteger(p) &&
      p > 0 &&
      p <= Math.max(1000, custom.length) &&
      Number.isInteger(k) &&
      k >= 0 &&
      k < count
    ) {
      while (pages.length < p) next()
      if (pages[p - 1][k].empty) {
        place(z, p, k)
        continue
      }
    }
    remaining.push(z)
  }
  let head = 0
  for (const z of remaining) {
    while (pages[head]?.every((x) => !x.empty)) head++
    if (!pages[head]) next()
    place(
      z,
      head + 1,
      pages[head].findIndex((x) => x.empty),
    )
  }
  if (pages.every((pg) => pg.every((x) => !x.empty))) next()
  return { core, pages, lookup }
}
export function sail(page: number) {
  town().set({ screen: [], selected: '', focus: 'home' })
  useAtlas.getState().set(page)
}
export function dismiss() {
  const s = town()
  if (!s.health.login && (s.selected || s.screen.length || s.focus))
    s.set({ selected: '', screen: [], focus: '' })
}
