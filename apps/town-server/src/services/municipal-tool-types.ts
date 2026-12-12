/**
 * Types shared by the municipal tool handlers.
 *
 * Kept in their own module so the executor, the handlers and the dispatcher can
 * all import them without pulling in each other's runtime code.
 */
import type { NexusGraphService } from '@ai-town/nexus-graph';
import type { PlaybookSanitizer, SkillSecurityScanner } from '@ai-town/vault-security';
import type { Pool } from 'pg';

export interface MunicipalDeps {
  readonly pool: Pool;
  readonly sanitizer: PlaybookSanitizer;
  readonly skillScanner: SkillSecurityScanner;
  readonly nexus: NexusGraphService;
  readonly modelRouter: { probeModel(modelId: string, timeoutMs?: number): Promise<unknown> };
  readonly gateway: {
    readLogSlice(input: {
      callId: string;
      keyword?: string;
      page?: number;
      pageSize?: number;
    }): Promise<{
      page: number;
      pageSize: number;
      totalMatchedLines: number;
      lines: readonly string[];
    }>;
  };
  readonly hmacSecret: string;
  readonly ownerTimezone: string;
  readonly scrubber: { scrub(input: string): string };
  /** Vectorises a playbook card; absent means the card is stored without one. */
  readonly embedText?: (text: string) => Promise<number[] | null>;
  /** Queues a foundry task. The entrypoint owns this; routes never see it. */
  readonly enqueueFoundryTask?: (input: {
    kind: 'FOUNDRY_WISH' | 'FOUNDRY_IMPORT_REPO';
    title: string;
    objectiveSpec: Record<string, unknown>;
  }) => Promise<string>;
  /** Applies a config patch; `SystemConfigStore.patchConfig` in production. */
  readonly patchConfig?: (key: string, value: unknown, updatedBy: string) => Promise<unknown>;
}

export type MunicipalOrb = 'TOOL_CALL' | 'INSPECTION' | 'PLAYBOOK' | 'DEPOT' | 'PERCEPTION';

/** The caller identity every municipal handler needs. */
export interface MunicipalAgent {
  readonly agentId: string;
  readonly role: string;
  readonly zoneId: string;
  /** Absent for a patrol: a wake is not a task. */
  readonly taskId?: string;
}

export interface MunicipalToolResult {
  readonly content: string;
  readonly orbType?: MunicipalOrb;
  readonly suspendTask?: boolean;
  readonly productive: boolean;
}
