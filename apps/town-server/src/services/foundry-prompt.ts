/**
 * Prompts sent to the coding agent for one authoring round.
 *
 * The prompt must demand real files, because a model told to "keep everything
 * else unchanged" will do exactly that: rename two strings, call it done, and the
 * zone ships as an empty shell. Every line here exists to force a runnable
 * adapter, a non-empty tool map, and an inspectable README.
 *
 * The round-2+ prompt is fed the previous failure verbatim: the agent has to read
 * its own error, not guess.
 */
import { UiWidgetKindSchema } from '@ai-town/shared-types';

/**
 * Widget kinds the validator accepts, read from the schema so the prompt and the
 * validator can never drift apart.
 */
const UI_WIDGET_KINDS: readonly string[] = UiWidgetKindSchema.options;

export interface PromptTask {
  /**
   * Prior art the scout found, as lines the author may reuse.
   *
   * Not a clone: the author decides how much of it to wrap. A wish with three maintained
   * implementations should not be built from a blank page, and that is what every wish was
   * built from before the scout existed.
   */
  readonly priorArt?: string;
  readonly title: string;
  readonly wishText: string;
  readonly zoneSlug: string;
  readonly zoneDir: string;
  readonly kind: string;
  /** Commit and file list of a cloned upstream repo, when importing one. */
  readonly upstream?: { commitSha: string; files: readonly string[]; license?: string };
  /** Host toolchain the adapter may rely on. */
  readonly hostTools?: readonly string[];
}

/** First-round prompt: build the package from scratch. */
export function authoringPrompt(task: PromptTask): string {
  const zoneId = `zone-ext-${task.zoneSlug}`;
  const lines: string[] = [];

  lines.push(
    `你要在目录 ${task.zoneDir} 内交付一个可运行的 .zone 包（zone_id 必须是 "${zoneId}"）。`,
    '',
    task.priorArt
      ? `先看一眼现成实现（只读侦察结果，可以借鉴思路，也可以直接封装其中的命令行）：\n${task.priorArt}\n`
      : '',
    '硬性要求，缺一不可：',
    '',
    `1. zone.manifest.json：zone_id = "${zoneId}"，display_name = "${task.title}"，`,
    '   adapter_type 与 entrypoint 必须指向你下面真正写出来的脚本。',
    '',
    `2. adapters/ 下写一个真实可执行的适配器（Python 或 Node 均可）。`,
    '   约定：从命令行第 1 个参数读入 JSON 字符串，向 stdout 打印一行 JSON 结果，',
    '   退出码 0 表示成功。不要读 stdin，不要等待交互输入。',
    task.hostTools && task.hostTools.length > 0
      ? `   宿主机可用工具：${task.hostTools.join(', ')}。优先只用这些，避免装依赖。`
      : '   不要依赖需要联网安装的第三方包，只用标准库。',
    '',
    /*
     * Spec §6.1 puts the tool map under `adapters/`. The generator used to be told to
     * write it at the zone root, and every package it produced was therefore non-compliant
     * even though the loader accepted the root location.
     */
    `3. 写 adapters/tools.map.json（注意是 adapters/ 目录下，不是根目录），必须是这个形状：`,
    '   {"tools":[{"name":"<snake_case>","description":"<一句用途>",',
    '   "inputSchema":{"type":"object","properties":{...},"required":[...]},',
    '   "adapter":"LOCAL_CLI","bin":"adapters/<你的适配器文件>"}]}',
    '   tools 数组至少 1 个元素，且每个 bin 指向的文件必须真实存在。',
    '',
    '4. 写 adapters/inspect.probes.json（同 tools.map.json，放在 adapters/ 下）：至少 1 个只读探针，',
    '   形如 {"probes":[{"name":"<snake_case>","kind":"STATE","bin":"adapters/<脚本>","args":[]}]}。',
    '   验收时主管会读这个文件，写清楚就按你声明的方式验货。',
    '',
    '5. README.zone.md：写清楚这个工具做什么、怎么调用、给一个输入输出示例。',
    '',
    `6. zone.ui.schema.json：必填，校验器缺它直接判失败。形状：`,
    '   {"schema_version":"1.0",',
    '    "building_style":{"silhouette":"module","accent_hex":"#38bdf8","height_units":3},',
    '    "widgets":[{"id":"<snake_case>","kind":"<下面任一>","title":"<一句标题>"}]}',
    `   kind 只能取：${UI_WIDGET_KINDS.join(' / ')}。widgets 至少 1 个。`,
    '',
    '最后必须让适配器真的能跑：自己用 python3 或 node 直接执行一次验证，',
    '确认 stdout 有 JSON 输出且退出码为 0。',
  );

  if (task.upstream) {
    lines.push(
      '',
      `上游仓库已在 upstream-repo/ 下（commit ${task.upstream.commitSha}）。`,
      task.upstream.files.length > 0
        ? `主要文件：${task.upstream.files.slice(0, 20).join(', ')}`
        : '',
      '做法二选一：① 剥壳封装，只保留核心逻辑并用上面约定的命令行契约包一层；',
      '② 若原仓库过于臃肿，就按需求轻量复刻，不必逐行移植。',
      task.upstream.license && /AGPL/i.test(task.upstream.license)
        ? '注意：上游是 AGPL，必须在 README.zone.md 与 manifest 里注明许可与来源。'
        : '',
    );
  } else if (task.kind === 'FOUNDRY_WISH') {
    // Spec 7.2.1: SCOUT searches before ARCHITECT writes. The rules are here
    // because this agent is the scout: it has the network, the shell and the
    // repository checkout, so the comparison has to happen in its own run.
    //
    // A host binary named by the wish settles the search: it is the ready
    // implementation. Without this branch the agent spent its whole round
    // trying to reach GitHub from a host with no egress, and the build never
    // got to writing the adapter.
    if (task.hostTools && task.hostTools.length > 0) {
      lines.push(
        '',
        '寻源（SCOUT）先看宿主机：',
        `宿主机已有可执行工具：${task.hostTools.join(', ')}。`,
        '需求点名了其中某个工具时，直接按上面的命令行契约封装它；不要联网搜索，也不要另写一个复刻。',
        '封装即调用该二进制（例如子进程执行），在 README.zone.md 的「来源」一节写明工具名与版本。',
        '只有需求所需的能力完全不在这份清单里，才按下面的顺序联网寻源：',
        '1. 用可用的网络代理/镜像（环境变量 HTTPS_PROXY/HTTP_PROXY，若已配置）搜索 GitHub 或 npm。',
        '2. 最多比较 3 个候选，按维护活跃度、开源协议、无头可调用度、本地体量排序；AGPL 必须在 README 里标警告。',
        '3. 网络与时延不允许搜索时，直接写「寻源不可用（无网络）」并基于标准库实现；严禁编造仓库或 commit。',
      );
    } else {
      lines.push(
        '',
        '造区前先寻源（SCOUT），不要默认从零手写：',
        '1. 用可用的网络代理/镜像（环境变量 HTTPS_PROXY/HTTP_PROXY，若已配置）搜索 GitHub 或 npm，',
        '   找能直接当命令行/后台进程调用的现成实现。',
        '2. 最多比较 3 个候选，按维护活跃度（最近提交）、开源协议、无头可调用度、本地体量排序；',
        '   遇到 AGPL 必须在 README.zone.md 里明确标警告。',
        '3. 选定后把仓库地址与 commit_sha 写进 README.zone.md 的「来源」一节，再按剥壳封装 /',
        '   轻量复刻 / 契约桥接三档之一收编。',
        '4. 找不到合适现成实现时才完全自写，并在 README 注明「已寻源，无合适现成实现」。',
        '5. 网络不可用时直接写「寻源不可用（无网络）」，严禁编造不存在的仓库或 commit。',
      );
    }
  }

  lines.push(
    '',
    '需求：',
    task.wishText,
    '',
    '完成后回复一句 done。',
  );

  return lines.filter((line) => line !== '').join('\n');
}

/** Retry prompt: same task plus the exact failure the previous round produced. */
export function retryPrompt(task: PromptTask, round: number, failure: string): string {
  return [
    authoringPrompt(task),
    '',
    '---',
    `上一轮（第 ${round - 1} 轮）未通过，下面是真实报错，请据此修正后再交：`,
    failure.slice(0, 2400),
    '',
    '只修被点到的问题，然后把改动落盘，最后回复 done。',
  ].join('\n');
}
