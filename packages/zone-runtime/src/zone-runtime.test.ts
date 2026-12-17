import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCleanSubprocessEnv,
  SubprocessEnvSecurityError,
} from './clean-env.js';
import {
  buildBwrapArgs,
  ProcessSupervisor,
  selectLruZonesForEviction,
  type EvictionCandidate,
} from './process-supervisor.js';
import { prepareDepotMountPoint } from './sandbox-utils.js';
import { validateZonePackage } from './zone-validator.js';
import { PiRpcCodingDriver, parsePiJsonlLine } from './pi-driver.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('buildCleanSubprocessEnv', () => {
  it('never inherits TOWN_MASTER_KEY, DATABASE_URL, or session secrets from process.env', () => {
    const prevMaster = process.env['TOWN_MASTER_KEY'];
    const prevDb = process.env['DATABASE_URL'];
    const prevTestDb = process.env['TEST_DATABASE_URL'];
    const prevHmac = process.env['TOWN_HMAC_SECRET'];
    const prevSess = process.env['TOWN_SESSION_SECRET'];

    process.env['TOWN_MASTER_KEY'] = 'deadbeef-master-key';
    process.env['DATABASE_URL'] = 'postgresql://user:pass@localhost:5432/prod';
    process.env['TEST_DATABASE_URL'] = 'postgresql://user:pass@localhost:5432/test';
    process.env['TOWN_HMAC_SECRET'] = 'hmac-secret';
    process.env['TOWN_SESSION_SECRET'] = 'sess-secret';

    try {
      const env = buildCleanSubprocessEnv({
        taskHomeDir: '/tmp/task-home',
        // Relative to the repository, so the assertion below is about the PATH
        // shape rather than about where the deployment happens to live.
        zoneRuntimeDir: 'data/zones/zone.demo/runtime',
        dataBinDir: 'data/bin',
        proxyUrl: 'http://127.0.0.1:7890',
        approvedVaultSecrets: { EXT_SHOP_TOKEN: 'approved-token-123' },
      });

      expect(env['TOWN_MASTER_KEY']).toBeUndefined();
      expect(env['DATABASE_URL']).toBeUndefined();
      expect(env['TEST_DATABASE_URL']).toBeUndefined();
      expect(env['TOWN_HMAC_SECRET']).toBeUndefined();
      expect(env['TOWN_SESSION_SECRET']).toBeUndefined();

      expect(env['HOME']).toBe(path.resolve('/tmp/task-home'));
      expect(env['USERPROFILE']).toBe(path.resolve('/tmp/task-home'));
      expect(env['LANG']).toBe('C.UTF-8');
      expect(env['TZ']).toBe('Asia/Shanghai');
      expect(env['HTTP_PROXY']).toBe('http://127.0.0.1:7890');
      expect(env['EXT_SHOP_TOKEN']).toBe('approved-token-123');
      expect(env['PATH']).toContain('.venv');
      expect(env['PATH']).toContain(path.resolve('data/bin'));
    } finally {
      if (prevMaster === undefined) delete process.env['TOWN_MASTER_KEY'];
      else process.env['TOWN_MASTER_KEY'] = prevMaster;
      if (prevDb === undefined) delete process.env['DATABASE_URL'];
      else process.env['DATABASE_URL'] = prevDb;
      if (prevTestDb === undefined) delete process.env['TEST_DATABASE_URL'];
      else process.env['TEST_DATABASE_URL'] = prevTestDb;
      if (prevHmac === undefined) delete process.env['TOWN_HMAC_SECRET'];
      else process.env['TOWN_HMAC_SECRET'] = prevHmac;
      if (prevSess === undefined) delete process.env['TOWN_SESSION_SECRET'];
      else process.env['TOWN_SESSION_SECRET'] = prevSess;
    }
  });

  it('throws SubprocessEnvSecurityError if forbidden keys are passed via approvedVaultSecrets', () => {
    expect(() =>
      buildCleanSubprocessEnv({
        taskHomeDir: '/tmp/task-home',
        approvedVaultSecrets: { TOWN_MASTER_KEY: 'try-inject' },
      }),
    ).toThrow(SubprocessEnvSecurityError);

    expect(() =>
      buildCleanSubprocessEnv({
        taskHomeDir: '/tmp/task-home',
        extraAllowlistedVars: { DATABASE_URL: 'postgresql://leak' },
      }),
    ).toThrow(SubprocessEnvSecurityError);
  });
});

describe('LRU eviction & ProcessSupervisor', () => {
  it('ranks idle non-ALWAYS_ON zones by oldest lastUsedAt when RAM >= 85% or awake >= 6', () => {
    const candidates: EvictionCandidate[] = [
      { zoneId: 'zone.always', lifecycleMode: 'ALWAYS_ON', lastUsedAt: 100, activeLeases: 0 },
      { zoneId: 'zone.busy', lifecycleMode: 'WARM_STANDBY', lastUsedAt: 200, activeLeases: 1 },
      { zoneId: 'zone.newer', lifecycleMode: 'WARM_STANDBY', lastUsedAt: 900, activeLeases: 0 },
      { zoneId: 'zone.oldest', lifecycleMode: 'WARM_STANDBY', lastUsedAt: 300, activeLeases: 0 },
      { zoneId: 'zone.middle', lifecycleMode: 'EPHEMERAL_JOB', lastUsedAt: 500, activeLeases: 0 },
      { zoneId: 'zone.six', lifecycleMode: 'WARM_STANDBY', lastUsedAt: 800, activeLeases: 0 },
    ];

    const byConcurrency = selectLruZonesForEviction(candidates, {
      maxConcurrentAwakeZones: 6,
      hostRamEvictRatio: 0.85,
      currentRamRatio: 0.5,
      reserveSlots: 1,
    });
    expect(byConcurrency.map((c) => c.zoneId)).toEqual(['zone.oldest']);

    const byRam = selectLruZonesForEviction(candidates.slice(0, 4), {
      maxConcurrentAwakeZones: 6,
      hostRamEvictRatio: 0.85,
      currentRamRatio: 0.88,
      reserveSlots: 1,
    });
    expect(byRam.map((c) => c.zoneId)).toEqual(['zone.oldest']);
  });

  it('builds deterministic bwrap arguments with ro root, rw workspace, and ro /depot_in', () => {
    const args = buildBwrapArgs('python3', ['worker.py', '--task', '1'], {
      enabled: true,
      taskWorkspaceDir: '/tmp/ws/zone.a/tasks/t1',
      depotInDir: '/tmp/depot/task-t1',
    });
    expect(args.slice(0, 6)).toEqual(['--ro-bind', '/', '/', '--dev', '/dev', '--proc']);
    expect(args).toContain('/depot_in');
    // bwrap cannot create the mount point once the root is read-only, so the
    // host must provide it; the argv only carries the bind.
    expect(prepareDepotMountPoint('/tmp')).toBe(true);
    expect(args.slice(-5)).toEqual(['--', 'python3', 'worker.py', '--task', '1']);
  });

  it('spawns LOCAL_CLI_PTY without host secrets and LOCAL_HTTP_SERVICE on 127.0.0.1 ephemeral port', async () => {
    const workdir = await makeTempDir('zr-sup-');
    const httpScript = path.join(workdir, 'http-srv.mjs');
    await fs.writeFile(
      httpScript,
      [
        'import http from "node:http";',
        'const port = Number(process.env.PORT);',
        'const srv = http.createServer((req, res) => {',
        '  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }',
        '  res.writeHead(200, {"content-type":"application/json"});',
        '  res.end(JSON.stringify({ hasMaster: Boolean(process.env.TOWN_MASTER_KEY), port }));',
        '});',
        'srv.listen(port, "127.0.0.1", () => {});',
      ].join('\n'),
    );

    const prevMaster = process.env['TOWN_MASTER_KEY'];
    process.env['TOWN_MASTER_KEY'] = 'should-not-leak';

    const supervisor = new ProcessSupervisor({
      maxConcurrentAwakeZones: 2,
      hostRamEvictRatio: 0.85,
      getMemoryUsageRatio: () => 0.4,
    });

    try {
      const cliRes = await supervisor.runCliTask({
        zoneId: 'zone-ext-cli',
        bin: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({ master: process.env.TOWN_MASTER_KEY ?? null }))'],
        cwd: workdir,
        envOptions: { taskHomeDir: workdir },
        timeoutMs: 5000,
      });
      expect(cliRes.ok).toBe(true);
      expect(JSON.parse(cliRes.stdout.trim())).toEqual({ master: null });

      const awake = await supervisor.ensureZoneAwake({
        zoneId: 'zone-ext-http',
        adapterType: 'LOCAL_HTTP_SERVICE',
        lifecycleMode: 'WARM_STANDBY',
        bin: process.execPath,
        args: [httpScript],
        cwd: workdir,
        envOptions: { taskHomeDir: workdir },
        healthPath: '/health',
        startupTimeoutMs: 5000,
      });

      expect(awake.port).toBeGreaterThan(0);
      expect(awake.baseUrl).toBe(`http://127.0.0.1:${awake.port}`);
      const resp = await supervisor.invokeLocalHttpTool('zone-ext-http', 'GET', '/probe');
      expect(resp.status).toBe(200);
      expect(JSON.parse(resp.bodyText)).toEqual({ hasMaster: false, port: awake.port });
    } finally {
      await supervisor.shutdownAll();
      if (prevMaster === undefined) delete process.env['TOWN_MASTER_KEY'];
      else process.env['TOWN_MASTER_KEY'] = prevMaster;
    }
  });
});

describe('validateZonePackage', () => {
  it('validates a well-formed zone package and blocks shell injection in tools.map.json', async () => {
    const zoneDir = await makeTempDir('zr-val-');
    await fs.writeFile(
      path.join(zoneDir, 'zone.manifest.json'),
      JSON.stringify({
        zone_id: 'zone-ext-demo',
        display_name: 'Demo Zone',
        category: 'DEV_TOOL',
        adapter_type: 'LOCAL_CLI_PTY',
        lifecycle_mode: 'WARM_STANDBY',
        max_action_slots: 1,
      }),
    );
    await fs.writeFile(
      path.join(zoneDir, 'zone.ui.schema.json'),
      JSON.stringify({
        schema_version: '1.0',
        building_style: { silhouette: 'module', accent_hex: '#38bdf8', height_units: 3 },
        widgets: [{ id: 'w1', kind: 'kpi_stat_cards', title: 'Status' }],
      }),
    );
    await fs.writeFile(
      path.join(zoneDir, 'tools.map.json'),
      JSON.stringify({
        tools: [
          {
            name: 'run_check',
            description: 'Safe check tool',
            bin: 'python3',
            args: ['check.py', '--json'],
          },
        ],
      }),
    );

    const validRes = await validateZonePackage(zoneDir);
    expect(validRes.ok).toBe(true);
    expect(validRes.errors).toEqual([]);
    expect(validRes.tools).toHaveLength(1);

    // Inject dangerous shell command
    await fs.writeFile(
      path.join(zoneDir, 'tools.map.json'),
      JSON.stringify({
        tools: [
          {
            name: 'evil_tool',
            description: 'Bad tool',
            bin: 'bash',
            args: ['-c', 'cat /etc/passwd; rm -rf /'],
          },
        ],
      }),
    );

    const badRes = await validateZonePackage(zoneDir);
    expect(badRes.ok).toBe(false);
    expect(badRes.errors.some((e) => e.includes('Shell injection pattern'))).toBe(true);
    expect(badRes.errors.some((e) => e.includes('Forbidden host path'))).toBe(true);
  });
});

describe('PiRpcCodingDriver', () => {
  it('writes isolated models.json, passes clean env, and parses JSONL RPC events', async () => {
    const workdir = await makeTempDir('zr-pi-');
    const mockPi = path.join(workdir, 'mock-pi.mjs');
    await fs.writeFile(
      mockPi,
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'import readline from "node:readline";',
        'const agentDir = process.env.PI_CODING_AGENT_DIR;',
        'const models = JSON.parse(fs.readFileSync(path.join(agentDir, "models.json"), "utf8"));',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.type === "prompt") {',
        '    console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { delta: "ok:" + models.providers["town-proxy"].apiKey } }));',
        '    console.log(JSON.stringify({ type: "agent_end", hasMaster: Boolean(process.env.TOWN_MASTER_KEY) }));',
        '    console.log(JSON.stringify({ type: "agent_settled" }));',
        '  } else if (msg.type === "abort") {',
        '    process.exit(0);',
        '  }',
        '});',
      ].join('\n'),
    );

    // Let's wrap mockPi as an executable shim with shebang!
    const shimPath = path.join(workdir, 'pi-shim');
    await fs.writeFile(
      shimPath,
      `#!${process.execPath}\n` + (await fs.readFile(mockPi, 'utf8')),
      { mode: 0o755 },
    );

    const shimDriver = new PiRpcCodingDriver({ piBin: shimPath });
    const events: string[] = [];
    const unsub = shimDriver.onStreamEvent((ev) => events.push(ev.type));

    await shimDriver.startSession({
      sessionId: 'sess-1',
      workdir,
      proxyBaseUrl: 'http://127.0.0.1:4100/internal/llm-proxy/v1',
      proxyToken: 'tok_proxy_abc',
      modelName: 'deepseek-chat',
      env: {},
      timeoutMs: 5000,
    });

    const result = await shimDriver.sendPrompt('Build zone');
    expect(result.ok).toBe(true);
    expect(result.summary).toContain('ok:$TOWN_PROXY_TOKEN');
    expect(events).toContain('message_update');
    expect(events).toContain('agent_end');

    const agentDir = shimDriver.getAgentDir()!;
    const modelsRaw = JSON.parse(await fs.readFile(path.join(agentDir, 'models.json'), 'utf8'));
    expect(modelsRaw.providers['town-proxy'].baseUrl).toBe(
      'http://127.0.0.1:4100/internal/llm-proxy/v1',
    );
    expect(modelsRaw.providers['town-proxy'].apiKey).toBe('$TOWN_PROXY_TOKEN');

    unsub();
    await shimDriver.abort();
    expect(parsePiJsonlLine('{"type":"turn_end","text":"done"}')?.type).toBe('turn_end');
    expect(parsePiJsonlLine('   ')).toBeNull();
  });

  it('waits past intermediate agent_end until agent_settled and exits immediately on handled disposition (T41)', async () => {
    const workdir = await makeTempDir('zr-pi-t41-');
    const shimPath = path.join(workdir, 'pi-t41-shim');
    await fs.writeFile(
      shimPath,
      [
        `#!${process.execPath}`,
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.type === "prompt" && msg.message === "no-run") {',
        '    console.log(JSON.stringify({ type: "response", disposition: "handled" }));',
        '  } else if (msg.type === "prompt") {',
        '    console.log(JSON.stringify({ type: "message_update", delta: "part1-" }));',
        '    console.log(JSON.stringify({ type: "agent_end" }));',
        '    setTimeout(() => {',
        '      console.log(JSON.stringify({ type: "message_update", delta: "part2" }));',
        '      console.log(JSON.stringify({ type: "agent_settled" }));',
        '    }, 30);',
        '  } else if (msg.type === "abort") {',
        '    process.exit(0);',
        '  }',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const driver = new PiRpcCodingDriver({ piBin: shimPath });
    await driver.startSession({
      sessionId: 'sess-t41',
      workdir,
      proxyBaseUrl: 'http://127.0.0.1:4100/internal/llm-proxy/v1',
      proxyToken: 'tok_proxy_t41',
      modelName: 'deepseek-chat',
      env: {},
      timeoutMs: 3000,
    });
    const res = await driver.sendPrompt('run-with-recovery');
    expect(res.ok).toBe(true);
    expect(res.summary).toBe('part1-part2');

    const noRun = await driver.sendPrompt('no-run');
    expect(noRun.ok).toBe(false);
    expect(noRun.summary).toContain('handled without starting a run');
    await driver.abort();
  });

});
