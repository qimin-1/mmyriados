/**
 * Permission self-check on the files that hold credentials.
 *
 * Measured on the deployment: `data/vault.enc` was `0660 root:town-worker`, so every
 * process in the `town-worker` group — including the parent of every zone sandbox —
 * could read the encrypted vault and take it away to attack offline. `.env` was `0640`,
 * which is defensible (the systemd unit's `EnvironmentFile` needs it) but worth
 * reporting.
 *
 * The check never fails startup. A server that refuses to boot because a mode is wrong
 * is a worse outcome than a server that boots and says so: the mode can be fixed live,
 * and the alert reaches the console. What it must not do is stay silent.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface PermissionFinding {
  readonly path: string;
  readonly mode: number;
  readonly expected: number;
  readonly problem: 'TOO_PERMISSIVE';
}

/** The vault is read by the server alone, so group read is one bit too many. */
const VAULT_EXPECTED_MODE = 0o600;
/** `.env` is read by systemd before the process starts; group read is required there. */
const ENV_EXPECTED_MODE = 0o640;

/**
 * Describes every credential file whose mode is broader than it should be.
 *
 * Returns the findings rather than throwing so the caller decides how loud to be. A file
 * that does not exist is not a finding: on a first run the vault is created later.
 */
export function checkCredentialPermissions(input: {
  readonly vaultPath: string;
  readonly envPath: string;
}): PermissionFinding[] {
  const findings: PermissionFinding[] = [];

  for (const [file, expected] of [
    [input.vaultPath, VAULT_EXPECTED_MODE],
    [input.envPath, ENV_EXPECTED_MODE],
  ] as const) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const mode = stat.mode & 0o777;
    /*
     * "Other" must be zero for both files — any read by a process outside the owner and
     * group is a leak regardless of the group bits. Above that, a group-writable vault
     * would let the sandbox's parent rewrite it, so `expected` is the ceiling.
     */
    if ((mode & 0o007) !== 0 || mode > expected) {
      findings.push({ path: file, mode, expected, problem: 'TOO_PERMISSIVE' });
    }
  }

  return findings;
}

/** A one-line, octal-mode description for an alert. */
export function describePermissionFinding(finding: PermissionFinding): string {
  const actual = finding.mode.toString(8).padStart(4, '0');
  const want = finding.expected.toString(8).padStart(4, '0');
  return `${finding.path} is ${actual}, expected ${want}`;
}

/**
 * The fix for a finding, as a shell-command fragment an operator can paste.
 *
 * Printed rather than applied: chmod is not reversible from inside the process, and the
 * running server is not necessarily the owner.
 */
export function suggestPermissionFix(finding: PermissionFinding): string {
  const want = finding.expected.toString(8).padStart(4, '0');
  return `chmod ${want} '${finding.path}'`;
}

/**
 * Reports every wrong mode through the alert channel, once each, at startup.
 *
 * Takes the context rather than three arguments so the call site is one line: the
 * entrypoint is at its 800-part limit and a four-line call does not fit. A wrong mode
 * must not stop the town from booting — it can be fixed live — but it must not go
 * unnoticed either, which is what had been happening: the vault had been `0660` since it
 * was created and nothing ever looked.
 */
export function reportCredentialPermissions(ctx: {
  readonly vaultCipher: { readonly vaultFilePath: string };
  readonly wsHub: { publishAlert(kind: string, body: { reason: string }): void };
}): PermissionFinding[] {
  const findings = checkCredentialPermissions({
    vaultPath: ctx.vaultCipher.vaultFilePath,
    envPath: path.resolve(process.env['TOWN_ENV_FILE'] ?? '.env'),
  });
  for (const finding of findings) {
    const reason = 'credential file permission: ' + describePermissionFinding(finding) + ' (' + suggestPermissionFix(finding) + ')';
    // Written to the journal as well: the WS alert needs someone watching the console,
    // and the whole point is that this was invisible for as long as the file existed.
    console.warn('[credential-permission] ' + reason);
    ctx.wsHub.publishAlert('TOAST_WARNING', { reason });
  }
  return findings;
}
