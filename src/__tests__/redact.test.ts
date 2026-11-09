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
});
