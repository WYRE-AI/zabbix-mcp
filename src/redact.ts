/**
 * Output hygiene for anything returned to the model or written to logs.
 * Order matters: redact first, then truncate, so a secret straddling the
 * truncation boundary can never survive as a partial prefix.
 *
 * Zabbix objects can carry secrets in plain fields: SNMP `community`,
 * `authpassphrase`/`privpassphrase` in interface details, `ipmi_password`,
 * `tls_psk`, web scenario `http_password`/`ssl_key_password`, and
 * name/value pairs such as an `Authorization` scenario header. String values
 * under those keys are replaced; numbers and booleans (status flags) are kept.
 */

export const REDACTED = '[REDACTED]';

/** Normalized (lower-case, no `_`/`-`) key fragments whose string values are secrets. */
const SENSITIVE_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'token',
  'apikey',
  'authorization',
  'cookie',
  'community',
  'psk',
  'privatekey',
  'sessionid',
  'credential',
];

const SENSITIVE_EXACT_KEYS = new Set(['auth']);

function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[_-]/g, '');
  return SENSITIVE_EXACT_KEYS.has(k) || SENSITIVE_KEY_FRAGMENTS.some((f) => k.includes(f));
}

/** Recursively replaces string values under sensitive keys. Returns a new value; the input is not mutated. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 64) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    // { name: "Authorization", value: "..." } pairs (web scenario headers/variables).
    const pairName = typeof obj.name === 'string' ? obj.name : undefined;
    const redactPairValue = pairName !== undefined && isSensitiveKey(pairName) && typeof obj.value === 'string' && obj.value.length > 0;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(obj)) {
      if (redactPairValue && key === 'value') out[key] = REDACTED;
      else out[key] = isSensitiveKey(key) && typeof v === 'string' && v.length > 0 ? REDACTED : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

const TEXT_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /"auth"\s*:\s*"[^"]*"/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

/** Pattern-based redaction plus exact removal of any secrets known for this request. */
export function redactText(text: string, knownSecrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    const s = secret?.trim();
    if (s && s.length >= 4) out = out.split(s).join(REDACTED);
  }
  for (const pattern of TEXT_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[truncated: ${omitted} more characters omitted. Narrow the query with filters, output fields, limit, or a shorter time range.]`;
}

/** Serializes, redacts, then truncates. The single exit path for tool output. */
export function renderSafe(value: unknown, maxChars: number, knownSecrets: readonly (string | undefined)[] = []): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(redactValue(value)) ?? 'null');
  return truncate(redactText(text, knownSecrets), maxChars);
}
