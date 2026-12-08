/**
 * A `LOCAL_HTTP_SERVICE` zone has to be woken before its tools can be invoked.
 *
 * Both halves existed in the supervisor and neither had a caller, so this is the
 * test that proves the wiring: a real python HTTP server is started through
 * `ensureZoneHttpAwake` and a tool call reaches it through `invokeLocalHttpTool`.
 * Skipped when python3 is unavailable, because the point is the wiring, not the
 * interpreter.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProcessSupervisor } from '@ai-town/zone-runtime';
import { afterAll, describe, expect, it } from 'vitest';

import { ensureZoneHttpAwake, readZoneRuntimeManifest, resolveZoneDir } from './zone-runtime-bridge.js';

function pythonAvailable(): boolean {
  try {
    execFileSync('python3', ['-c', 'print(1)'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const SERVER_SOURCE = `import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

class H(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        if self.path == '/health':
            self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
        else:
            self.send_response(404); self.end_headers()
    def do_POST(self):
        length = int(self.headers.get('content-length') or 0)
        body = self.rfile.read(length).decode('utf-8')
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps({'path': self.path, 'body': body}).encode('utf-8'))

port = int(os.environ['PORT'])
HTTPServer(('127.0.0.1', port), H).serve_forever()
`;

describe('zone runtime bridge', () => {
  it('rejects a zone id that would escape the zone root', () => {
    expect(resolveZoneDir('/data', '../etc')).toBeNull();
    expect(resolveZoneDir('/data', 'a/b')).toBeNull();
    expect(resolveZoneDir('/data', 'zone.ok')).toBe('/data/zones/zone.ok');
  });

  it('reads the runtime half of a manifest and refuses one with no entrypoint', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zone-manifest-'));
    const zoneDir = path.join(root, 'zone.one');
    await fs.mkdir(zoneDir, { recursive: true });
    await fs.writeFile(
      path.join(zoneDir, 'zone.manifest.json'),
      JSON.stringify({
        adapter_type: 'LOCAL_HTTP_SERVICE',
        lifecycle_mode: 'WARM_STANDBY',
        health_path: '/health',
        entrypoint: { bin: 'python3', args: ['server.py'] },
      }),
    );
    const manifest = await readZoneRuntimeManifest(zoneDir);
    expect(manifest).toMatchObject({
      adapterType: 'LOCAL_HTTP_SERVICE',
      lifecycleMode: 'WARM_STANDBY',
      bin: 'python3',
      args: ['server.py'],
      healthPath: '/health',
    });

    const emptyDir = path.join(root, 'zone.empty');
    await fs.mkdir(emptyDir, { recursive: true });
    await fs.writeFile(path.join(emptyDir, 'zone.manifest.json'), '{}');
    expect(await readZoneRuntimeManifest(emptyDir)).toBeNull();
    await fs.rm(root, { recursive: true, force: true });
  });

  const available = pythonAvailable();
  const supervisor = new ProcessSupervisor({});
  let cleanupRoot: string | null = null;

  afterAll(async () => {
    await supervisor.shutdownAll();
    if (cleanupRoot) await fs.rm(cleanupRoot, { recursive: true, force: true });
  });

  it.skipIf(!available)('wakes the zone, invokes a tool over loopback and stops it', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zone-http-'));
    cleanupRoot = dataDir;
    const zoneDir = path.join(dataDir, 'zones', 'zone.probe');
    await fs.mkdir(zoneDir, { recursive: true });
    await fs.writeFile(
      path.join(zoneDir, 'zone.manifest.json'),
      JSON.stringify({
        adapter_type: 'LOCAL_HTTP_SERVICE',
        lifecycle_mode: 'WARM_STANDBY',
        health_path: '/health',
        idle_sleep_sec: 30,
        startup_timeout_ms: 8000,
        entrypoint: { bin: 'python3', args: ['server.py'] },
      }),
    );
    await fs.writeFile(path.join(zoneDir, 'server.py'), SERVER_SOURCE);

    const awake = await ensureZoneHttpAwake({
      supervisor,
      dataDir,
      workspaceRoot: path.join(dataDir, 'zones-workspaces'),
      zoneId: 'zone.probe',
      taskId: 'task-1',
    });
    expect(awake.ok).toBe(true);
    if (awake.ok) expect(awake.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const res = await supervisor.invokeLocalHttpTool('zone.probe', 'POST', '/echo', {
      text: 'ping',
    });
    expect(res.status).toBe(200);
    expect(res.bodyText).toContain('/echo');
    expect(res.bodyText).toContain('ping');

    await supervisor.stopZone('zone.probe');
  }, 20_000);

  it.skipIf(!available)('runs a CLI tool inside bwrap where only the workspace is writable', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zone-bwrap-'));
    try {
      const workspace = path.join(dataDir, 'zones-workspaces', 'zone.probe', 'tasks', 't1');
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(
        path.join(workspace, 'probe.py'),
        "import pathlib\npathlib.Path('out.txt').write_text('wrote-in-workspace')\nprint('bwrap-ran')\n",
      );

      const run = await supervisor.runCliTask({
        zoneId: 'zone.probe',
        bin: 'python3',
        args: ['probe.py'],
        cwd: workspace,
        envOptions: { taskHomeDir: workspace },
        bwrap: { enabled: true, taskWorkspaceDir: workspace },
        timeoutMs: 15_000,
      });

      expect(run.ok).toBe(true);
      expect(run.stdout).toContain('bwrap-ran');
      const written = await fs.readFile(path.join(workspace, 'out.txt'), 'utf8');
      expect(written).toBe('wrote-in-workspace');
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('refuses a zone whose manifest says it is not an HTTP service', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zone-cli-'));
    const zoneDir = path.join(dataDir, 'zones', 'zone.cli');
    await fs.mkdir(zoneDir, { recursive: true });
    await fs.writeFile(
      path.join(zoneDir, 'zone.manifest.json'),
      JSON.stringify({
        adapter_type: 'LOCAL_CLI_PTY',
        lifecycle_mode: 'WARM_STANDBY',
        entrypoint: { bin: 'python3', args: ['x.py'] },
      }),
    );
    const awake = await ensureZoneHttpAwake({
      supervisor,
      dataDir,
      workspaceRoot: path.join(dataDir, 'zones-workspaces'),
      zoneId: 'zone.cli',
      taskId: 'task-1',
    });
    expect(awake.ok).toBe(false);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
});