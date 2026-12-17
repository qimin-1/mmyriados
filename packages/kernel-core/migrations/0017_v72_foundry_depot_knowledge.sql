-- V7.2 Wave 3: Foundry, Releases, Capability Readiness, Depot Links/Uploads, Knowledge & Skills
-- (D53, D54, D55, D56, D57, D59, D60, D61, D62, D63, D77, D78, D81, D82, D87, D93).

-- D53: zone_releases (immutable staged/published zone versions)
CREATE TABLE IF NOT EXISTS zone_releases (
  release_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  zone_id VARCHAR(64) NOT NULL REFERENCES zones(zone_id) ON DELETE CASCADE,
  semver VARCHAR(48) NOT NULL,
  source JSONB NOT NULL DEFAULT '{}'::jsonb,
  digest TEXT NOT NULL,
  package_path TEXT NOT NULL DEFAULT '',
  manifest JSONB NOT NULL DEFAULT '{}'::jsonb,
  ui JSONB NOT NULL DEFAULT '{}'::jsonb,
  tools JSONB NOT NULL DEFAULT '[]'::jsonb,
  probes JSONB NOT NULL DEFAULT '[]'::jsonb,
  data_version INTEGER NOT NULL DEFAULT 1,
  trust VARCHAR(24) NOT NULL DEFAULT 'VERIFIED',
  report_ref TEXT NOT NULL DEFAULT '',
  migration JSONB NOT NULL DEFAULT '{}'::jsonb,
  state VARCHAR(24) NOT NULL DEFAULT 'STAGED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (zone_id, semver),
  CONSTRAINT zone_releases_state_check CHECK (
    state IN ('STAGED', 'VERIFIED', 'TRIAL_PASSED', 'PUBLISHED', 'ACTIVE', 'RETIRED', 'FAILED')
  )
);

-- D54: foundry_builds (durable foundry build runs, candidates, resume point)
CREATE TABLE IF NOT EXISTS foundry_builds (
  build_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  wish_key TEXT NOT NULL UNIQUE,
  source_task_id UUID REFERENCES tasks(task_id) ON DELETE SET NULL,
  zone_id VARCHAR(64),
  candidate_set JSONB NOT NULL DEFAULT '[]'::jsonb,
  selected_source JSONB,
  recipe JSONB NOT NULL DEFAULT '{}'::jsonb,
  driver_session_ref TEXT,
  status VARCHAR(32) NOT NULL DEFAULT 'QUEUED',
  round INTEGER NOT NULL DEFAULT 0,
  reports JSONB NOT NULL DEFAULT '[]'::jsonb,
  release_id UUID REFERENCES zone_releases(release_id) ON DELETE SET NULL,
  resume_point JSONB NOT NULL DEFAULT '{}'::jsonb,
  deadline_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT foundry_builds_status_check CHECK (
    status IN ('QUEUED', 'SCOUTING', 'SELECTED', 'BUILDING', 'VERIFYING', 'READY', 'FAILED', 'CANCELLED')
  )
);

-- D55: zone_instances (runtime process generations)
CREATE TABLE IF NOT EXISTS zone_instances (
  instance_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  release_id UUID NOT NULL REFERENCES zone_releases(release_id) ON DELETE CASCADE,
  host_ref TEXT NOT NULL DEFAULT 'localhost',
  generation BIGINT NOT NULL DEFAULT 1,
  status VARCHAR(24) NOT NULL DEFAULT 'STARTING',
  resource_limits JSONB NOT NULL DEFAULT '{}'::jsonb,
  health JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_active TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stopped_at TIMESTAMPTZ,
  UNIQUE (release_id, host_ref, generation)
);

-- D56: zone_plots (3D town spatial allocations)
CREATE TABLE IF NOT EXISTS zone_plots (
  plot_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  zone_id VARCHAR(64) NOT NULL REFERENCES zones(zone_id) ON DELETE CASCADE,
  layer INTEGER NOT NULL DEFAULT 0,
  grid_x INTEGER NOT NULL,
  grid_z INTEGER NOT NULL,
  occupied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  vacated_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_zone_plots_active
  ON zone_plots (layer, grid_x, grid_z)
  WHERE vacated_at IS NULL;

-- D87: capability_waiters (multi-intake waiters linked to one shared build)
CREATE TABLE IF NOT EXISTS capability_waiters (
  waiter_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  intake_id UUID NOT NULL REFERENCES service_intakes(intake_id) ON DELETE CASCADE,
  request_rev BIGINT NOT NULL DEFAULT 1,
  build_id UUID NOT NULL REFERENCES foundry_builds(build_id) ON DELETE CASCADE,
  wait_id UUID REFERENCES due_actions(wait_id) ON DELETE SET NULL,
  expected_capability JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'WAITING',
  matched_release_id UUID REFERENCES zone_releases(release_id) ON DELETE SET NULL,
  resolved_ref TEXT,
  last_check TIMESTAMPTZ,
  next_check TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (intake_id, request_rev, build_id),
  CONSTRAINT capability_waiters_status_check CHECK (
    status IN ('WAITING', 'CHECKING', 'BLOCKED', 'RESOLVED', 'CANCELLED', 'SUPERSEDED')
  )
);

-- D93: capability_readiness (three-gate release readiness: subscriptions + duty + trial)
CREATE TABLE IF NOT EXISTS capability_readiness (
  readiness_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  release_id UUID NOT NULL REFERENCES zone_releases(release_id) ON DELETE CASCADE,
  capability TEXT NOT NULL,
  check_rev BIGINT NOT NULL DEFAULT 1,
  supervisor_ref TEXT NOT NULL DEFAULT '',
  duty_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  verifier_policy JSONB NOT NULL DEFAULT '{}'::jsonb,
  prerequisites JSONB NOT NULL DEFAULT '{}'::jsonb,
  subscription_receipts JSONB NOT NULL DEFAULT '[]'::jsonb,
  projection_rev BIGINT,
  trial_ref TEXT,
  facts_digest TEXT NOT NULL DEFAULT '',
  state VARCHAR(24) NOT NULL DEFAULT 'REGISTERED',
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  review_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (release_id, capability, check_rev),
  CONSTRAINT capability_readiness_state_check CHECK (
    state IN ('REGISTERED', 'PROVING', 'READY', 'BLOCKED', 'RETIRED')
  )
);

-- D57: artifact_links (per-recipient independent delivery/sharing references)
CREATE TABLE IF NOT EXISTS artifact_links (
  link_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  artifact_uri VARCHAR(160) NOT NULL REFERENCES depot_artifacts(artifact_uri) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  owner_ref TEXT NOT NULL DEFAULT 'OWNER',
  purpose VARCHAR(32) NOT NULL DEFAULT 'TASK_OUTPUT',
  task_id UUID REFERENCES tasks(task_id) ON DELETE SET NULL,
  producer_zone_id VARCHAR(64),
  visibility JSONB NOT NULL DEFAULT '{}'::jsonb,
  parent_link_id UUID REFERENCES artifact_links(link_id) ON DELETE SET NULL,
  pinned BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  committed_at TIMESTAMPTZ,
  source_key TEXT,
  recipient_ref TEXT,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_artifact_links_uri
  ON artifact_links (artifact_uri)
  WHERE revoked_at IS NULL;

-- Depot chunked upload sessions (§16.2 /depot/uploads)
CREATE TABLE IF NOT EXISTS depot_uploads (
  upload_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  file_name TEXT NOT NULL,
  mime_type VARCHAR(96) NOT NULL DEFAULT 'application/octet-stream',
  purpose VARCHAR(32) NOT NULL DEFAULT 'ATTACHMENT',
  expected_bytes BIGINT NOT NULL,
  part_bytes INTEGER NOT NULL DEFAULT 1048576,
  expected_sha256 CHAR(64),
  received_parts INTEGER[] NOT NULL DEFAULT '{}',
  state VARCHAR(24) NOT NULL DEFAULT 'OPEN',
  artifact_uri VARCHAR(160),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT depot_uploads_state_check CHECK (state IN ('OPEN', 'COMPLETED', 'CANCELLED', 'EXPIRED'))
);

-- D59: embedding_generations
CREATE TABLE IF NOT EXISTS embedding_generations (
  generation_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  collection TEXT NOT NULL,
  model_id VARCHAR(96) NOT NULL,
  model_rev BIGINT NOT NULL DEFAULT 1,
  dimension INTEGER NOT NULL,
  metric TEXT NOT NULL DEFAULT 'cosine',
  state VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  index_name TEXT NOT NULL UNIQUE,
  fill_cursor TEXT,
  validated JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- D60: knowledge_documents
CREATE TABLE IF NOT EXISTS knowledge_documents (
  document_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_link_id UUID REFERENCES artifact_links(link_id) ON DELETE SET NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  tags TEXT[] NOT NULL DEFAULT '{}',
  access JSONB NOT NULL DEFAULT '{"visibility":"PUBLIC"}'::jsonb,
  parts JSONB NOT NULL DEFAULT '[]'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  supersedes UUID REFERENCES knowledge_documents(document_id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- D61: curation_candidates
CREATE TABLE IF NOT EXISTS curation_candidates (
  candidate_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  kind VARCHAR(32) NOT NULL,
  scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  content_ref TEXT NOT NULL,
  report JSONB NOT NULL DEFAULT '{}'::jsonb,
  reviewer_ref TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  target_ref TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT curation_candidates_status_check CHECK (
    status IN ('PENDING', 'REVIEW', 'ACCEPTED', 'REJECTED', 'MERGED')
  )
);

-- D62: material_usage
CREATE TABLE IF NOT EXISTS material_usage (
  usage_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  task_id UUID NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL DEFAULT 1,
  material_ref TEXT NOT NULL,
  material_rev BIGINT NOT NULL DEFAULT 1,
  injected BOOLEAN NOT NULL DEFAULT FALSE,
  applied BOOLEAN NOT NULL DEFAULT FALSE,
  outcome VARCHAR(24) NOT NULL DEFAULT 'UNKNOWN',
  score_delta NUMERIC(4,3) NOT NULL DEFAULT 0,
  settled_at TIMESTAMPTZ,
  UNIQUE (task_id, attempt, material_ref, material_rev)
);

-- D63: skill_versions
CREATE TABLE IF NOT EXISTS skill_versions (
  skill_version_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  skill_id VARCHAR(96) NOT NULL,
  revision BIGINT NOT NULL,
  upstream_rev TEXT NOT NULL DEFAULT '',
  digest TEXT NOT NULL,
  source_ref TEXT NOT NULL DEFAULT '',
  bundle_ref TEXT NOT NULL DEFAULT '',
  checks JSONB NOT NULL DEFAULT '{}'::jsonb,
  state VARCHAR(24) NOT NULL DEFAULT 'STAGED',
  verified_at TIMESTAMPTZ,
  ignore_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (skill_id, revision)
);

-- D77: conversations
CREATE TABLE IF NOT EXISTS conversations (
  conversation_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  subject_ref TEXT NOT NULL,
  participants TEXT[] NOT NULL DEFAULT '{}',
  title TEXT NOT NULL,
  scope JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_read_seq BIGINT,
  pinned BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- D78: slot_reservations
CREATE TABLE IF NOT EXISTS slot_reservations (
  reservation_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  zone_id VARCHAR(64) NOT NULL REFERENCES zones(zone_id) ON DELETE CASCADE,
  agent_id VARCHAR(64) NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  plane VARCHAR(16) NOT NULL DEFAULT 'ACTION',
  position INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  state VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- D81: agent_inbox
CREATE TABLE IF NOT EXISTS agent_inbox (
  inbox_seq BIGSERIAL PRIMARY KEY,
  agent_id VARCHAR(64) NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  task_id UUID REFERENCES tasks(task_id) ON DELETE SET NULL,
  source_key TEXT NOT NULL,
  expected_rev BIGINT,
  kind VARCHAR(32) NOT NULL DEFAULT 'DIRECTIVE',
  body_ref TEXT NOT NULL DEFAULT '',
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  applied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (agent_id, source_key)
);

-- D82: resource_holds
CREATE TABLE IF NOT EXISTS resource_holds (
  hold_id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  owner_ref TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  quantity BIGINT NOT NULL DEFAULT 1,
  unit VARCHAR(16) NOT NULL DEFAULT 'slot',
  generation BIGINT NOT NULL DEFAULT 1,
  state VARCHAR(24) NOT NULL DEFAULT 'HELD',
  expires_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
