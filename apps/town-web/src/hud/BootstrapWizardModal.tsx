import { useEffect, useState } from 'react';
import { CheckCircle2, Cpu, Download, KeyRound, Loader2, ShieldAlert, Sparkles, X } from 'lucide-react';
import { townApi } from '../api/client';
import { useTownStore } from '../store/townStore';
import type { ProtocolType } from '@ai-town/shared-types';

export function BootstrapWizardModal() {
  const bootstrapStatus = useTownStore((s) => s.bootstrapStatus);
  const hostDoctor = useTownStore((s) => s.hostDoctor);
  const authRequired = useTownStore((s) => s.authRequired);
  const authChecked = useTownStore((s) => s.authChecked);
  const setAuthUser = useTownStore((s) => s.setAuthUser);
  const setHostDoctor = useTownStore((s) => s.setHostDoctor);
  const hydrateInitialState = useTownStore((s) => s.hydrateInitialState);
  const addToast = useTownStore((s) => s.addToast);

  const [dismissed, setDismissed] = useState(false);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  /* Where the console lives: the 星湾 UI. "/" stays the login and rollback entry. */
  const TOWN_UI_PATH = '/town/';
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Login / Setup fields
  const [username, setUsername] = useState('owner');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('镇长主人');

  // Step 3 API Endpoint + Model fields
  const [epName, setEpName] = useState('主力大模型中转站');
  const [protocolType, setProtocolType] = useState<ProtocolType>('OPENAI_COMPAT');
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [createdEndpointId, setCreatedEndpointId] = useState<string | null>(null);
  /**
   * Models the endpoint reported, as objects.
   *
   * `fetch-models` grew from `string[]` to `{id, displayName?, contextLimit?}[]`
   * when the vault panel needed the context window; this consumer kept the old
   * shape, so the wizard no longer compiled. The select picks `m.id` and shows
   * `m.displayName` when the provider supplies one.
   */
  const [fetchedModels, setFetchedModels] = useState<
    Array<{ id: string; displayName?: string; contextLimit?: number }>
  >([]);
  const [selectedModel, setSelectedModel] = useState('');

  /*
   * Failed attempts are surfaced as a count plus, when the server said so, a
   * live countdown. The server's 429 carries Retry-After from both the nginx
   * layer and the application layer, so the screen can say how long the lockout
   * lasts instead of inviting the owner to keep retrying into a wall.
   *
   * Every hook in this component has to stay above the `needsWizard` early
   * return: React requires the same hook sequence on every render, and a
   * conditional hook makes the login gate crash with "rendered more hooks than
   * during the previous render" the moment `needsWizard` flips.
   */
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    if (lockedUntil === null) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [lockedUntil]);

  const needsWizard =
    !dismissed &&
    // Nothing is rendered until the session state is known: showing the setup
    // wizard and then replacing it with the login form would flash the wrong
    // screen at every cold load.
    authChecked &&
    (authRequired ||
      bootstrapStatus?.needsUserSetup === true ||
      bootstrapStatus?.needsModelSetup === true);

  const remainingSec =
    lockedUntil === null ? 0 : Math.max(0, Math.ceil((lockedUntil - nowTick) / 1000));
  const locked = remainingSec > 0;

  useEffect(() => {
    // Clear the lock as soon as the countdown reaches zero, so the button
    // re-enables without waiting for another render trigger.
    if (lockedUntil !== null && remainingSec === 0) {
      setLockedUntil(null);
      setErrorMsg(null);
    }
  }, [lockedUntil, remainingSec]);

  if (!needsWizard) return null;

  /*
   * `/api/bootstrap/status` sits behind the auth hook, so an unauthenticated
   * visitor never receives it — `bootstrapStatus` stays null. Testing
   * `needsUserSetup === false` would therefore be false for exactly the person
   * who needs the login form, and the modal would fall through to the
   * three-step setup wizard with its "take a look around first" dismiss button.
   * The only reliable statement available before login is the absence of a
   * positive `needsUserSetup`, which is what this tests.
   */
  const isLoginOnly = authRequired && bootstrapStatus?.needsUserSetup !== true;
  // Dismissing is only meaningful for the setup wizard, never for the login
  // gate: there is nothing behind it to look at yet.
  const canDismiss = !authRequired;

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (locked) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await townApi.login({ username, password });
      setAuthUser(res.user);
      setFailedAttempts(0);
      setLockedUntil(null);
      await hydrateInitialState();
      // The gate is passed; the console itself lives at /town/.
      location.assign(TOWN_UI_PATH);
    } catch (err) {
      const apiErr = err as { status?: number; retryAfterSec?: number; message?: string };
      setFailedAttempts((count) => count + 1);
      if (apiErr.status === 429) {
        const waitSec = apiErr.retryAfterSec ?? 60;
        setLockedUntil(Date.now() + waitSec * 1000);
        setNowTick(Date.now());
        setErrorMsg(`尝试过于频繁，请等待 ${waitSec} 秒后重试`);
      } else if (apiErr.status === 401) {
        setErrorMsg('用户名或密码不正确');
      } else {
        setErrorMsg(apiErr.message ?? '登录失败');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleInstallUv = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await townApi.installUv();
      const doc = await townApi.getHostDoctor();
      setHostDoctor(doc);
      addToast({ title: 'uv 安装完成', message: '已就绪于 data/bin/', level: 'info' });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '安装 uv 失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateOwner = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await townApi.setupAuth({ username, password, displayName });
      setAuthUser(res.user);
      await hydrateInitialState();
      setStep(3);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '初始化账户失败');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateEndpointAndFetch = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const { endpoint } = await townApi.createEndpoint({
        display_name: epName,
        protocol_type: protocolType,
        base_url: baseUrl.trim(),
        api_key: apiKey.trim(),
      });
      setCreatedEndpointId(endpoint.endpoint_id);
      const { models } = await townApi.fetchEndpointModels(endpoint.endpoint_id);
      setFetchedModels(models);
      // `models` are objects now, so the pre-selected value is the id.
      if (models[0]) setSelectedModel(models[0].id);
      addToast({ title: '已连接并拉取模型', message: `发现 ${models.length} 个可用模型`, level: 'info' });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '拉取模型失败，请检查地址与密钥');
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterAndFinish = async () => {
    if (!createdEndpointId || !selectedModel.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const { model } = await townApi.createModel({
        endpoint_id: createdEndpointId,
        model_name: selectedModel.trim(),
        model_kind: 'CHAT',
        routing_tags: ['tier:mayor', 'tier:workhorse', 'tier:coder'],
      });
      await townApi.probeModel(model.model_id).catch(() => undefined);
      await hydrateInitialState();
      setDismissed(true);
      addToast({ title: '城镇点火成功', message: `模型 ${selectedModel} 已上线`, level: 'info' });
      // First run is complete only here: login alone would skip the model step.
      location.assign(TOWN_UI_PATH);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '挂载模型失败');
    } finally {
      setBusy(false);
    }
  };

  if (isLoginOnly) {
    return (
      <div className="fixed inset-0 z-50 login-backdrop flex items-center justify-center p-4">
        <div className="absolute inset-0 login-grid pointer-events-none" />
        <form onSubmit={(e) => void handleLogin(e)} className="relative holo-glass rounded-3xl w-full max-w-md p-6 space-y-4">
          <div className="flex items-center gap-2.5 text-sky-300 font-semibold text-base">
            <span className="grid place-items-center w-8 h-8 rounded-xl bg-sky-500/15 border border-sky-400/30">
              <KeyRound className="w-4 h-4" />
            </span>
            <div>
              <div>MyriadOS</div>
              <div className="text-[11px] font-normal text-slate-400">镇长登录验证</div>
            </div>
          </div>
          {errorMsg && (
            <div className="text-xs text-rose-300 bg-rose-950/60 border border-rose-500/40 rounded-xl p-2.5">
              <div>{errorMsg}</div>
              {locked && (
                <div className="mt-1 font-mono text-rose-200/80">
                  剩余 {remainingSec}s
                </div>
              )}
            </div>
          )}
          {!errorMsg && failedAttempts > 0 && !locked && (
            <div className="text-xs text-amber-300 bg-amber-950/50 border border-amber-500/40 rounded-xl p-2.5">
              已失败 {failedAttempts} 次，继续失败会被临时锁定
            </div>
          )}
          <div className="space-y-3 text-xs">
            <label className="block">
              <span className="text-slate-300">用户名</span>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                className="mt-1 w-full rounded-xl bg-slate-900/70 border border-slate-700/80 focus:border-sky-400/70 focus:outline-none px-3 py-2 text-slate-100 transition"
              />
            </label>
            <label className="block">
              <span className="text-slate-300">密码</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="mt-1 w-full rounded-xl bg-slate-900/70 border border-slate-700/80 focus:border-sky-400/70 focus:outline-none px-3 py-2 text-slate-100 transition"
              />
            </label>
          </div>
          <button
            type="submit"
            disabled={busy || locked}
            className="w-full py-2.5 rounded-xl bg-gradient-to-b from-sky-400 to-sky-500 hover:from-sky-300 hover:to-sky-400 on-accent font-semibold text-xs shadow-lg shadow-sky-500/25 transition cursor-pointer disabled:opacity-60"
          >
            {locked ? `锁定中 ${remainingSec}s` : busy ? '验证中…' : '进入 3D 全息城镇'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-md flex items-center justify-center p-4">
      <div className="holo-glass rounded-3xl w-full max-w-2xl p-6 space-y-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-cyan-300 font-semibold">
            <Sparkles className="w-5 h-5" />
            <span>3 步开荒点火向导 · MyriadOS</span>
          </div>
          {canDismiss ? (
            <button
              type="button"
              onClick={() => setDismissed(true)}
              className="text-xs text-slate-400 hover:text-slate-100 flex items-center gap-1 cursor-pointer"
            >
              <span>先逛城镇</span>
              <X className="w-4 h-4" />
            </button>
          ) : null}
        </div>

        {/* Step Indicator */}
        <div className="grid grid-cols-3 gap-2 text-xs">
          {[
            { num: 1, label: '1. 宿主机体检' },
            { num: 2, label: '2. 镇长建号' },
            { num: 3, label: '3. 接入首个大模型' },
          ].map((s) => (
            <button
              key={s.num}
              type="button"
              onClick={() => setStep(s.num as 1 | 2 | 3)}
              className={`py-2 px-3 rounded-xl border text-left transition cursor-pointer ${
                step === s.num
                  ? 'border-cyan-400 bg-cyan-500/20 text-cyan-100'
                  : 'border-slate-800 bg-slate-900/60 text-slate-400'
              }`}
            >
              {s.label}
            </button>
          ))}
        </div>

        {errorMsg && (
          <div className="text-xs text-rose-300 bg-rose-950/60 border border-rose-500/40 rounded-xl p-2.5">
            {errorMsg}
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4 text-xs">
            <p className="text-slate-300">
              检查无 Docker 原生进程沙盒所需的宿主机工具链（`git / uv / python3 / bwrap / pg_dump`）：
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {(hostDoctor?.tools ?? [
                { name: 'git', available: true, required: true },
                { name: 'uv', available: false, required: true },
                { name: 'python3', available: true, required: true },
                { name: 'bwrap', available: false, required: false },
                { name: 'pg_dump', available: true, required: false },
              ]).map((t) => (
                <div
                  key={t.name}
                  className={`p-2.5 rounded-xl border flex flex-col gap-1 ${
                    t.available
                      ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-200'
                      : 'border-amber-500/40 bg-amber-950/30 text-amber-200'
                  }`}
                >
                  <div className="flex items-center justify-between font-mono font-semibold">
                    <span>{t.name}</span>
                    {t.available ? <CheckCircle2 className="w-3.5 h-3.5" /> : <ShieldAlert className="w-3.5 h-3.5" />}
                  </div>
                  <span className="text-[10px] opacity-80">{t.available ? t.version ?? '就绪' : '未检测到'}</span>
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleInstallUv()}
                className="px-3 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>一键引导下载 uv 至 data/bin/</span>
              </button>
              <button
                type="button"
                onClick={() => setStep(bootstrapStatus?.hasUsers ? 3 : 2)}
                className="px-4 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 on-accent font-semibold cursor-pointer"
              >
                下一步 →
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <form onSubmit={(e) => void handleCreateOwner(e)} className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="text-slate-300">主人账号</span>
                <input
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                  className="mt-1 w-full rounded-xl bg-slate-900/90 border border-slate-700 px-3 py-2 text-slate-100"
                />
              </label>
              <label className="block">
                <span className="text-slate-300">称呼</span>
                <input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="mt-1 w-full rounded-xl bg-slate-900/90 border border-slate-700 px-3 py-2 text-slate-100"
                />
              </label>
            </div>
            <label className="block">
              <span className="text-slate-300">登录密码（至少 8 位）</span>
              <input
                type="password"
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                className="mt-1 w-full rounded-xl bg-slate-900/90 border border-slate-700 px-3 py-2 text-slate-100"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setStep(3)}
                className="px-3 py-2 rounded-xl border border-slate-700 text-slate-300 cursor-pointer"
              >
                已有账号，跳至模型设置
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 on-accent font-semibold cursor-pointer"
              >
                {busy ? '创建中…' : '创建并进入第 3 步'}
              </button>
            </div>
          </form>
        )}

        {step === 3 && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block">
                <span className="text-slate-300">中转站 / 供应商名称</span>
                <input
                  value={epName}
                  onChange={(e) => setEpName(e.target.value)}
                  className="mt-1 w-full rounded-xl bg-slate-900/90 border border-slate-700 px-3 py-2 text-slate-100"
                />
              </label>
              <label className="block">
                <span className="text-slate-300">协议类型</span>
                <select
                  value={protocolType}
                  onChange={(e) => setProtocolType(e.target.value as ProtocolType)}
                  className="mt-1 w-full rounded-xl bg-slate-900/90 border border-slate-700 px-3 py-2 text-slate-100"
                >
                  <option value="OPENAI_COMPAT">OpenAI Chat Completions</option>
                  <option value="OPENAI_RESPONSES">OpenAI Responses</option>
                  <option value="ANTHROPIC">Anthropic Claude</option>
                  <option value="GEMINI">Google Gemini</option>
                </select>
              </label>
            </div>
            <label className="block">
              <span className="text-slate-300">Base URL</span>
              <input
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.deepseek.com/v1"
                className="mt-1 w-full rounded-xl bg-slate-900/90 border border-slate-700 px-3 py-2 text-slate-100 font-mono"
              />
            </label>
            <label className="block">
              <span className="text-slate-300">API Key（自动加密存 Vault，前端永不明文回显）</span>
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="sk-..."
                className="mt-1 w-full rounded-xl bg-slate-900/90 border border-slate-700 px-3 py-2 text-slate-100 font-mono"
              />
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy || !apiKey.trim()}
                onClick={() => void handleCreateEndpointAndFetch()}
                className="px-3.5 py-2 rounded-xl bg-sky-500/25 hover:bg-sky-500/35 border border-sky-400/45 text-sky-100 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Cpu className="w-3.5 h-3.5" />}
                <span>保存并自动拉取可用模型</span>
              </button>
            </div>

            {(fetchedModels.length > 0 || createdEndpointId) && (
              <div className="p-3 rounded-2xl bg-slate-900/80 border border-cyan-500/30 space-y-2">
                <span className="text-slate-300 block">选择或填写主对话模型名称：</span>
                <div className="flex gap-2">
                  <select
                    value={selectedModel}
                    onChange={(e) => setSelectedModel(e.target.value)}
                    className="flex-1 rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-slate-100 font-mono"
                  >
                    {fetchedModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id}
                      </option>
                    ))}
                  </select>
                  <input
                    value={selectedModel}
                    onChange={(e) => setSelectedModel(e.target.value)}
                    placeholder="或手填模型 ID"
                    className="flex-1 rounded-xl bg-slate-950 border border-slate-700 px-3 py-2 text-slate-100 font-mono"
                  />
                </div>
                <button
                  type="button"
                  disabled={busy || !selectedModel.trim()}
                  onClick={() => void handleRegisterAndFinish()}
                  className="w-full py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 on-accent font-semibold cursor-pointer"
                >
                  挂载模型并点亮城镇
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
