# MyriadOS

[简体中文](README.md)

> A pure TypeScript + PostgreSQL native multi-agent autonomous-town operating system (a pure 3D holographic game console · no-Docker native sandbox · zero-domain-hardcoding zone foundry).

## Prerequisites

- **Node.js**: `>= 22.12.0` (see `.node-version`)
- **pnpm**: workspace package manager (all dependencies are locked inside the workspace)
- **PostgreSQL 16**: requires `pgvector` (supports `halfvec` up to 4000 dimensions with partial HNSW indexes), `pg_trgm`, and `uuid-ossp` extensions
- **Optional/recommended host toolchain** (for the `zone.foundry` zone-sandbox and backups):
  - `git`, `python3`, `uv` (when missing, the wizard can bootstrap-download it to `data/bin/uv`), `bwrap` (bubblewrap), `pg_dump`

## Quick configuration (`.env.example`)

Copy the environment template and fill in the local database URL and random 64-character hex keys (never commit `.env` or print keys in logs):

```bash
cp .env.example .env
```

Core fields in `.env.example`:

| Variable | Description |
|---|---|
| `DATABASE_URL` | Primary runtime database connection string (e.g. `postgresql://ai_town:<pw>@127.0.0.1:5432/ai_town_os`) |
| `TEST_DATABASE_URL` | Isolated test database connection string (`ai_town_os_test`) |
| `TOWN_MASTER_KEY` | 64-character hex master key for AES-256-GCM encryption of `data/vault.enc` (`0600`) |
| `TOWN_HMAC_SECRET` | 64-character hex key for HMAC signing of region `INSPECTION` inspection receipts |
| `TOWN_SESSION_SECRET` | 64-character hex key for signing web sessions and WS tickets |
| `TOWN_HTTP_PORT` | Fastify main-service port (default `18700`) |
| `TOWN_INTERNAL_PROXY_PORT` | Internal blind-fill LLM/Embedding proxy port bound only to `127.0.0.1` (default `18701`) |
| `TOWN_WEB_DEV_PORT` | Vite 3D frontend dev port (default `18702`, proxies `/api` and `/ws` to `18700`) |
| `TOWN_DATA_DIR` | The town's single persistence directory (default `data`, relative to the repo root) |
| `TOWN_OWNER_TIMEZONE` | Owner timezone anchor (default `Asia/Shanghai`) |
| `TOWN_TEST_LLM_*` | Optional live-LLM slots used by `pnpm test:live-llm` |

## Common engineering commands

```bash
# 1. Install dependencies (skip if already installed)
pnpm install

# 2. Run database migrations (35 core tables + immutability triggers)
#    town-server also calls @ai-town/kernel-core runMigrations(pool) automatically on startup
npx tsx -e "import 'dotenv/config'; import { createDbPool, runMigrations } from '@ai-town/kernel-core'; const p = createPgPool(process.env.DATABASE_URL!); await runMigrations(p); await p.end();"

# 3. Full quality gate (typecheck + ESLint + Vitest unit/anti-drift tests + frontend/backend build)
pnpm check

# 4. Architecture anti-drift guard tests only
npx vitest run tests/architecture-rails.test.ts

# 5. Live cloud LLM test (requires TOWN_TEST_LLM_* configuration)
pnpm test:live-llm

# 6. Start the main backend service and the pure 3D frontend console
pnpm dev:server
pnpm dev:web
```

## Directory overview

```text
myriados/
├── apps/
│   ├── town-server/         # Fastify 5 main-service assembly and domain REST/WS routes
│   ├── town-web-v72/        # Starbay 3D console (V7.2, independent npm lock, build output served from the root path)
│   ├── edge-agents/
│   │   └── node-daemon/     # M6: lightweight Linux/Windows edge daemon (to be implemented)
│   └── mobile-pixel-app/    # M6: Android Kotlin 2D pixel-town companion app (to be implemented)
├── packages/
│   ├── shared-types/        # Zod contracts, 9-state FSM enums, Manifest/UI Schema, WS/Edge frame definitions
│   ├── vault-security/      # AES-256-GCM vault, passphrase re-wrap migration, SecretScrubber, anti-poisoning checks
│   ├── model-router/        # Parent/child API route pool, 4 protocol adapters, reasoning fidelity, 4-color meters, internal blind-fill proxy
│   ├── kernel-core/         # 35-table migrations, ConfigStore, 9-state FSM, transaction scheduler, Chrono, strategy/roundtable
│   ├── zone-runtime/        # Docker-free ProcessSupervisor, allow-listed cleanEnv, PiRpcCodingDriver
│   ├── zone-gateway/        # Row-locked desk leases, queued wakeups, dual-plane RBAC, HMAC inspection, 256KB station guard
│   ├── memory-engine/       # NativeFactExtractor, Core Memory, pg_trgm+halfvec retrieval, prefix assembly
│   ├── nexus-graph/         # Four-dimensional causal weave, blast-radius rehearsal, full-chain switch liveness
│   └── municipal-zones/     # Ten built-in municipal core-zone declarative plugins and service slices
├── zone-scaffolds/          # Three pure-protocol empty scaffolds (tpl-local-cli / tpl-local-http / tpl-batch-worker)
├── config/                  # town.bootstrap.yaml first-database seed configuration
├── data/                    # The town's single persistence root (vault.enc / depot / zones / bin)
├── docs/                    # V6.1 development specification and DeepSeek continuation guide
└── tests/                   # Cross-repo architecture anti-drift guard tests
```

## License

This project is released under the **GNU Affero General Public License v3.0** (AGPL-3.0); see [`LICENSE`](LICENSE) for the full text.

Key AGPL constraint: if you modify this project and provide it as a network service, you must also publish your complete modified source under AGPL-3.0. This blocks closed-source SaaS use; personal use, internal deployments, and open-source derivatives are unaffected.
