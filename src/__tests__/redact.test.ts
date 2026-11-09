import { describe, expect, it } from 'vitest';
import { REDACTED, redactText, redactValue, renderSafe, truncate } from '../redact.js';
import { FAKE_TOKEN } from './helpers.js';

describe('redactValue', () => {
  it('replaces string values under Zabbix secret fields and keeps flags and identifiers', () => {
    const input = {
      hostid: '10084',
      ipmi_password: 'ipmi-pw',
      tls_psk: 'abcdef0123',
      tls_psk_identity: 'psk-id',
      http_password: 'basic-pw',
      ssl_key_password: 'key-pw',
      auth: 'session',
      authtype: 0,
      details: { version: 3, community: '{$SNMP_COMMUNITY}', securityname: 'snmpuser', authpassphrase: 'a', privpassphrase: 'p', bulk: 1 },
    };
    expect(redactValue(input)).toEqual({
      hostid: '10084',
      ipmi_password: REDACTED,
      tls_psk: REDACTED,
      tls_psk_identity: REDACTED,
      http_password: REDACTED,
      ssl_key_password: REDACTED,
      auth: REDACTED,
      authtype: 0,
      details: { version: 3, community: REDACTED, securityname: 'snmpuser', authpassphrase: REDACTED, privpassphrase: REDACTED, bulk: 1 },
    });
  });

  it('redacts the value of sensitive name/value pairs (web scenario headers and variables)', () => {
    const headers = [
      { name: 'Authorization', value: 'Basic dXNlcjpwYXNz' },
      { name: 'X-Api-Token', value: 'tok' },
      { name: 'Accept', value: 'text/html' },
    ];
    expect(redactValue(headers)).toEqual([
      { name: 'Authorization', value: REDACTED },
      { name: 'X-Api-Token', value: REDACTED },
      { name: 'Accept', value: 'text/html' },
    ]);
  });

  it('keeps empty strings and does not mutate the input', () => {
    const input = { password: '', nested: { secret: 's' } };
    expect(redactValue(input)).toEqual({ password: '', nested: { secret: REDACTED } });
    expect(input.nested.secret).toBe('s');
  });
});

describe('redactText', () => {
  it('removes known secrets, bearer tokens, and body auth', () => {
    const out = redactText(`token=${FAKE_TOKEN} Authorization: Bearer abc.def-123 {"auth":"0424bd59b807674191e7d77572075f33"}`, [FAKE_TOKEN]);
    expect(out).not.toContain(FAKE_TOKEN);
    expect(out).not.toContain('abc.def-123');
    expect(out).not.toContain('0424bd59b807674191e7d77572075f33');
  });

  it('ignores very short known secrets so it never shreds normal text', () => {
    expect(redactText('abc', ['ab'])).toBe('abc');
  });
});

describe('renderSafe / truncate', () => {
  it('redacts before truncating so a secret at the boundary cannot leak as a prefix', () => {
    const text = renderSafe({ note: `${'x'.repeat(20)}${FAKE_TOKEN}` }, 40, [FAKE_TOKEN]);
    expect(text).not.toContain(FAKE_TOKEN.slice(0, 10));
  });

  it('marks truncated output with a narrowing hint', () => {
    expect(truncate('a'.repeat(50), 10)).toMatch(/\[truncated: 40 more characters omitted/);
  });

  it('never cuts a surrogate pair in half', () => {
    const out = truncate(`${'a'.repeat(9)}😀tail`, 10);
    expect(out.startsWith(`${'a'.repeat(9)}\n`)).toBe(true);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('a single item larger than the cap still returns a marked text cut, never an empty result', () => {
    const text = renderSafe([{ hostid: '1', description: 'd'.repeat(5000) }], 1000);
    expect(text.startsWith('[{"hostid":"1","description":"ddd')).toBe(true);
    expect(text).toMatch(/\[truncated: \d+ more characters omitted/);
  });
});

describe('JWT redaction', () => {
  const seg = (c: string) => c.repeat(12);
  const jwt = (c = 'a') => `eyJ${seg(c)}.${seg(c)}.${seg(c)}`;

  it('redacts a real JWT, including one glued to preceding text', () => {
    expect(redactText(`token ${jwt()} end`)).toBe(`token ${REDACTED} end`);
    expect(redactText(`x${jwt()}`)).toBe(`x${REDACTED}`);
  });

  it('fully redacts back-to-back and glued JWTs', () => {
    for (const glue of [' ', '.', '', '-', '_']) {
      const out = redactText(`${jwt('a')}${glue}${jwt('d')}`);
      expect(out).not.toContain('aaaaaaaa');
      expect(out).not.toContain('dddddddd');
    }
  });

  it('leaves ordinary text and near misses alone', () => {
    const plain = 'host web-01.example.com is down: eyJ short.segments.here and v1.2.3 build';
    expect(redactText(plain)).toBe(plain);
  });
});

describe('redaction runs in linear time', () => {
  /** Best of three runs, in ms. */
  function time(fn: () => void): number {
    let best = Infinity;
    for (let r = 0; r < 3; r++) {
      const t0 = performance.now();
      fn();
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  }

  const M = 1_000_000;
  const inputs: Record<string, (n: number) => string> = {
    '-eyJ repeated': (n) => '-eyJ'.repeat(n / 4),
    'eyJ repeated': (n) => 'eyJ'.repeat(n / 3),
    'eyJ. repeated': (n) => 'eyJaaaaaaaa.'.repeat(n / 12),
    'chained JWT-shaped tokens': (n) => 'eyJaaaaaaaa.bbbbbbbb.cccccccc.'.repeat(n / 30),
    'dashes only': (n) => '-'.repeat(n),
    'Bearer + whitespace, no token': (n) => `Bearer${' '.repeat(n)}!`,
    'repeated Bearer': (n) => 'Bearer '.repeat(n / 7),
    'unterminated "auth" value': (n) => `"auth":"${'a'.repeat(n)}`,
    'repeated "auth" keys': (n) => '"auth" : '.repeat(n / 9),
  };

  for (const [name, make] of Object.entries(inputs)) {
    it(`${name}: under 500 ms at 4M chars and roughly linear`, () => {
      const small = make(M);
      const large = make(4 * M);
      const tSmall = time(() => renderSafe(small, 60_000));
      const tLarge = time(() => renderSafe(large, 60_000));
      expect(tLarge).toBeLessThan(500);
      expect(tLarge / Math.max(tSmall, 1)).toBeLessThan(8);
    }, 60_000);
  }
});
