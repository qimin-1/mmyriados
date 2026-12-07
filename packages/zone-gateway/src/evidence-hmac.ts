import crypto from 'node:crypto';

export interface InspectionEvidencePayload {
  readonly taskId: string;
  readonly reviewerAgentId: string;
  readonly zoneId: string;
  readonly stepSeq: number;
  readonly ts?: number;
}

export interface SignedInspectionEvidence {
  readonly evidenceRef: string;
  readonly ts: number;
  readonly hmac: string;
  readonly canonicalInput: string;
}

export interface EvidenceVerifyResult {
  readonly valid: boolean;
  readonly ts?: number;
  readonly reason?: string;
}

const EVIDENCE_TOKEN_RE = /^evid_(\d+)_([0-9a-f]{64})$/;

function buildCanonicalEvidenceString(
  taskId: string,
  reviewerAgentId: string,
  zoneId: string,
  stepSeq: number,
  ts: number,
): string {
  return `${taskId}|${reviewerAgentId}|${zoneId}|${stepSeq}|${ts}`;
}

/**
 * Signs an inspection probe receipt: "evid_<ts>_<hmac_sha256>"
 * bound to taskId|reviewerAgentId|zoneId|stepSeq|ts.
 */
export function signInspectionEvidence(
  secret: string,
  payload: InspectionEvidencePayload,
): SignedInspectionEvidence {
  if (!secret || secret.length < 16) {
    throw new Error('HMAC secret must be at least 16 characters');
  }
  const ts = payload.ts ?? Date.now();
  const canonicalInput = buildCanonicalEvidenceString(
    payload.taskId,
    payload.reviewerAgentId,
    payload.zoneId,
    payload.stepSeq,
    ts,
  );
  const hmac = crypto.createHmac('sha256', secret).update(canonicalInput, 'utf8').digest('hex');
  return {
    evidenceRef: `evid_${ts}_${hmac}`,
    ts,
    hmac,
    canonicalInput,
  };
}

/**
 * Verifies an inspection evidence token in constant time against expected binding fields.
 */
export function verifyInspectionEvidence(
  secret: string,
  token: string,
  expected: Omit<InspectionEvidencePayload, 'ts'>,
): EvidenceVerifyResult {
  if (!secret || secret.length < 16) {
    return { valid: false, reason: 'INVALID_SECRET' };
  }
  const match = EVIDENCE_TOKEN_RE.exec(token);
  if (!match) {
    return { valid: false, reason: 'INVALID_TOKEN_FORMAT' };
  }

  const ts = Number(match[1]);
  const actualHex = match[2]!;
  if (!Number.isSafeInteger(ts) || ts < 0) {
    return { valid: false, reason: 'INVALID_TIMESTAMP' };
  }

  const canonical = buildCanonicalEvidenceString(
    expected.taskId,
    expected.reviewerAgentId,
    expected.zoneId,
    expected.stepSeq,
    ts,
  );
  const expectedHex = crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');

  const actualBuf = Buffer.from(actualHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: 'HMAC_MISMATCH' };
  }

  return { valid: true, ts };
}
