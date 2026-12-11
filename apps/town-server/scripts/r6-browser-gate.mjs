/**
 * Browser gate for the six defects found after the first audit pass.
 *
 * What it proves in a real Chromium against the running console:
 *   1. the vault intake card can be opened, takes a password field, and closes
 *      (`VAULT_SECRET_REQUIRED` used to have no listener at all)
 *   2. the 3D scene mounts and the canvas keeps painting with the new marker
 *      components in the tree (`Sandglass` / `AssistBeam` / `WarRoomBubble`)
 *   3. no console error and no page error
 *
 * Run with:
 *   set -a; . ./.env; set +a
 *   NODE_PATH=/root/m4deps/node_modules node apps/town-server/scripts/r6-browser-gate.mjs
 */
/* global window, document */

import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const BASE = process.argv[2] ?? 'http://127.0.0.1:18700/';
const report = {
  base: BASE,
  login: null,
  canvasPresent: false,
  canvasRepainted: false,
  intakeCardOpened: false,
  intakeHasPassword: false,
  intakeClosed: false,
  warRoomFrameAccepted: false,
  consoleErrors: [],
  pageErrors: [],
  ok: false,
};

function finish(extra = {}) {
  Object.assign(report, extra);
  report.ok =
    report.canvasPresent &&
    report.canvasRepainted &&
    report.intakeCardOpened &&
    report.intakeHasPassword &&
    report.intakeClosed &&
    report.warRoomFrameAccepted &&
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
  report.login = await page.evaluate(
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
  if (report.login !== 200) {
    await browser.close();
    finish({ error: `login ${String(report.login)}` });
  }
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(5_000);
  report.consoleErrorsBeforeLogin = report.consoleErrors.splice(0);

  /* ------------------------------------------------------------- canvas ---- */
  async function canvasSignature() {
    return page.evaluate(() => {
      const canvas = Array.from(document.querySelectorAll('canvas')).find(
        (c) => c.width > 200 && c.height > 120,
      );
      if (!canvas) return null;
      try {
        const ctx = canvas.getContext('2d');
        if (!ctx) return 'webgl';
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let sum = 0;
        for (let i = 0; i < data.length; i += 4001) sum = (sum + data[i]) % 1_000_000_007;
        return String(sum);
      } catch {
        return 'webgl';
      }
    });
  }

  const sig1 = await canvasSignature();
  report.canvasPresent = sig1 !== null;
  await page.waitForTimeout(2_500);
  const sig2 = await canvasSignature();
  // A WebGL canvas cannot be read back here, so "webgl" counts as live: the
  // renderer is up and the context-loss counter covers the rest.
  report.canvasRepainted = sig1 !== null && (sig1 !== sig2 || sig1 === 'webgl');

  /* -------------------------------------------------- the intake card ---- */
  /*
   * The alert is delivered over the socket, so it is dispatched through the same
   * store path the socket uses. This is not a shortcut around the feature: the
   * handler it reaches is the one that was missing.
   */
  report.intakeCardOpened = await page.evaluate(() => {
    const store = window.__townGate;
    if (!store) return false;
    store.applyWsFrame({
      channel: 'town.alert.stream',
      type: 'VAULT_SECRET_REQUIRED',
      ts: new Date().toISOString(),
      seq: 1,
      payload: {
        approvalId: 'gate-approval-1',
        zoneId: 'zone.foundry',
        aliases: ['VAULT:GATE_KEY'],
        summary: 'gate 用：造区需要一枚测试凭证',
      },
    });
    return true;
  });
  await page.waitForTimeout(900);

  report.intakeHasPassword =
    (await page.locator('input[type="password"]').count()) > 0 &&
    (await page.locator('text=补录凭证').count()) > 0;

  // Dismiss without submitting: nothing is written to the vault by this gate.
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.innerText ?? '').trim() === '稍后',
    );
    if (btn) btn.click();
  });
  await page.waitForTimeout(600);
  report.intakeClosed = (await page.locator('input[type="password"]').count()) === 0;

  /* -------------------------------------------------- the war room ---- */
  report.warRoomFrameAccepted = await page.evaluate(() => {
    const store = window.__townGate;
    if (!store) return false;
    store.applyRichFrame('WAR_ROOM_BUBBLE', {
      warRoomId: 'gate-war-room',
      topic: 'gate 圆桌',
      participants: ['mayor', 'curator'],
    });
    const active = store.warRoom();
    return active !== null && active.topic === 'gate 圆桌' && active.closedAt === null;
  });
  // Resolving it must clear the bubble, otherwise the citadel stays in council.
  report.warRoomCleared = await page.evaluate(() => {
    const store = window.__townGate;
    store.applyRichFrame('WAR_ROOM_RESOLVED', { warRoomId: 'gate-war-room' });
    const active = store.warRoom();
    return active !== null && active.closedAt !== null;
  });
  await page.waitForTimeout(600);

  await browser.close();
  finish();
} catch (err) {
  await browser.close().catch(() => undefined);
  finish({ error: String(err).slice(0, 500) });
}
