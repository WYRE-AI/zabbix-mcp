import { describe, expect, it } from 'vitest';
import { normalizeBaseUrl } from '../base-url.js';
import { UnsafeBaseUrlError } from '../types.js';

describe('normalizeBaseUrl', () => {
  it('accepts a frontend URL and strips trailing slashes and case', () => {
    expect(normalizeBaseUrl('https://Zabbix.Contoso-Test.net/')).toBe('https://zabbix.contoso-test.net');
  });

  it('keeps a context path and port', () => {
    expect(normalizeBaseUrl('https://monitor.contoso-test.net:8443/zabbix/')).toBe('https://monitor.contoso-test.net:8443/zabbix');
  });

  it('accepts a URL that already points at api_jsonrpc.php and drops the suffix', () => {
    expect(normalizeBaseUrl('https://monitor.contoso-test.net/zabbix/api_jsonrpc.php')).toBe('https://monitor.contoso-test.net/zabbix');
    expect(normalizeBaseUrl('https://monitor.contoso-test.net/api_jsonrpc.php')).toBe('https://monitor.contoso-test.net');
  });

  it.each([
    ['', 'empty'],
    ['zabbix.contoso-test.net', 'not absolute'],
    ['http://zabbix.contoso-test.net', 'plain http'],
    ['ftp://zabbix.contoso-test.net', 'other scheme'],
    ['https://user:pass@zabbix.contoso-test.net', 'embedded creds'],
    ['https://zabbix.contoso-test.net/?x=1', 'query'],
    ['https://zabbix.contoso-test.net/#frag', 'fragment'],
    ['https://zabbix.contoso-test.net/a/../b', 'dot segments'],
    ['https://zabbix.contoso-test.net/a/%2e%2e/b', 'encoded dot segments'],
    ['https://zabbix.contoso-test.net/a%2fb', 'encoded slash'],
    ['https://zabbix.contoso-test.net/a%5cb', 'encoded backslash'],
    ['https://zabbix.contoso-test.net/a b', 'space'],
  ])('rejects %s (%s)', (value) => {
    expect(() => normalizeBaseUrl(value)).toThrow(UnsafeBaseUrlError);
  });

  it.each([
    'https://zabbix.example.com',
    'https://example.com/zabbix',
    'https://your-zabbix.contoso-test.net',
    'https://zabbix.yourcompany.com',
    'https://{customer-zabbix-frontend}/zabbix',
  ])('rejects placeholder %s', (value) => {
    expect(() => normalizeBaseUrl(value)).toThrow(/placeholder|valid absolute URL/);
  });

  it.each([
    'https://127.0.0.1',
    'https://10.1.2.3',
    'https://169.254.169.254',
    'https://192.168.1.10',
    'https://172.20.0.5',
    'https://100.64.0.1',
    'https://[::1]',
    'https://[fd00::1]',
    'https://[::ffff:10.0.0.1]',
    'https://[64:ff9b::a9fe:a9fe]',
    'https://localhost',
    'https://zabbix.local',
    'https://metadata.google.internal',
  ])('rejects private/reserved host %s by default', (value) => {
    expect(() => normalizeBaseUrl(value)).toThrow(UnsafeBaseUrlError);
  });

  it('allows private hosts and http only with allowPrivate', () => {
    expect(normalizeBaseUrl('http://127.0.0.1:9999/zabbix', { allowPrivate: true })).toBe('http://127.0.0.1:9999/zabbix');
  });

  it('still rejects placeholders with allowPrivate', () => {
    expect(() => normalizeBaseUrl('https://zabbix.example.com', { allowPrivate: true })).toThrow(/placeholder/);
  });
});
