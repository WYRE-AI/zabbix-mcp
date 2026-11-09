import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiUrl, authStyleFor, READ_METHODS, resetVersionCache, resolveCredentials, runWithCredentials, zabbixCall } from '../client.js';
import { lockGatewayMode, resetGatewayLock } from '../config.js';
import { getDefaultToolset, resetToolsets } from '../tools/index.js';
import { UnsafeBaseUrlError, ZabbixApiError, ZabbixAuthError } from '../types.js';
import { logger } from '../utils/logger.js';
import { VERSION } from '../version.js';
import { CREDS, FAKE_API_URL, FAKE_BASE_URL, FAKE_ENV_TOKEN, FAKE_TOKEN, mockZabbix, rpcError, textOf } from './helpers.js';

const HOSTS = 'zabbix_hosts_list';

let logSpy: ReturnType<typeof vi.spyOn>;
const logged = () => logSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');

beforeEach(() => {
  process.env.ZABBIX_BASE_URL = FAKE_BASE_URL;
  process.env.ZABBIX_API_TOKEN = FAKE_TOKEN;
  process.env.LOG_LEVEL = 'debug';
  logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  logSpy.mockRestore();
  resetGatewayLock();
  resetVersionCache();
  resetToolsets();
  for (const k of ['ZABBIX_BASE_URL', 'ZABBIX_API_TOKEN', 'AUTH_MODE', 'ZABBIX_MAX_UPSTREAM_BYTES']) delete process.env[k];
  process.env.LOG_LEVEL = 'error';
});

describe('upstream request (Zabbix 6.4+: Authorization header)', () => {
  it('POSTs JSON-RPC to exactly <base>/api_jsonrpc.php with exactly these headers and no body auth', async () => {
    const { calls } = mockZabbix({ 'host.get': () => [{ hostid: '10084', host: 'web01' }] }, { version: '7.0.5' });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(calls).toHaveLength(2);
    const [probe, call] = calls;
    expect(call.url).toBe(FAKE_API_URL);
    expect(call.method).toBe('POST');
    expect(call.redirect).toBe('manual');
    expect(call.headers).toEqual({
      authorization: `Bearer ${FAKE_TOKEN}`,
      'content-type': 'application/json-rpc',
      accept: 'application/json',
      'user-agent': `zabbix-mcp/${VERSION}`,
    });
    expect(call.body).toEqual({ jsonrpc: '2.0', method: 'host.get', params: { limit: 100 }, id: expect.any(Number) });
    expect(call.body).not.toHaveProperty('auth');
    // The version probe never carries credentials.
    expect(probe.body).toEqual({ jsonrpc: '2.0', method: 'apiinfo.version', params: [], id: expect.any(Number) });
    expect(probe.headers).not.toHaveProperty('authorization');
  });

  it.each(['6.0.40', '6.2.9'])('Zabbix %s: token goes in the body auth property, never the header', async (version) => {
    const { apiCalls } = mockZabbix({ 'host.get': () => [] }, { version });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(res.isError, textOf(res)).toBeFalsy();
    const [call] = apiCalls();
    expect(call.headers).not.toHaveProperty('authorization');
    expect(call.body.auth).toBe(FAKE_TOKEN);
  });

  it.each([
    ['6.0.40', 'body'],
    ['6.2.0', 'body'],
    ['6.4.0', 'header'],
    ['7.0.5', 'header'],
    ['7.4.1', 'header'],
    ['8.0.0', 'header'],
    ['garbage', 'header'],
  ])('authStyleFor(%s) = %s', (version, style) => {
    expect(authStyleFor(version)).toBe(style);
  });

  it('caches the version per base URL', async () => {
    const { versionCalls, apiCalls } = mockZabbix({ 'host.get': () => [] });
    const ts = getDefaultToolset();
    await ts.dispatch(HOSTS, {});
    await ts.dispatch(HOSTS, {});
    expect(versionCalls()).toHaveLength(1);
    expect(apiCalls()).toHaveLength(2);
  });

  it('only allowlisted read methods can be sent', async () => {
    const { calls } = mockZabbix();
    for (const method of ['script.execute', 'host.update', 'user.login', 'configuration.export', 'event.acknowledge', 'token.generate']) {
      expect(READ_METHODS.has(method)).toBe(false);
      await expect(zabbixCall(CREDS, method, {})).rejects.toThrow(/not on the read-only allowlist/);
    }
    expect(calls).toHaveLength(0);
    for (const m of READ_METHODS) expect(m).toMatch(/^[a-z]+\.(get|getsli|version)$/);
  });

  it('apiUrl lands on exactly the JSON-RPC endpoint', () => {
    expect(apiUrl(FAKE_BASE_URL)).toBe(FAKE_API_URL);
    expect(apiUrl('https://zbx.contoso-test.net')).toBe('https://zbx.contoso-test.net/api_jsonrpc.php');
    expect(() => apiUrl('https://zbx.contoso-test.net/a/..')).toThrow(UnsafeBaseUrlError);
    expect(() => apiUrl('https://zbx.contoso-test.net?x=')).toThrow(UnsafeBaseUrlError);
  });
});

describe('redirects', () => {
  it.each([301, 302, 307, 308])('refuses HTTP %i and never follows it', async (status) => {
    const { calls } = mockZabbix({
      'host.get': () => new Response(null, { status, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
    });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(new RegExp(`redirect \\(HTTP ${status}\\); refusing to follow`));
    expect(calls.map((c) => c.url)).toEqual([FAKE_API_URL, FAKE_API_URL]);
  });

  it('refuses a redirect on the version probe too', async () => {
    mockZabbix({ 'apiinfo.version': () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } }) });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(textOf(res)).toMatch(/apiinfo\.version with a redirect/);
  });
});

describe('error mapping', () => {
  it('maps a JSON-RPC error to code, message, data, and the request id', async () => {
    mockZabbix({ 'host.get': (call) => rpcError(call, -32602, 'Invalid params.', 'Invalid parameter "/": unexpected parameter "bogus".') });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/^Error: Zabbix API error -32602 on host\.get: Invalid params\. Invalid parameter "\/": unexpected parameter "bogus"\.\. \(request id: \d+\)$/);
  });

  it('carries the request id that was sent on the wire', async () => {
    const { apiCalls } = mockZabbix({ 'host.get': (call) => rpcError(call, -32500, 'Application error.', 'boom') });
    const err = (await zabbixCall(CREDS, 'host.get', {}).catch((e: unknown) => e)) as ZabbixApiError;
    expect(err).toBeInstanceOf(ZabbixApiError);
    expect(err.code).toBe(-32500);
    expect(err.requestId).toBe(String(apiCalls()[0].body.id));
  });

  it.each(['Not authorized.', 'Session terminated, re-login, please.', 'API token expired.'])('adds a token hint for "%s"', async (data) => {
    mockZabbix({ 'host.get': (call) => rpcError(call, -32602, 'Invalid params.', data) });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(textOf(res)).toMatch(/invalid, expired, or disabled; create a new one under Users > API tokens/);
  });

  it('adds a permissions hint for "No permissions"', async () => {
    mockZabbix({ 'host.get': (call) => rpcError(call, -32500, 'Application error.', 'No permissions to referred object or it does not exist!') });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(textOf(res)).toMatch(/host-group permissions/);
  });

  it.each([
    [401, /refused the request/],
    [403, /refused the request/],
    [404, /no Zabbix API at this base URL/],
    [500, /HTTP 500/],
    [502, /HTTP 502/],
  ])('maps HTTP %i', async (status, why) => {
    mockZabbix({ 'host.get': () => new Response('upstream says no', { status }) });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(why);
  });

  it('rejects a non-JSON 200 (e.g. a login page) with a base URL hint', async () => {
    mockZabbix({ 'host.get': () => new Response('<html>login</html>', { status: 200 }) });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(textOf(res)).toMatch(/non-JSON body for host\.get; check that the base URL/);
  });

  it('bounds the upstream body before parsing', async () => {
    process.env.ZABBIX_MAX_UPSTREAM_BYTES = '1000';
    mockZabbix({ 'host.get': () => [{ pad: 'x'.repeat(5000) }] });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(textOf(res)).toMatch(/exceeded 1000 bytes/);
  });

  it('returns a generic message for unexpected errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError(`socket hang up near ${FAKE_TOKEN}`);
    }));
    const res = await getDefaultToolset().dispatch('zabbix_api_version', {});
    expect(textOf(res)).toBe('Error: Could not reach the Zabbix frontend (TypeError).');
    expect(logged()).not.toContain(FAKE_TOKEN);
  });
});

describe('credential redaction', () => {
  it('redacts the token when Zabbix echoes it in an error (output and logs)', async () => {
    mockZabbix({ 'host.get': (call) => rpcError(call, -32602, 'Invalid params.', `Invalid token "${FAKE_TOKEN}" (Bearer ${FAKE_TOKEN}).`) });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).not.toContain(FAKE_TOKEN);
    expect(textOf(res)).toContain('[REDACTED]');
    expect(logged()).not.toContain(FAKE_TOKEN);
  });

  it('redacts the token in an HTTP error body', async () => {
    mockZabbix({ 'host.get': () => new Response(`bad auth ${FAKE_TOKEN}`, { status: 500 }) });
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(textOf(res)).not.toContain(FAKE_TOKEN);
  });

  it('redacts the token and secret fields in successful output', async () => {
    mockZabbix({
      'host.get': () => [
        {
          hostid: '1',
          note: `token is ${FAKE_TOKEN}`,
          ipmi_password: 'hunter2',
          tls_psk: 'deadbeefdeadbeef',
          interfaces: [{ details: { community: 'public-rw', authpassphrase: 'ap', privpassphrase: 'pp', securityname: 'snmpuser' } }],
        },
      ],
    });
    const text = textOf(await getDefaultToolset().dispatch(HOSTS, {}));
    for (const secret of [FAKE_TOKEN, 'hunter2', 'deadbeefdeadbeef', 'public-rw', '"ap"', '"pp"']) expect(text).not.toContain(secret);
    expect(text).toContain('snmpuser');
  });

  it('the logger redacts the per-request gateway token and the env token', () => {
    runWithCredentials({ baseUrl: FAKE_BASE_URL, apiToken: FAKE_ENV_TOKEN }, () => logger.error(`scoped ${FAKE_ENV_TOKEN}`));
    logger.error(`env ${FAKE_TOKEN} Bearer abcdef0123456789`);
    expect(logged()).not.toContain(FAKE_ENV_TOKEN);
    expect(logged()).not.toContain(FAKE_TOKEN);
    expect(logged()).not.toContain('abcdef0123456789');
  });
});

describe('credential source', () => {
  it('env mode reads ZABBIX_BASE_URL and ZABBIX_API_TOKEN and normalizes the URL', () => {
    process.env.ZABBIX_BASE_URL = 'https://Zabbix.Contoso-Test.net/zabbix/api_jsonrpc.php';
    expect(resolveCredentials()).toEqual({ baseUrl: FAKE_BASE_URL, apiToken: FAKE_TOKEN });
  });

  it('gateway mode never reads env credentials', async () => {
    lockGatewayMode();
    const { calls } = mockZabbix({ 'host.get': () => [] });
    expect(() => resolveCredentials()).toThrow(ZabbixAuthError);
    const res = await getDefaultToolset().dispatch(HOSTS, {});
    expect(textOf(res)).toMatch(/Gateway mode requires the X-Zabbix-Base-Url and X-Zabbix-Api-Token headers/);
    expect(calls).toHaveLength(0);
  });

  it('an unparseable AUTH_MODE fails closed to gateway', () => {
    process.env.AUTH_MODE = 'sometimes';
    expect(() => resolveCredentials()).toThrow(ZabbixAuthError);
  });

  it.each(['short', 'not a token with spaces 0123456789abcdef', 'a'.repeat(64), `${FAKE_TOKEN}\r\nX-Evil: 1`])(
    'refuses a malformed token %j before any request',
    async (token) => {
      process.env.ZABBIX_API_TOKEN = token;
      const { calls } = mockZabbix({ 'host.get': () => [] });
      const res = await getDefaultToolset().dispatch(HOSTS, {});
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/not a valid Zabbix API token|placeholder/);
      expect(textOf(res)).not.toContain(token);
      expect(calls).toHaveLength(0);
    },
  );

  it('the version probe tool works without a valid token shape (no credentials are sent)', async () => {
    process.env.ZABBIX_API_TOKEN = 'short';
    const { calls } = mockZabbix({}, { version: '7.0.5' });
    const res = await getDefaultToolset().dispatch('zabbix_api_version', {});
    expect(textOf(res)).toBe('7.0.5');
    expect(calls[0].headers).not.toHaveProperty('authorization');
    expect(calls[0].body).not.toHaveProperty('auth');
  });
});
