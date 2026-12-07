const MIN_REGISTERED_SECRET_LEN = 4;

const COMMON_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /\bsk-(?:proj-|ant-api\d+-|or-v1-)?[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /postgresql:\/\/[^:\s/@]+:[^@\s]+@/gi,
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministic outbound log/stream scrubber replacing registered secrets
 * and common API credential patterns with `***`.
 */
export class SecretScrubber {
  private readonly secrets = new Set<string>();

  registerSecret(value: string): void {
    if (typeof value !== 'string') {
      return;
    }
    const trimmed = value.trim();
    if (trimmed.length >= MIN_REGISTERED_SECRET_LEN) {
      this.secrets.add(trimmed);
    }
  }

  registerSecrets(values: Iterable<string>): void {
    for (const value of values) {
      this.registerSecret(value);
    }
  }

  clear(): void {
    this.secrets.clear();
  }

  scrub(text: string): string {
    if (!text) {
      return text;
    }

    let output = text;

    // Replace longer registered secrets first so substrings do not leave partial leaks.
    const sortedSecrets = [...this.secrets].sort((a, b) => b.length - a.length);
    for (const secret of sortedSecrets) {
      const pattern = new RegExp(escapeRegExp(secret), 'g');
      output = output.replace(pattern, '***');
    }

    for (const pattern of COMMON_SECRET_PATTERNS) {
      output = output.replace(pattern, (match) => {
        if (match.toLowerCase().startsWith('postgresql://')) {
          return 'postgresql://***:***@';
        }
        return '***';
      });
    }

    return output;
  }
}
