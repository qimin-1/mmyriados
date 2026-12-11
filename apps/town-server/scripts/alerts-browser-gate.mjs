/**
 * Gate: a warning the server publishes now reaches the owner's HUD.
 *
 * `TOAST_WARNING` is emitted from eight places (a failed graph link, an embedding
 * reindex that could not run, a backup that did not write, a degraded endpoint
 * cascade) and only the ERROR variant was on the toast list, so every warning was
 * dropped on the floor. This injects the frame through the same store handler the
 * socket uses and reads the toast out of the DOM.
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
  warningToastShown: false,
  warningText: null,
  infoToastShown: false,
  modelUnavailableToast: false,
  housekeepingNotShown: false,
  emergencyFlagFromSnapshot: null,
  consoleErrors: [],
  pageErrors: [],
  ok: false,
};

function finish(extra = {}) {
  Object.assign(report, extra);
  report.ok =
    report.warningToastShown &&
    report.infoToastShown &&
    report.modelUnavailableToast &&
    report.housekeepingNotShown &&
    report.emergencyFlagFromSnapshot === true &&
    report.consoleErrors.length === 0 &&
    report.pageErrors.length === 0;
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

process.on('uncaughtException', (e) => finish({ error: `uncaught: ${String(e).slice(0, 300)}` }));
process.on('unhandledRejection', (e) => finish({ error: `rejected: ${String(e).slice(0, 300)}` }));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
page.on('console', (m) => {
  if (m.type() === 'error') report.consoleErrors.push(m.text().slice(0, 200));
});
page.on('pageerror', (e) => report.pageErrors.push(String(e).slice(0, 200)));

try {
  await page.goto(BASE, { waitUntil: 'load', timeout: 60_000 });
  const minted = spawnSync('node', ['apps/town-server/src/live/mint_gate_user.mjs'], {
    // Resolved from this file's location so a clone anywhere runs it: the gates are
    // run from the repository root, and naming that path outright tied them to one
    // machine.
    cwd: new URL('../../..', import.meta.url).pathname,
    encoding: 'utf8',
  });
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
  await page.reload({ waitUntil: 'load' });
  await page.waitForTimeout(5_000);
  report.consoleErrorsBeforeLogin = report.consoleErrors.splice(0);

  /** Publishes one alert frame the way the socket would. */
  const alert = (type, payload) =>
    page.evaluate(
      ([t, p]) => {
        window.__townGate.applyWsFrame({
          channel: 'town.alert.stream',
          type: t,
          ts: new Date().toISOString(),
          seq: 1,
          payload: p,
        });
      },
      [type, payload],
    );

  // 1. a plain warning
  await alert('TOAST_WARNING', { reason: 'gate: 图关联失败（这是测试注入的警告）' });
  await page.waitForTimeout(700);
  report.warningToastShown = await page.evaluate(() => {
    const text = document.body.innerText;
    return text.includes('图关联失败');
  });
  report.warningText = await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('*')).find((n) =>
      (n.textContent ?? '').includes('图关联失败'),
    );
    return el ? el.textContent.slice(0, 80) : null;
  });

  // 2. an info notice
  await alert('TOAST_INFO', { reason: 'gate: info 提示（测试注入）' });
  await page.waitForTimeout(600);
  report.infoToastShown = await page.evaluate(() => document.body.innerText.includes('info 提示'));

  // 3. the model-outage alert, which the owner must act on
  await alert('MODEL_UNAVAILABLE', { reason: 'gate: 没有可用模型（测试注入）' });
  await page.waitForTimeout(600);
  report.modelUnavailableToast = await page.evaluate(() =>
    document.body.innerText.includes('没有可用模型'),
  );

  // 4. housekeeping must stay quiet: a toast for it would be noise
  await alert('TIDAL_CLONES_RETIRED', { count: 3, reason: 'gate: 不该出现的内部噪声' });
  await page.waitForTimeout(600);
  report.housekeepingNotShown = await page.evaluate(
    () => !document.body.innerText.includes('不该出现的内部噪声'),
  );

  /*
   * 5. the emergency flag comes from the snapshot.
   *
   * The local toggle set it optimistically, so a stop pressed on another device left
   * this console showing the wrong state. A snapshot now corrects it.
   */
  await page.evaluate(() => {
    window.__townGate.applyWsFrame({
      channel: 'town.visual.stream',
      type: 'WORLD_SNAPSHOT',
      ts: new Date().toISOString(),
      seq: 2,
      payload: { emergencyStopped: true },
    });
  });
  await page.waitForTimeout(500);
  report.emergencyFlagFromSnapshot = await page.evaluate(
    () => document.body.innerText.includes('解除急停'),
  );

  await browser.close();
  finish();
} catch (err) {
  await browser.close().catch(() => undefined);
  finish({ error: String(err).slice(0, 500) });
}
