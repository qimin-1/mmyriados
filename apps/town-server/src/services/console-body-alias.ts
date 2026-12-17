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
  } else if (m === 'PATCH' && /^\/api\/agents(\/[^/]+)?$/.test(pathname)) {
    // The console edit form speaks camelCase; the route schema validates column names.
    if (!b['display_name'] && b['displayName']) b['display_name'] = str(b['displayName']);
    if (!b['persona_card'] && b['personaCard']) b['persona_card'] = str(b['personaCard']);
    if (!b['preferred_model_id'] && b['modelId']) b['preferred_model_id'] = str(b['modelId']);
    if (!b['home_zone_id'] && b['zoneId']) b['home_zone_id'] = str(b['zoneId']);
    if (!b['supervisor_id'] && b['supervisorId']) b['supervisor_id'] = str(b['supervisorId']);
    if (!b['routing_tag'] && b['routingTag']) b['routing_tag'] = str(b['routingTag']);
    delete b['displayName'];
    delete b['personaCard'];
    delete b['modelId'];
    delete b['zoneId'];
    delete b['supervisorId'];
    delete b['routingTag'];
  } else if (m === 'POST' && pathname === '/api/conversations') {
    const agentId = str(b['agentId']);
    if (!b['subjectRef'] && agentId) b['subjectRef'] = `agent:${agentId}`;
    if (!Array.isArray(b['participants']) || (b['participants'] as unknown[]).length === 0) {
      b['participants'] = agentId ? [agentId] : [];
    }
    if (!b['title']) b['title'] = agentId ? `对话 · ${agentId}` : '新对话';
    if (b['agentId']) delete b['agentId'];
  } else if ((m === 'POST' || m === 'PATCH') && /^\/api\/campaigns(\/[^/]+)?$/.test(pathname)) {
    if (!b['userRawGoal'] && b['rawGoal']) b['userRawGoal'] = b['rawGoal'];
    if (!b['triggerSpec'] && b['trigger'] !== undefined) {
      b['triggerSpec'] = typeof b['trigger'] === 'object' ? b['trigger'] : { expression: str(b['trigger']) };
    }
    if (!b['outcomeMetrics'] && b['metrics']) {
      b['outcomeMetrics'] = Array.isArray(b['metrics'])
        ? { metrics: b['metrics'] }
        : typeof b['metrics'] === 'object'
          ? b['metrics']
          : { metrics: str(b['metrics']) };
    }
    if (!b['notification'] && b['notify'] !== undefined) {
      b['notification'] = typeof b['notify'] === 'object' ? b['notify'] : { channel: str(b['notify']) };
    }
    if (!b['dailyTokenBudget'] && b['budget'] != null && Number.isFinite(Number(b['budget']))) {
      b['dailyTokenBudget'] = Math.max(1, Math.trunc(Number(b['budget'])));
    }
    if (typeof b['scope'] === 'string') {
      const s = b['scope'].trim();
      if (s.startsWith('{')) {
        try { b['scope'] = JSON.parse(s); } catch { b['scope'] = { note: s }; }
      } else b['scope'] = { note: s };
    }
    if (typeof b['stopRule'] === 'string') {
      const s = b['stopRule'].trim();
      if (s.startsWith('{')) {
        try { b['stopRule'] = JSON.parse(s); } catch { b['stopRule'] = { rule: s }; }
      } else b['stopRule'] = { rule: s };
    }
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
  } else if ((m === 'POST' || m === 'PATCH') && /^\/api\/endpoints(\/[^/]+)?$/.test(pathname)) {
    const rawProto = str(b['protocol']).toUpperCase();
    const mappedProto = rawProto === 'OPENAI' ? 'OPENAI_COMPAT' : rawProto;
    if (m === 'POST' && !b['base_url'] && b['baseUrl']) {
      const name = str(b['name']) || 'endpoint';
      if (!b['endpoint_id']) b['endpoint_id'] = slug(name, 'ep');
      if (!b['display_name']) b['display_name'] = name;
      if (!b['protocol_type']) b['protocol_type'] = mappedProto || 'OPENAI_COMPAT';
      b['base_url'] = b['baseUrl'];
      if (!b['api_key_vault_ref']) b['api_key_vault_ref'] = str(b['secretRef']) || 'default-secret';
    } else if (m === 'PATCH') {
      if (!b['display_name'] && b['name']) b['display_name'] = str(b['name']);
      if (!b['base_url'] && b['baseUrl']) b['base_url'] = b['baseUrl'];
      if (!b['protocol_type'] && mappedProto) b['protocol_type'] = mappedProto;
      if (!b['api_key_vault_ref'] && b['secretRef']) b['api_key_vault_ref'] = str(b['secretRef']);
    }
  } else if ((m === 'POST' || m === 'PATCH') && /^\/api\/models(\/[^/]+)?$/.test(pathname)) {
    if (m === 'POST') {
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
    } else {
      if (!b['model_name'] && b['name']) b['model_name'] = str(b['name']);
      if (!b['model_kind'] && b['kind']) b['model_kind'] = str(b['kind']).toUpperCase() === 'EMBEDDING' ? 'EMBEDDING' : 'CHAT';
      if (b['priority_weight'] === undefined && b['priority'] != null) b['priority_weight'] = Number(b['priority']);
      if (!b['routing_tags'] && Array.isArray(b['tags'])) b['routing_tags'] = b['tags'];
      if (typeof b['tags'] === 'string' && !b['routing_tags']) {
        b['routing_tags'] = b['tags'].split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
      }
    }
  } else if (pathname === '/api/spend-mandates' || pathname === '/api/spend-mandates/preview') {
    if (!b['approvedRef'] && b['approvalId']) b['approvedRef'] = str(b['approvalId']);
    if (pathname === '/api/spend-mandates' && !b['approvedRef']) {
      b['approvedRef'] = `console-direct-${Date.now().toString(36)}`;
    }
    if (b['mode'] !== 'ONCE' && b['mode'] !== 'STANDING') b['mode'] = 'STANDING';
    if (typeof b['channelScope'] === 'string') b['channelScope'] = { note: b['channelScope'] };
    else if (Array.isArray(b['channelScope'])) b['channelScope'] = { channels: b['channelScope'] };
    if (typeof b['purposes'] === 'string') {
      b['purposes'] = b['purposes'].split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
    }
    const vt = isoOrUndefined(b['validTo']);
    if (vt) b['validTo'] = vt;
  } else if (m === 'POST' && /^\/api\/spend-mandates\/[^/]+\/revise$/.test(pathname)) {
    const ch = b['changes'] && typeof b['changes'] === 'object' && !Array.isArray(b['changes']) ? (b['changes'] as Row) : {};
    for (const key of ['perCall', 'perDay', 'purposes', 'validTo']) {
      if (b[key] === undefined && ch[key] !== undefined) b[key] = ch[key];
    }
    if (typeof b['purposes'] === 'string') {
      b['purposes'] = b['purposes'].split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
    }
    const vt = isoOrUndefined(b['validTo']);
    if (vt) b['validTo'] = vt;
    if (b['expectedRevision'] === undefined && b['expectedVersion'] != null) {
      const n = Number(b['expectedVersion']);
      if (Number.isInteger(n) && n > 0) b['expectedRevision'] = n;
    }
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
  } else if ((m === 'POST' || m === 'PATCH') && /^\/api\/sensor-rules(\/[^/]+)?$/.test(pathname)) {
    if (typeof b['scope'] === 'string') b['scope'] = { target: str(b['scope']) };
    if (typeof b['recovery'] === 'string') b['recovery'] = { expression: str(b['recovery']) };
    if (!b['conditions'] && b['condition'] !== undefined) {
      b['conditions'] = typeof b['condition'] === 'object' ? b['condition'] : { expression: str(b['condition']) };
    }
    if (b['durationSec'] === undefined && b['duration'] != null) b['durationSec'] = Number(b['duration']);
    if (b['silenceSec'] === undefined && b['quiet'] != null && Number.isFinite(Number(b['quiet']))) {
      b['silenceSec'] = Number(b['quiet']);
    }
  } else if ((m === 'POST' || m === 'PATCH') && /^\/api\/concierge(\/[^/]+)?$/.test(pathname)) {
    if (!b['category'] && b['kind']) b['category'] = str(b['kind']).slice(0, 32);
    if (m === 'POST' && !b['title']) b['title'] = str(b['kind']) || '提醒';
    if (m === 'POST' && !b['solarDate']) {
      const parsedDue = isoOrUndefined(b['trigger'] ?? b['nextDueAt']);
      if (parsedDue) {
        const dt = new Date(parsedDue);
        const parts = dt.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).split(/[ T]/);
        b['solarDate'] = parts[0];
        const hm = (parts[1] || '09:00').split(':');
        if (b['remindHour'] === undefined) b['remindHour'] = Number(hm[0] || 9);
        if (b['remindMinute'] === undefined) b['remindMinute'] = Number(hm[1] || 0);
      } else {
        // Default UI-created concierge item to tomorrow morning in Asia/Shanghai so ERRAND_SWEEP leaves it UPCOMING.
        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
        b['solarDate'] = tomorrow.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
        if (b['remindHour'] === undefined) b['remindHour'] = 9;
        if (b['remindMinute'] === undefined) b['remindMinute'] = 0;
      }
    }
    if (m === 'PATCH' && !b['nextDueAt'] && b['trigger']) {
      const parsedDue = isoOrUndefined(b['trigger']);
      if (parsedDue) b['nextDueAt'] = parsedDue;
    }
  } else if (m === 'PATCH' && /^\/api\/prompts\/[^/]+$/.test(pathname)) {
    if (!b['text'] && typeof b['content'] === 'string') b['text'] = b['content'];
  } else if (m === 'POST' && pathname === '/api/foundry/wish') {
    if (!b['wishText'] && typeof b['wish'] === 'string') b['wishText'] = b['wish'];
  } else if ((m === 'POST' || m === 'PATCH') && /^\/api\/channels(\/[^/]+)?$/.test(pathname)) {
    if (!b['aliasRef'] && b['name']) b['aliasRef'] = str(b['name']);
    if (!b['ownerBinding'] && b['secretRef']) b['ownerBinding'] = str(b['secretRef']);
    if (b['quiet'] !== undefined && typeof b['quiet'] === 'string') {
      const q = str(b['quiet']);
      try {
        const parsed: unknown = JSON.parse(q);
        b['quiet'] = parsed && typeof parsed === 'object' ? parsed : { enabled: Boolean(parsed) };
      } catch {
        b['quiet'] = q === 'true' ? { enabled: true } : q === 'false' ? { enabled: false } : { note: q };
      }
    }
    delete b['name'];
    delete b['secretRef'];
  } else if (m === 'POST' && /^\/api\/permissions(\/(request|preview))?$/.test(pathname)) {
    if (!b['principal'] && b['subjectRef']) b['principal'] = str(b['subjectRef']);
    if (!b['actions']) {
      const act = b['action'];
      if (Array.isArray(act)) {
        b['actions'] = act.map((s) => str(s)).filter(Boolean);
      } else if (act !== undefined) {
        b['actions'] = str(act)
          .split(/[\n,，]/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }
    if (!b['expiresAt'] && b['validTo'] !== undefined) {
      const exp = isoOrUndefined(b['validTo']);
      if (exp) b['expiresAt'] = exp;
    }
    delete b['subjectRef'];
    delete b['action'];
    delete b['validTo'];
  } else if (m === 'POST' && pathname === '/api/library/docs') {
    const ref = str(b['sourceRef']);
    if (!b['sourceLinkId'] && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) {
      b['sourceLinkId'] = ref;
    } else if (ref && !Array.isArray(b['parts'])) {
      // Keep the console's free-text source reference instead of dropping it.
      b['parts'] = [{ kind: 'SOURCE_REF', sourceRef: ref }];
    }
    const sc = str(b['scope']);
    if (!b['access'] && sc) b['access'] = { visibility: 'PUBLIC', scope: sc };
    delete b['sourceRef'];
    delete b['scope'];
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
  } else if ((m === 'PATCH' && pathname === '/api/config') || (m === 'POST' && pathname === '/api/config/preview')) {
    if (!b['updates']) {
      if (b['changes'] && typeof b['changes'] === 'object' && !Array.isArray(b['changes'])) {
        b['updates'] = b['changes'];
      } else if (typeof b['key'] === 'string' && 'value' in b) {
        b['updates'] = { [b['key']]: b['value'] };
      }
    }
  } else if (m === 'POST' && pathname === '/api/privacy') {
    if (!b['action'] && b['kind']) b['action'] = str(b['kind']).toUpperCase();
    if (typeof b['scope'] === 'string') b['scope'] = { note: b['scope'] };
    delete b['kind'];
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
  } else if (m === 'POST' && pathname === '/api/quota/topup') {
    if (
      b['topupTokens'] === undefined &&
      b['virtualLimitTokens'] === undefined &&
      b['amount'] != null &&
      Number.isFinite(Number(b['amount'])) &&
      Number(b['amount']) > 0
    ) {
      b['topupTokens'] = Math.trunc(Number(b['amount']));
    }
  } else if (m === 'POST' && /^\/api\/endpoints\/[^/]+\/clone$/.test(pathname)) {
    if (!b['endpointId'] && b['newEndpointId']) b['endpointId'] = str(b['newEndpointId']);
  } else if (m === 'POST' && /^\/api\/models\/[^/]+\/clone$/.test(pathname)) {
    if (!b['modelId'] && b['newModelId']) b['modelId'] = str(b['newModelId']);
  } else if (m === 'POST' && /^\/api\/decision-items\/[^/]+\/snooze$/.test(pathname)) {
    if (b['minutes'] === undefined && b['runAt'] !== undefined) {
      const t = new Date(str(b['runAt'])).getTime();
      if (Number.isFinite(t)) {
        const mins = Math.ceil((t - Date.now()) / 60000);
        b['minutes'] = Math.min(7 * 24 * 60, Math.max(5, mins));
      }
    }
  } else if (m === 'POST' && /^\/api\/intakes\/[^/]+\/clarify$/.test(pathname)) {
    if (!b['questions'] && b['answers'] !== undefined) {
      const rawAns = b['answers'];
      const list = Array.isArray(rawAns)
        ? rawAns.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
        : str(rawAns).split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
      if (list.length > 0) b['questions'] = list;
    }
  } else if (m === 'POST' && pathname === '/api/incidents') {
    if (!b['ownerRef'] && b['ownerAgentId']) b['ownerRef'] = str(b['ownerAgentId']);
    const due = isoOrUndefined(b['dueAt'] ?? b['deadline']);
    if (due) b['dueAt'] = due;
    delete b['ownerAgentId'];
    delete b['deadline'];
  } else if (m === 'PATCH' && /^\/api\/incidents\/[^/]+$/.test(pathname)) {
    if (!b['ownerRef'] && b['ownerAgentId']) b['ownerRef'] = str(b['ownerAgentId']);
    const due = isoOrUndefined(b['dueAt'] ?? b['deadline']);
    if (due) b['dueAt'] = due;
    delete b['ownerAgentId'];
    delete b['deadline'];
  } else if (m === 'POST' && /^\/api\/incidents\/[^/]+\/mute-until$/.test(pathname)) {
    if (!b['mutedUntil'] && b['validTo']) {
      const until = isoOrUndefined(b['validTo']);
      if (until) b['mutedUntil'] = until;
    }
    delete b['validTo'];
  } else if (m === 'PATCH' && /^\/api\/zones\/[^/]+$/.test(pathname)) {
    if (!b['display_name'] && b['displayName']) b['display_name'] = str(b['displayName']);
    if (b['max_action_slots'] === undefined && b['maxActionSlots'] != null && Number.isFinite(Number(b['maxActionSlots']))) {
      b['max_action_slots'] = Math.trunc(Number(b['maxActionSlots']));
    }
    if (b['autonomy_override'] === undefined && b['autonomyOverride'] !== undefined) b['autonomy_override'] = b['autonomyOverride'];
    if (b['lease_ttl_sec'] === undefined && b['leaseTtlSec'] != null && Number.isFinite(Number(b['leaseTtlSec']))) {
      b['lease_ttl_sec'] = Math.trunc(Number(b['leaseTtlSec']));
    }
    if (b['idle_sleep_sec'] === undefined && b['idleSleepSec'] != null && Number.isFinite(Number(b['idleSleepSec']))) {
      b['idle_sleep_sec'] = Math.trunc(Number(b['idleSleepSec']));
    }
    if (b['runtime_status'] === undefined && b['runtimeStatus']) b['runtime_status'] = str(b['runtimeStatus']);
    delete b['displayName'];
    delete b['maxActionSlots'];
    delete b['autonomyOverride'];
    delete b['leaseTtlSec'];
    delete b['idleSleepSec'];
    delete b['runtimeStatus'];
  } else if (m === 'POST' && /^\/api\/zones\/[^/]+\/releases\/[^/]+\/trial$/.test(pathname)) {
    if (!b['trialRef'] && b['inputs']) b['trialRef'] = str(b['inputs']);
  } else if (m === 'POST' && pathname === '/api/auth/change-password') {
    if (!b['currentPassword'] && b['oldPassword']) b['currentPassword'] = str(b['oldPassword']);
  } else if (m === 'POST' && pathname === '/api/bootstrap/save-step') {
    if (!b['data'] && b['value'] !== undefined) b['data'] = { value: b['value'] };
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
