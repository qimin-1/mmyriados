import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { existsSync, readFileSync as read } from 'node:fs'

test('PWA manifest declares a standalone app with 192/512 icons', () => {
  const manifest = JSON.parse(read('dist/manifest.webmanifest', 'utf8'))
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.scope, '/')
  const icons = manifest.icons
  const sizes = new Set(icons.filter((i) => i.purpose !== 'maskable').map((i) => i.sizes))
  assert(sizes.has('192x192') && sizes.has('512x512'))
  assert(icons.some((i) => i.purpose === 'maskable' && i.sizes === '512x512'))
  for (const icon of icons) {
    assert(existsSync('dist/' + icon.src.replace(/^\//, '')), icon.src)
  }
})

test('index.html links the manifest, apple-touch icon and theme', () => {
  const html = read('dist/index.html', 'utf8')
  assert(html.includes('rel="manifest"'))
  assert(html.includes('apple-touch-icon'))
  assert(html.includes('apple-mobile-web-app-capable'))
  assert(html.includes('content="#008090"'))
})

test('service worker bypasses API and websocket paths, and caches the shell', () => {
  const sw = read('dist/sw.js', 'utf8')
  assert(sw.includes("startsWith('/api/')"))
  assert(sw.includes("startsWith('/ws')"))
  assert(sw.includes('/assets/'))
  assert(sw.includes("caches.match('/index.html')"))
  assert(sw.includes("'/manifest.webmanifest'"))
})

test('the built bundle registers /sw.js', () => {
  const html = read('dist/index.html', 'utf8')
  const m = html.match(/src="\.\/assets\/([^"]+\.js)"/)
  assert(m, 'bundle script tag')
  const code = read('dist/assets/' + m[1], 'utf8')
  assert(code.includes('serviceWorker'))
  assert(code.includes('/sw.js'))
})
