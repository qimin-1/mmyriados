/**
 * Console body aliases (V7.2 console <-> legacy route schemas).
 *
 * The 星湾 console posts the V7.2 spec field names (zoneId, rawGoal, ...). The
 * older route handlers validate with Zod schemas written against earlier names
 * (targetZoneId, userRawGoal, ...). Instead of duplicating every handler, one
 * preHandler hook normalises the known aliases on the incoming body. Originals
 * win when both are present, unknown keys are ignored by the Zod schemas, and
 * nothing here invents values a caller did not send except a few safe defaults
 * (agent id, conversation subject, personal-content defaults) that the console
 * labels itself.
 */
import type { FastifyInstance } from 'fastify';

type Row = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

/** URL/DB-safe slug from a display name; falls back to a generated tail. */
function slug(base: string, fallback: string): string {
  const s = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s.length > 0 ? s : `${fallback}-${Date.now().toString(36)}`;
}

/** A datetime field the console may send as '' or 'YYYY-MM-DDTHH:mm'. */
function isoOrUndefined(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

export function normalizeConsoleBody(method: string, pathname: string, raw: unknown): unknown {
  const m = method.toUpperCase();
  if (m !== 'POST' && m !== 'PATCH' && m !== 'PUT') return raw;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const b: Row = { ...(raw as Row) };
  // Strip the console's empty strings: schemas treat absent optional fields as clean,
  // while '' fails datetime/enum validation.
  for (const [k, v] of Object.entries(b)) {
    if (v === '') delete b[k];
  }

  if (m === 'POST' && pathname === '/api/tasks') {
    if (!b['targetZoneId'] && b['zoneId']) b['targetZoneId'] = b['zoneId'];
    if (!b['assignedAgentId'] && b['agentId']) b['assignedAgentId'] = b['agentId'];
    if (!b['virtualTokenLimit'] && b['tokenLimit']) b['virtualTokenLimit'] = b['tokenLimit'];
    const hasSpecPart = ['objective', 'capability', 'acceptance', 'inputs', 'deadline'].some(
      (k) => b[k] !== undefined,
    );
    if (!b['objectiveSpec'] && hasSpecPart) {
      const spec: Row = {};
      for (const k of ['objective', 'capability', 'acceptance', 'inputs', 'deadline', 'title']) {
        if (b[k] !== undefined) spec[k] = b[k];
      }
      b['objectiveSpec'] = spec;
    }
    // The console's form sends these only as part of objectiveSpec.
    for (const k of ['objective', 'capability', 'acceptance']) delete b[k];
    if (b['agentId']) delete b['agentId'];
    if (b['zoneId']) delete b['zoneId'];
    if (b['tokenLimit']) delete b['tokenLimit'];
  } else if (m === 'POST' && pathname === '/api/agents') {
    const name = str(b['displayName'] ?? b['name']) || '新镇民';
    if (!b['agent_id']) b['agent_id'] = slug(name, 'agent') + '-' + Date.now().toString(36).slice(-4);
    if (!b['display_name']) b['display_name'] = name;
    if (!b['home_zone_id'] && b['zoneId']) b['home_zone_id'] = b['zoneId'];
    if (!b['preferred_model_id'] && b['modelId']) b['preferred_model_id'] = b['modelId'];
    if (!b['persona_card']) b['persona_card'] = `你是${name}。`;
    if (!b['role']) b['role'] = 'WORKER_NPC';
    if (b['supervisorId'] && !b['supervisor_id']) b['supervisor_id'] = b['supervisorId'];
  } else if (m === 'POST' && pathname === '/api/conversations') {
    const agentId = str(b['agentId']);
    if (!b['subjectRef'] && agentId) b['subjectRef'] = `agent:${agentId}`;
    if (!Array.isArray(b['participants']) || (b['participants'] as unknown[]).length === 0) {
      b['participants'] = agentId ? [agentId] : [];
    }
    if (!b['title']) b['title'] = agentId ? `对话 · ${agentId}` : '新对话';
    if (b['agentId']) delete b['agentId'];
  } else if (m === 'POST' && pathname === '/api/campaigns') {
    if (!b['userRawGoal'] && b['rawGoal']) b['userRawGoal'] = b['rawGoal'];
    if (!b['triggerSpec'] && b['trigger']) b['triggerSpec'] = b['trigger'];
    if (!b['outcomeMetrics'] && b['metrics']) {
      b['outcomeMetrics'] = Array.isArray(b['metrics']) ? { metrics: b['metrics'] } : b['metrics'];
    }
    if (!b['notification'] && b['notify']) b['notification'] = b['notify'];
    if (!b['dailyTokenBudget'] && b['budget'] != null && Number.isFinite(Number(b['budget']))) {
      b['dailyTokenBudget'] = Math.max(1, Math.trunc(Number(b['budget'])));
    }
    if (typeof b['scope'] === 'string') b['scope'] = { note: b['scope'] };
    if (typeof b['stopRule'] === 'string') b['stopRule'] = { rule: b['stopRule'] };
    const reviewAt = isoOrUndefined(b['reviewAt']);
    if (reviewAt) b['reviewAt'] = reviewAt;
    else delete b['reviewAt'];
    const deadline = isoOrUndefined(b['deadline']);
    if (deadline) b['deadline'] = deadline;
    else delete b['deadline'];
  } else if (m === 'POST' && pathname === '/api/intakes') {
    if (!b['rawRequest'] && b['goal']) {
      b['rawRequest'] = b['goal'];
      b['sourceKind'] = b['sourceKind'] ?? 'OWNER_CHAT';
      if (!b['sourceKey']) b['sourceKey'] = `console:${slug(str(b['goal']), 'intake')}`;
      const norm: Row = {};
      for (const k of ['acceptance', 'capabilityHint', 'inputs']) {
        if (b[k] !== undefined) norm[k] = b[k];
      }
      if (Object.keys(norm).length > 0) b['normalizedRequest'] = norm;
      const ref = str(b['sourceRef']);
      if (ref && !b['sourceRefObj']) b['sourceRef'] = { ref };
      for (const k of ['goal', 'acceptance', 'capabilityHint', 'inputs']) delete b[k];
    }
  } else if (m === 'POST' && pathname === '/api/schedules') {
    if (!b['targetAgentId'] && b['targetRef']) b['targetAgentId'] = str(b['targetRef']).replace(/^agent:/, '');
    if (!b['triggerMode']) {
      const once = str(b['mode']).toUpperCase() === 'ONCE' || !b['expression'];
      b['triggerMode'] = once ? 'DELAY_ONCE' : 'CRON_REPEAT';
      if (once) {
        const runAt = isoOrUndefined(b['runAt']);
        const mins = runAt ? Math.max(1, Math.round((new Date(runAt).getTime() - Date.now()) / 60000)) : 1;
        b['delayMinutes'] = mins;
        if (!b['maxRuns']) b['maxRuns'] = 1;
      } else if (!b['cronExpr']) {
        b['cronExpr'] = str(b['expression']);
      }
    }
    if (!b['wakeReason']) b['wakeReason'] = str(b['title']) || 'console schedule';
    if (!b['perRunTokenBudget'] && b['tokenLimit']) b['perRunTokenBudget'] = Number(b['tokenLimit']);
  } else if (m === 'POST' && pathname === '/api/vault/secrets') {
    if (!b['plaintextValue'] && b['secret']) {
      const alias = str(b['secretAlias']) || slug(str(b['displayName']) || 'secret', 'secret');
      b['secretAlias'] = alias;
      b['plaintextValue'] = b['secret'];
      if (!b['displayName']) b['displayName'] = alias;
      delete b['secret'];
    }
  } else if (m === 'POST' && pathname === '/api/endpoints') {
    if (!b['base_url'] && b['baseUrl']) {
      const name = str(b['name']) || 'endpoint';
      if (!b['endpoint_id']) b['endpoint_id'] = slug(name, 'ep');
      if (!b['display_name']) b['display_name'] = name;
      if (!b['protocol_type']) b['protocol_type'] = str(b['protocol']) || 'OPENAI_COMPAT';
      b['base_url'] = b['baseUrl'];
      if (!b['api_key_vault_ref']) b['api_key_vault_ref'] = str(b['secretRef']) || 'default-secret';
    }
  } else if (m === 'POST' && pathname === '/api/models') {
    // The console form names the endpoint endpointId; the schema wants endpoint_id.
    if (!b['endpoint_id'] && b['endpointId']) b['endpoint_id'] = b['endpointId'];
    if (!b['model_name'] && b['name']) {
      const name = str(b['name']);
      if (!b['model_id']) b['model_id'] = slug(name, 'model').slice(0, 96);
      b['model_name'] = name;
      if (!b['model_kind']) b['model_kind'] = str(b['kind']).toUpperCase() === 'EMBEDDING' ? 'EMBEDDING' : 'CHAT';
      if (!b['priority_weight'] && b['priority'] != null) b['priority_weight'] = Number(b['priority']);
      if (!b['routing_tags'] && Array.isArray(b['tags'])) b['routing_tags'] = b['tags'];
    }
    if (b['endpointId']) delete b['endpointId'];
  } else if (pathname === '/api/spend-mandates' || pathname === '/api/spend-mandates/preview') {
    if (!b['approvedRef'] && b['approvalId']) b['approvedRef'] = str(b['approvalId']);
    // The shared console form prefills schedule values; a mandate mode is ONCE/STANDING only.
    if (b['mode'] !== 'ONCE' && b['mode'] !== 'STANDING') b['mode'] = 'STANDING';
    // The console form sends channelScope as free text (or a list); the schema wants an object.
    if (typeof b['channelScope'] === 'string') b['channelScope'] = { note: b['channelScope'] };
    else if (Array.isArray(b['channelScope'])) b['channelScope'] = { channels: b['channelScope'] };
    if (typeof b['purposes'] === 'string') {
      b['purposes'] = b['purposes'].split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
    }
    const vt = isoOrUndefined(b['validTo']);
    if (vt) b['validTo'] = vt;
  } else if (m === 'POST' && pathname === '/api/library/playbooks') {
    if (!b['provenSolution'] && b['solution']) {
      if (!b['scopeZoneId']) b['scopeZoneId'] = 'zone.citadel';
      if (!b['whenScenario']) b['whenScenario'] = str(b['problem']) || str(b['title']) || 'console';
      if (!b['pitfallWarning']) b['pitfallWarning'] = str(b['title']) || str(b['problem']) || 'console';
      b['provenSolution'] = b['solution'];
    }
  } else if (m === 'POST' && pathname === '/api/skills') {
    if (!b['fullSkillMarkdown'] && (b['title'] || b['sourceRef'])) {
      const title = str(b['title']) || str(b['sourceRef']);
      if (!b['skillId']) b['skillId'] = slug(title, 'skill');
      if (!b['displayName']) b['displayName'] = title;
      if (!b['domainCategory']) b['domainCategory'] = 'GENERAL';
      if (!b['briefTriggerDesc']) b['briefTriggerDesc'] = title.slice(0, 256);
      b['fullSkillMarkdown'] = str(b['sourceRef']) || `# ${title}\n`;
    }
  } else if (m === 'POST' && pathname === '/api/sensor-rules') {
    if (!b['conditions'] && b['condition'] !== undefined) {
      b['conditions'] = typeof b['condition'] === 'object' ? b['condition'] : { expression: str(b['condition']) };
    }
    if (!b['durationSec'] && b['duration'] != null) b['durationSec'] = Number(b['duration']);
    if (!b['silenceSec'] && b['quiet'] != null && Number.isFinite(Number(b['quiet']))) b['silenceSec'] = Number(b['quiet']);
  } else if (m === 'POST' && pathname === '/api/concierge') {
    if (!b['category'] && b['kind']) b['category'] = str(b['kind']).slice(0, 32);
    if (!b['title']) b['title'] = str(b['kind']) || '提醒';
  } else if (m === 'POST' && pathname === '/api/war-rooms') {
    if (!b['topic'] && b['title']) b['topic'] = b['title'];
  } else if (m === 'POST' && pathname === '/api/changes') {
    if (!b['diff'] && b['changes']) {
      b['diff'] = typeof b['changes'] === 'object' ? b['changes'] : { changes: b['changes'] };
      if (!b['baseRev']) b['baseRev'] = 1;
      if (!Array.isArray(b['nodeIds']) || (b['nodeIds'] as unknown[]).length === 0) {
        b['nodeIds'] = ['console-change'];
      }
    }
  } else if (m === 'POST' && pathname === '/api/privacy') {
    if (!b['action'] && b['kind']) b['action'] = str(b['kind']).toUpperCase();
  } else if (m === 'POST' && /^\/api\/campaigns\/[^/]+\/blackboard$/.test(pathname)) {
    if (!b['authorAgentId']) b['authorAgentId'] = 'mayor';
    if (typeof b['content'] === 'string') b['content'] = { text: b['content'] };
    if (!b['content'] || typeof b['content'] !== 'object') b['content'] = {};
    if (typeof b['sourceRef'] === 'string') b['sourceRef'] = { ref: b['sourceRef'] };
    if (!b['sourceRef'] && b['scope']) b['sourceRef'] = { scope: b['scope'] };
    if (typeof b['scope'] === 'string') delete b['scope'];
  } else if (m === 'POST' && /^\/api\/approvals\/[^/]+\/decide$/.test(pathname)) {
    if (!b['decision'] && b['verdict']) {
      const v = str(b['verdict']).toUpperCase();
      b['decision'] = v === 'APPROVE' || v === 'APPROVED' ? 'APPROVED' : 'REJECTED';
    }
    if (!b['note'] && b['note'] === undefined && b['reason']) b['note'] = b['reason'];
  }

  // Nothing recognised on this payload: return the caller's object as-is so
  // the hook is a no-op for already-correct bodies.
  const rawObj = raw as Row;
  const untouched =
    Object.keys(b).length === Object.keys(rawObj).length &&
    Object.keys(b).every((k) => b[k] === rawObj[k]);
  return untouched ? raw : b;
}

/** Registers the body-alias hook before any route parses its body. */
export function registerConsoleBodyAliases(app: FastifyInstance): void {
  app.addHook('preHandler', async (request) => {
    if (!request.body || typeof request.body !== 'object') return;
    const pathname = (request.url ?? '').split('?')[0] ?? '';
    request.body = normalizeConsoleBody(request.method, pathname, request.body);
  });
}
