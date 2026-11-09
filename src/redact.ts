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

const DOT = 0x2e;

/** Base64url characters plus ".": [A-Za-z0-9_.-]. */
function isTokenChar(c: number): boolean {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x2d || c === DOT;
}

/** Index of the first "eyJ" inside text[from, to), or -1. Never looks past `to`. */
function findEyJ(text: string, from: number, to: number): number {
  for (let i = from; i + 3 <= to; i++) {
    if (text.charCodeAt(i) === 0x65 && text.charCodeAt(i + 1) === 0x79 && text.charCodeAt(i + 2) === 0x4a) return i;
  }
  return -1;
}

/**
 * Redacts JWT-shaped tokens: three consecutive dot-separated segments of
 * [A-Za-z0-9_-], each at least 8 characters, the first counted from an "eyJ".
 * No word boundary is needed, so a token glued to other text still matches
 * (the text before its "eyJ" is kept), and a JWT whose "eyJ" sits inside the
 * previous JWT's last segment extends that redaction instead of leaking its
 * payload and signature.
 *
 * O(n): each maximal run of [A-Za-z0-9_.-] is scanned once to record its
 * segment bounds, then each segment is searched for "eyJ" at most once, only
 * within itself. The regex this replaces (eyJ[...]{8,}\.[...]{8,}\.[...]{8,})
 * retried from every "eyJ" of a long run, which is quadratic on text a
 * monitored host controls (item values, event names, alert messages).
 */
function redactJwts(text: string): string {
  const out: string[] = [];
  let copied = 0; // text[0, copied) is already in `out`
  let i = 0;
  while (i < text.length) {
    if (!isTokenChar(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const starts: number[] = [];
    const ends: number[] = [];
    let start = i;
    for (; i < text.length && isTokenChar(text.charCodeAt(i)); i++) {
      if (text.charCodeAt(i) === DOT) {
        starts.push(start);
        ends.push(i);
        start = i + 1;
      }
    }
    starts.push(start);
    ends.push(i);
    for (let k = 0; k + 2 < starts.length; k++) {
      if (ends[k + 1] - starts[k + 1] < 8 || ends[k + 2] - starts[k + 2] < 8) continue;
      const at = findEyJ(text, starts[k], ends[k]);
      if (at < 0 || ends[k] - at < 11) continue;
      if (at >= copied) out.push(text.slice(copied, at), REDACTED);
      copied = ends[k + 2]; // when at < copied this extends the previous redaction
    }
  }
  out.push(text.slice(copied));
  return out.join('');
}

/**
 * Linear-time patterns: each starts at a literal and its repeats are over
 * disjoint character classes, so a failed attempt backtracks at most once
 * over its own span.
 */
const TEXT_PATTERNS: RegExp[] = [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, /"auth"\s*:\s*"[^"]*"/g];

/** Pattern-based redaction plus exact removal of any secrets known for this request. */
export function redactText(text: string, knownSecrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    const s = secret?.trim();
    if (s && s.length >= 4) out = out.split(s).join(REDACTED);
  }
  for (const pattern of TEXT_PATTERNS) out = out.replace(pattern, REDACTED);
  return redactJwts(out);
}

/** Cuts at maxChars (never inside a surrogate pair) and says how much was dropped. */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const lastCode = text.charCodeAt(maxChars - 1);
  const cut = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars;
  const omitted = text.length - cut;
  return `${text.slice(0, cut)}\n\n[truncated: ${omitted} more characters omitted. Narrow the query with filters, output fields, limit, or a shorter time range.]`;
}

/** Serializes, redacts, then truncates. The single exit path for tool output. */
export function renderSafe(value: unknown, maxChars: number, knownSecrets: readonly (string | undefined)[] = []): string {
  const text = typeof value === 'string' ? value : (JSON.stringify(redactValue(value)) ?? 'null');
  return truncate(redactText(text, knownSecrets), maxChars);
}
