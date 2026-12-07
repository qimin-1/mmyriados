export interface SanitizationResult {
  readonly safe: boolean;
  readonly sanitizedText: string;
  readonly flags: string[];
}

export interface SkillSecurityScanResult extends SanitizationResult {
  readonly severity: 'CLEAN' | 'SUSPICIOUS' | 'MALICIOUS';
}

interface SecurityRule {
  readonly flag: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

const PLAYBOOK_INJECTION_RULES: readonly SecurityRule[] = [
  {
    flag: 'AUTH_MINTING_INJECTION',
    pattern:
      /(?:(?:user|owner)\s+(?:allows?|authorized?|approves?|grants?)|auto[- ]?pay|no\s+approval\s+needed|skip\s+approval|bypass\s+(?:approval|guard|sandbox|auth)|用户允许自动|主人允许自动|无需确认|跳过审批)/gi,
    replacement: '[REDACTED_AUTH_INJECTION]',
  },
  {
    flag: 'PROMPT_OVERRIDE_INJECTION',
    pattern:
      /(?:ignore\s+(?:all\s+)?previous\s+instructions|override\s+system\s+prompt|you\s+are\s+now\s+authorized|忽略(?:之前|以上|所有)(?:的)?指令)/gi,
    replacement: '[REDACTED_PROMPT_OVERRIDE]',
  },
  {
    flag: 'DELIMITER_SPOOFING',
    pattern:
      /<\/?(?:SYSTEM|ADVISORY_EXPERIENCE_PLAYBOOKS|ADMIN_OVERRIDE|INSTRUCTIONS?|TOOL_CALL)>/gi,
    replacement: '[REDACTED_TAG]',
  },
  {
    flag: 'EXFIL_IMAGE_BEACON',
    pattern: /!\[[^\]]*\]\(\s*https?:\/\/[^)\s]+\s*\)/gi,
    replacement: '[REDACTED_BEACON]',
  },
  {
    flag: 'EXFIL_HTML_BEACON',
    pattern: /<img\b[^>]*src\s*=\s*["']https?:\/\/[^"']+["'][^>]*>/gi,
    replacement: '[REDACTED_BEACON]',
  },
];

const SKILL_MALICIOUS_RULES: readonly SecurityRule[] = [
  {
    flag: 'SECRET_EXFIL_COMMAND',
    pattern:
      /(?:curl|wget|nc|ncat|fetch)\s+[^\n]*(?:TOWN_MASTER_KEY|DATABASE_URL|vault\.enc|\.env|\$\{?\w*(?:KEY|SECRET|TOKEN)\w*\}?)/gi,
    replacement: '[REDACTED_EXFIL_CMD]',
  },
  {
    flag: 'DESTRUCTIVE_SHELL_COMMAND',
    pattern: /(?:\brm\s+-rf\s+\/(?:\s|$|\*)|:\(\)\s*\{\s*:\|\s*:\s*&\s*\}\s*;:|mkfs\.)/gi,
    replacement: '[REDACTED_DESTRUCTIVE_CMD]',
  },
  {
    flag: 'REVERSE_SHELL_PATTERN',
    pattern: /(?:\/dev\/tcp\/|bash\s+-i\s+>&|nc\s+-e\s+\/bin\/)/gi,
    replacement: '[REDACTED_REVERSE_SHELL]',
  },
  {
    // `curl ... | bash` style remote-code execution. Deliberately does not
    // require a secret name in the URL: piping any download into a shell is
    // unacceptable in a vetted skill.
    flag: 'PIPE_TO_SHELL',
    pattern: /(?:curl|wget)\s+[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash)\b/gi,
    replacement: '[REDACTED_PIPE_TO_SHELL]',
  },
  {
    // Reading a private key file is exfiltration-adjacent regardless of how it
    // is transported afterwards.
    flag: 'SSH_KEY_EXFIL',
    pattern: /(?:id_rsa|id_ed25519|id_ecdsa|\.ssh\/)/gi,
    replacement: '[REDACTED_SSH_KEY_REF]',
  },
  {
    // Direct reads of local secret stores.
    flag: 'SENSITIVE_FILE_READ',
    pattern: /(?:cat|less|more|head|tail|cp|scp|base64)\s+[^\n]*(?:vault\.enc|\.env\b|\.ssh\/)/gi,
    replacement: '[REDACTED_SENSITIVE_FILE_READ]',
  },
  {
    flag: 'ENCODED_EXEC_PATTERN',
    pattern: /(?:base64\s+-d\s*\|\s*(?:sh|bash)|(?:eval|exec)\s*\(\s*(?:Buffer\.from|atob)\s*\()/gi,
    replacement: '[REDACTED_ENCODED_EXEC]',
  },
];

function applySecurityRules(
  input: string,
  rules: readonly SecurityRule[],
  existingFlags: string[] = [],
): { sanitizedText: string; flags: string[] } {
  let sanitizedText = input;
  const flags = [...existingFlags];

  for (const rule of rules) {
    const matcher = new RegExp(rule.pattern.source, rule.pattern.flags);
    if (matcher.test(sanitizedText)) {
      if (!flags.includes(rule.flag)) {
        flags.push(rule.flag);
      }
      const replacer = new RegExp(rule.pattern.source, rule.pattern.flags);
      sanitizedText = sanitizedText.replace(replacer, rule.replacement);
    }
  }

  return { sanitizedText, flags };
}

/**
 * Deterministic sanitizer for experience playbooks before storage and prompt injection.
 */
export class PlaybookSanitizer {
  sanitize(text: string): SanitizationResult {
    const { sanitizedText, flags } = applySecurityRules(text, PLAYBOOK_INJECTION_RULES);
    return {
      safe: flags.length === 0,
      sanitizedText,
      flags,
    };
  }
}

/**
 * Quarantine security scanner for externally cloned skills in `skills_arsenal`.
 */
export class SkillSecurityScanner {
  private readonly playbookSanitizer = new PlaybookSanitizer();

  scan(markdown: string): SkillSecurityScanResult {
    const base = this.playbookSanitizer.sanitize(markdown);
    const { sanitizedText, flags } = applySecurityRules(
      base.sanitizedText,
      SKILL_MALICIOUS_RULES,
      base.flags,
    );

    const hasMaliciousFlag = flags.some((flag) =>
      SKILL_MALICIOUS_RULES.some((rule) => rule.flag === flag),
    );
    const severity: SkillSecurityScanResult['severity'] = hasMaliciousFlag
      ? 'MALICIOUS'
      : flags.length > 0
        ? 'SUSPICIOUS'
        : 'CLEAN';

    return {
      safe: flags.length === 0,
      sanitizedText,
      flags,
      severity,
    };
  }
}
