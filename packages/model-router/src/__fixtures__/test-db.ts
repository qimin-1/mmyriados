import fs from 'node:fs';
import path from 'node:path';

export function loadEnvFileIfPresent(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function loadTestDatabaseUrl(): string {
  loadEnvFileIfPresent();
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL not set');
  return url;
}

export const MODEL_ROUTER_TEST_DDL = `
CREATE TABLE IF NOT EXISTS vault_secret_metadata (
  secret_alias VARCHAR(96) PRIMARY KEY,
  display_name VARCHAR(128) NOT NULL,
  secret_category VARCHAR(32) NOT NULL,
  allowed_zone_ids TEXT[] NOT NULL DEFAULT '{}',
  rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS api_endpoints (
  endpoint_id VARCHAR(64) PRIMARY KEY,
  display_name VARCHAR(128) NOT NULL,
  protocol_type VARCHAR(32) NOT NULL,
  base_url VARCHAR(512) NOT NULL,
  api_key_vault_ref VARCHAR(128) NOT NULL REFERENCES vault_secret_metadata(secret_alias),
  available_models_cache JSONB NOT NULL DEFAULT '[]'::jsonb,
  max_concurrency INT NOT NULL DEFAULT 5,
  stagger_jitter_ms INT NOT NULL DEFAULT 1000,
  daily_virtual_quota BIGINT NOT NULL DEFAULT 5000000,
  cooldown_until TIMESTAMPTZ,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  config_version BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS api_models (
  model_id VARCHAR(96) PRIMARY KEY,
  endpoint_id VARCHAR(64) NOT NULL REFERENCES api_endpoints(endpoint_id) ON DELETE CASCADE,
  model_name VARCHAR(128) NOT NULL,
  model_kind VARCHAR(16) NOT NULL DEFAULT 'CHAT',
  embedding_dim INT,
  routing_tags TEXT[] NOT NULL DEFAULT '{tier:workhorse}',
  priority_weight INT NOT NULL DEFAULT 100,
  thinking_capability VARCHAR(32) NOT NULL DEFAULT 'AUTO_DETECT',
  supported_thinking_gears TEXT[] NOT NULL DEFAULT '{off,low,medium,high,max}',
  preserve_reasoning_field BOOLEAN NOT NULL DEFAULT TRUE,
  supports_tool_calling BOOLEAN NOT NULL DEFAULT TRUE,
  physical_context_limit INT NOT NULL DEFAULT 128000,
  override_thinking_level VARCHAR(16),
  override_context_window INT,
  last_latency_ms INT,
  last_tokens_per_sec NUMERIC(6,2),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (endpoint_id, model_name)
);
CREATE TABLE IF NOT EXISTS quota_ledgers (
  ledger_date DATE NOT NULL,
  scope_type VARCHAR(24) NOT NULL,
  scope_id VARCHAR(64) NOT NULL,
  virtual_limit_tokens BIGINT NOT NULL,
  consumed_tokens BIGINT NOT NULL DEFAULT 0,
  prompt_tokens_sum BIGINT NOT NULL DEFAULT 0,
  thinking_tokens_sum BIGINT NOT NULL DEFAULT 0,
  output_tokens_sum BIGINT NOT NULL DEFAULT 0,
  threshold_state VARCHAR(24) NOT NULL DEFAULT 'GREEN',
  manual_topup_tokens BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ledger_date, scope_type, scope_id)
);
`;
