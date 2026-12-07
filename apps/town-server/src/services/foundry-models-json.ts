/**
 * Writes the coding agent's `models.json` before a round.
 *
 * pi refuses to start without a provider definition (`Unknown provider`), and the
 * definition must be generated per round rather than committed, because the model
 * choice follows the town's routing table.
 *
 * Two properties the spec requires, both enforced here:
 *   * the key is `$TOWN_PROXY_TOKEN`, an environment reference — the file holds no
 *     credential, only the name of the variable that carries one
 *   * the base URL points at the local blind-fill proxy, so the child process
 *     never learns the real upstream endpoint or key
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/** Provider id used in `--provider` and in the file's provider map. */
export const PROXY_PROVIDER_ID = 'town-proxy';

export interface ModelsJsonInput {
  /** Directory that holds the agent's config (PI_CODING_AGENT_DIR). */
  readonly agentDir: string;
  /** Base URL of the local proxy, e.g. http://127.0.0.1:18701/internal/llm-proxy/v1 */
  readonly proxyBaseUrl: string;
  /** Model ids the agent may select, mirroring the router's routing table. */
  readonly modelIds: readonly string[];
  /** Environment variable that carries the short-lived proxy token. */
  readonly apiKeyEnvVar?: string;
}

export interface ModelsJsonResult {
  readonly path: string;
  readonly providers: number;
  readonly models: readonly string[];
}

/**
 * Writes `models.json` into the agent directory.
 *
 * The file is rewritten every round: the model list may have changed, and a stale
 * catalog is how a round ends up asking for a model the router no longer routes.
 */
export async function writeModelsJson(input: ModelsJsonInput): Promise<ModelsJsonResult> {
  const modelIds = input.modelIds.length > 0 ? input.modelIds : ['town-workhorse'];
  const apiKeyEnvVar = input.apiKeyEnvVar ?? 'TOWN_PROXY_TOKEN';

  const document = {
    $schema: 'https://pi.dev/schemas/models.schema.json',
    providers: {
      [PROXY_PROVIDER_ID]: {
        baseUrl: input.proxyBaseUrl,
        api: 'openai-completions',
        // `$VAR` is pi's environment interpolation: the file names the variable,
        // it does not contain the credential.
        apiKey: '$' + apiKeyEnvVar,
        models: modelIds.map((id) => ({ id })),
      },
    },
  };

  const target = path.join(input.agentDir, 'models.json');
  await fs.mkdir(input.agentDir, { recursive: true });
  await fs.writeFile(target, JSON.stringify(document, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });

  return { path: target, providers: 1, models: modelIds };
}

/** Removes the generated file so a failed round leaves no stale catalog behind. */
export async function clearModelsJson(agentDir: string): Promise<void> {
  await fs.rm(path.join(agentDir, 'models.json'), { force: true }).catch(() => undefined);
}
