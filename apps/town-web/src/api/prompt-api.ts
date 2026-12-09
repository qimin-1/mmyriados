/**
 * Prompt-template endpoints, split out of `client.ts` for the 800-line rail.
 *
 * The envelope shape matters: GET and PUT answer `{ prompt: row }`, and the row
 * is what carries `active_prompt_text`. Reading the flat row instead is what
 * made the inspector's textarea render empty while the API looked healthy.
 */
import { requestJson } from './request';

export interface PromptRow {
  template_key: string;
  active_prompt_text: string;
  factory_default_text: string;
  version_num: number;
}

export const promptApi = {
  getPrompt: (key: string) => requestJson<{ prompt: PromptRow }>(`/api/prompts/${encodeURIComponent(key)}`),

  updatePrompt: (key: string, activePromptText: string) =>
    requestJson<{ prompt: { active_prompt_text: string } }>(
      `/api/prompts/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ activePromptText }),
      },
    ),

  resetPrompt: (key: string) =>
    requestJson<{ ok: boolean; prompt: { active_prompt_text: string } }>(
      `/api/prompts/${encodeURIComponent(key)}/reset`,
      { method: 'POST' },
    ),
};