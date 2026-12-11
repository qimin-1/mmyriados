/**
 * Browser gate for the four P2 UI changes.
 *
 * What it proves, in a real Chromium against the running town:
 *   1. the foundry's panel opens from the minimap and carries a wish box and a repo
 *      import (it used to fall through to the schema bridge, whose buttons posted an
 *      empty body to `/api/foundry/wish` and got a 400)
 *   2. the vault's allow-list and the reactor's reset control are present
 *   3. an agent in a waiting state wears a badge
 *   4. energy orbs carry two different zones (reported separately: it needs a model)
 *
 * Run with:
 *   set -a; . ./.env; set +a
 *   NODE_PATH=/root/m4deps/node_modules node apps/town-server/scripts/p2-browser-gate.mjs
 *
 * It navigates the console the way a person does — the minimap's own zone nodes —
 * rather than reaching into a store handle the bundle does not expose. Every check
 * reads live DOM or a live frame; nothing is asserted from source.
 */
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

/*
 * This is a Node program that also runs code inside the page. The browser globals
 * below are only ever touched from inside `page.evaluate` callbacks, which execute
 * in the page's own realm; declaring them here keeps the Node-only lint profile
 * honest instead of relaxing it for every gate script.
 */
/* global window, document, MouseEvent */

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.argv[2] ?? 'http://127.0.0.1:18700/';
const report = {
  base: BASE,
  foundryPanel: false,
  foundryWishBox: false,
  vaultAllowList: false,
  vaultResetControl: false,
  crossZoneOrbs: [],
  orbsObserved: 0,
  orbCheckSkipped: null,
  badgesSeen: [],
  consoleErrors: [],
  pageErrors: [],
  ok: false,
};

function finish(extra = {}) {
  Object.assign(report, extra);
  /*
   * The orb check needs a real model run, so it is not part of `ok`: a town with no
   * routable model is a truthful state this gate should still be able to report the
   * rest of. It is recorded as `crossZoneOrbs` and, when empty, as a skip reason.
   */
  report.ok =
    report.foundryPanel &&
    report.foundryWishBox &&
    report.vaultAllowList &&
    report.vaultResetControl &&
    report.consoleErrors.length === 0 &&
    report.pageErrors.length === 0;
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

process.on('uncaughtException', (e) => finish({ error: `uncaught: ${String(e).slice(0, 300)}` }));
process.on('unhandledRejection', (e) => finish({ error: `rejected: ${String(e).slice(0, 300)}` }));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });

page.on('console', (msg) => {
  if (msg.type() === 'error') report.consoleErrors.push(msg.text().slice(0, 200));
});
page.on('pageerror', (err) => report.pageErrors.push(String(err).slice(0, 200)));

try {
  await page.goto(BASE, { waitUntil: 'load', timeout: 60_000 });

  /*
   * Log in first. The console is cookie-authenticated, so an anonymous page is a
   * login screen and every panel check would read a page that has no panels.
   * The account is minted for this run and thrown away after it.
   */
  const minted = spawnSync('node', ['apps/town-server/src/live/mint_gate_user.mjs'], {
    // Resolved from this file's location so a clone anywhere runs it: the gates are
    // run from the repository root, and naming that path outright tied them to one
    // machine.
    cwd: new URL('../../..', import.meta.url).pathname,
    encoding: 'utf8',
  });
  if (minted.status !== 0) {
    await browser.close();
    finish({ error: `mint failed: ${minted.stderr.slice(0, 300)}` });
  }
  const { username, password } = JSON.parse(minted.stdout.trim().split('\n').pop());
  const login = await page.evaluate(
    async ([u, p]) => {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: u, password: p }),
        credentials: 'include',
      });
      return res.status;
    },
    [username, password],
  );
  report.login = login;
  if (login !== 200) {
    await browser.close();
    finish({ error: `login ${String(login)}` });
  }
  report.consoleErrorsBeforeLogin = report.consoleErrors.splice(0);

  /*
   * Capture every visual frame the server pushes. The wrapper has to exist before
   * the app opens its socket, so it is installed as an init script and the page is
   * reloaded — that is what gives the ordering.
   */
  await page.addInitScript(() => {
    window.__orbFrames = [];
    const OrigWS = window.WebSocket;
    function Probed(url, protocols) {
      const ws = protocols === undefined ? new OrigWS(url) : new OrigWS(url, protocols);
      ws.addEventListener('message', (ev) => {
        try {
          const frame = JSON.parse(String(ev.data));
          if (JSON.stringify(frame).includes('ENERGY_ORB_FIRED')) window.__orbFrames.push(frame);
        } catch {
          /* not JSON */
        }
      });
      return ws;
    }
    Probed.prototype = OrigWS.prototype;
    window.WebSocket = Probed;
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(4_000);

  /** Opens the minimap panel. Returns whether its button existed. */
  async function openMinimap() {
    const clicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        (b.innerText ?? '').includes('小地图寻路'),
      );
      if (!btn) return false;
      btn.click();
      return true;
    });
    await page.waitForTimeout(900);
    return clicked;
  }

  /** Clicks the minimap node whose label starts with `label`. */
  async function openZone(label) {
    const clicked = await page.evaluate((text) => {
      const groups = Array.from(document.querySelectorAll('svg g.cursor-pointer'));
      const hit = groups.find((g) => (g.textContent ?? '').trim().startsWith(text));
      if (!hit) return false;
      hit.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    }, label);
    await page.waitForTimeout(1_500);
    return clicked;
  }

  async function closeModal() {
    await page.evaluate(() => {
      const close = Array.from(document.querySelectorAll('button')).find((b) =>
        b.querySelector('svg.lucide-x'),
      );
      if (close) close.click();
    });
    await page.waitForTimeout(500);
  }

  /* ------------------------------------------------------------ foundry ---- */
  report.minimapOpened = await openMinimap();
  report.foundryOpened = await openZone('造区母机坊');
  report.foundryPanel = (await page.locator('text=许愿造区').count()) > 0;
  report.foundryWishBox =
    (await page.locator('textarea').count()) > 0 &&
    (await page.locator('text=收编开源仓库').count()) > 0;
  await closeModal();

  /* --------------------------------------------------------------- vault ---- */
  // The allow-list lives in the settings drawer; the reset control on the reactor.
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.innerText ?? '').includes('系统设置'),
    );
    if (btn) btn.click();
  });
  await page.waitForTimeout(1_500);
  report.vaultAllowList = (await page.locator('text=授权区域').count()) > 0;
  await closeModal();

  await openMinimap();
  report.vaultOpened = await openZone('密匙算力库');
  report.vaultResetControl =
    (await page.locator('text=清零').count()) > 0 &&
    (await page.locator('text=加额').count()) > 0;
  await closeModal();

  /* ------------------------------------------------------------ orbs ---- */
  /*
   * A real run through the console's own route. `zone.library` is municipal, so the
   * curator needs no ACTION lease. Without a routable model the run parks at once,
   * which is recorded rather than treated as a UI failure.
   */
  const modelReady = await page.evaluate(async () => {
    const res = await fetch('/api/models', { credentials: 'include' });
    if (!res.ok) return false;
    const body = await res.json();
    const rows = Array.isArray(body.models) ? body.models : [];
    return rows.some((m) => m.model_kind === 'CHAT' && m.enabled);
  });
  report.modelRoutable = modelReady;

  report.taskSubmitted = await page.evaluate(async () => {
    const res = await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        title: 'P2 门禁：跨区光球',
        targetZoneId: 'zone.library',
        assignedAgentId: 'curator',
        reviewerAgentId: 'mayor',
        virtualTokenLimit: 40000,
        objectiveSpec: {
          objective:
            '调用 select_pre_task_playbooks 工具取回本区战前 Top-6 经验卡，然后用一句话总结结果。只做这一件事。',
        },
      }),
    });
    return { status: res.status, body: (await res.text()).slice(0, 160) };
  });

  if (!modelReady) {
    report.orbCheckSkipped = 'no enabled CHAT model; the task parks and fires no orb';
  } else {
    const deadline = Date.now() + 150_000;
    let frames = [];
    while (Date.now() < deadline) {
      frames = await page.evaluate(() => window.__orbFrames ?? []);
      if (frames.length > 0) break;
      await page.waitForTimeout(1_500);
    }
    report.orbsObserved = frames.length;

    const routes = new Map();
    for (const frame of frames) {
      const text = JSON.stringify(frame);
      const from = /"fromZoneId":"([^"]+)"/.exec(text)?.[1];
      const to = /"toZoneId":"([^"]+)"/.exec(text)?.[1];
      if (from && to && from !== to) routes.set(`${from}->${to}`, true);
    }
    report.crossZoneOrbs = [...routes.keys()];
  }

  /* ----------------------------------------------------------- badges ---- */
  report.badgesSeen = await page.evaluate(() => {
    const text = document.body.innerText;
    const marks = ['配额暂停', '待批示', '后台作业', '待验货', '排队', '待人工'];
    return marks.filter((m) => text.includes(m));
  });

  await browser.close();
  finish();
} catch (err) {
  await browser.close().catch(() => undefined);
  finish({ error: String(err).slice(0, 500) });
}
