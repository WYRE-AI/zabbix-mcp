import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetVersionCache, resolveCredentials } from '../client.js';
import { isGatewayMode, resetGatewayLock } from '../config.js';
import { resolveHttpConfig, s2sSecretProblem, startHttpServer, StartupError, type HttpConfig } from '../http.js';
import { resetToolsets } from '../tools/index.js';
import { FAKE_API_URL, FAKE_BASE_URL, FAKE_ENV_TOKEN, FAKE_S2S_SECRET, FAKE_TOKEN, jsonResponse } from './helpers.js';

const ENV_KEYS = [
  'AUTH_MODE',
  'CONDUIT_S2S_SECRET',
  'MCP_ALLOW_INSECURE_DEV',
  'MCP_HTTP_HOST',
  'MCP_HTTP_PORT',
  'MCP_ALLOWED_HOSTS',
  'ZABBIX_BASE_URL',
  'ZABBIX_API_TOKEN',
  'ZABBIX_ALLOW_PRIVATE_BASE_URL',
  'ZABBIX_TOOL_TIERS',
];
const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const servers: Server[] = [];
const realFetch = globalThis.fetch;
const ENV_BASE_URL = 'https://env-tenant-zabbix.contoso-test.net';

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(async () => {
  vi.unstubAllGlobals();
  resetGatewayLock();
  resetVersionCache();
  resetToolsets();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});
afterAll(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function mint(secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`t=${t}`).digest('hex')}`;
}

async function listen(overrides: Partial<HttpConfig> = {}): Promise<number> {
  const config: HttpConfig = { s2sSecret: FAKE_S2S_SECRET, host: '127.0.0.1', port: 0, authMode: 'gateway', allowedHosts: null, ...overrides };
  const server = await startHttpServer(config);
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

const listTools = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const callProblems = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'zabbix_problems_list', arguments: { limit: 5 } } });

const gatewayHeaders = { 'x-zabbix-base-url': FAKE_BASE_URL, 'x-zabbix-api-token': FAKE_TOKEN };
const signed = () => ({ ...gatewayHeaders, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) });

function post(port: number, body: string, headers: Record<string, string> = {}) {
  return realFetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body,
  });
}

/** Routes loopback traffic to the real fetch (the test server) and Zabbix traffic to a mock. */
function stubZabbixOnly(results: Record<string, unknown> = {}) {
  const upstream: Array<{ url: string; method: string; authorization?: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
      const body = JSON.parse(String(init?.body)) as { method: string; id: number };
      upstream.push({ url, method: body.method, authorization: new Headers(init?.headers).get('authorization') ?? undefined });
      const result = body.method === 'apiinfo.version' ? '7.0.5' : results[body.method];
      if (result === undefined) return new Response('unmatched', { status: 599 });
      return jsonResponse({ jsonrpc: '2.0', result, id: body.id });
    }),
  );
  return upstream;
}

describe('resolveHttpConfig (startup fails closed)', () => {
  it('refuses an empty S2S secret', () => {
    expect(() => resolveHttpConfig({})).toThrow(StartupError);
    expect(() => resolveHttpConfig({ AUTH_MODE: 'gateway', CONDUIT_S2S_SECRET: '   ' })).toThrow(/CONDUIT_S2S_SECRET is empty/);
  });

  it.each([
    ['changeme', /placeholder/],
    ['replace-with-a-real-secret-0123456789abcdef', /placeholder/],
    ['short-but-random-Xy7', /shorter than 32/],
    ['a'.repeat(64), /repeated/],
    ['abcd'.repeat(10), /repeated/],
    ['0101010101010101010101010101010101', /repeated|distinct/],
  ])('refuses weak secret %j', (secret, why) => {
    expect(s2sSecretProblem(secret)).toMatch(why);
    expect(() => resolveHttpConfig({ CONDUIT_S2S_SECRET: secret, AUTH_MODE: 'gateway' })).toThrow(StartupError);
  });

  it('accepts a strong secret and defaults to 127.0.0.1', () => {
    const c = resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'gateway' });
    expect(c).toMatchObject({ host: '127.0.0.1', port: 8080, authMode: 'gateway', allowedHosts: null });
  });

  it('insecure dev mode always binds loopback, and still refuses a placeholder secret', () => {
    expect(resolveHttpConfig({ MCP_ALLOW_INSECURE_DEV: '1', MCP_HTTP_HOST: '0.0.0.0', AUTH_MODE: 'gateway' })).toMatchObject({ host: '127.0.0.1', s2sSecret: '' });
    expect(() => resolveHttpConfig({ MCP_ALLOW_INSECURE_DEV: '1', CONDUIT_S2S_SECRET: 'changeme' })).toThrow(StartupError);
  });

  it('env mode refuses missing, placeholder, or unusable Zabbix config', () => {
    const base = { CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'env' };
    expect(() => resolveHttpConfig(base)).toThrow(/requires ZABBIX_BASE_URL, ZABBIX_API_TOKEN/);
    expect(() => resolveHttpConfig({ ...base, ZABBIX_BASE_URL: 'https://zabbix.example.com', ZABBIX_API_TOKEN: FAKE_TOKEN })).toThrow(/placeholder/);
    expect(() => resolveHttpConfig({ ...base, ZABBIX_BASE_URL: FAKE_BASE_URL, ZABBIX_API_TOKEN: 'changeme' })).toThrow(/ZABBIX_API_TOKEN is not usable/);
    expect(() => resolveHttpConfig({ ...base, ZABBIX_BASE_URL: FAKE_BASE_URL, ZABBIX_API_TOKEN: FAKE_TOKEN })).not.toThrow();
  });

  it('rejects unknown AUTH_MODE', () => {
    expect(() => resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'gatway' })).toThrow(/AUTH_MODE/);
  });

  it.each([' gateway', 'GATEWAY', ' Gateway '])('padded/cased AUTH_MODE %j is gateway at startup AND per request (no env fallback)', (raw) => {
    expect(resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: raw }).authMode).toBe('gateway');
    process.env.AUTH_MODE = raw;
    process.env.ZABBIX_BASE_URL = ENV_BASE_URL;
    process.env.ZABBIX_API_TOKEN = FAKE_ENV_TOKEN;
    expect(isGatewayMode()).toBe(true);
    expect(() => resolveCredentials()).toThrow(/Gateway mode requires/);
  });

  it('parses MCP_ALLOWED_HOSTS', () => {
    const c = resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'gateway', MCP_ALLOWED_HOSTS: 'Zabbix-MCP.internal, localhost:8080' });
    expect([...(c.allowedHosts ?? [])]).toEqual(['zabbix-mcp.internal', 'localhost:8080']);
  });
});

describe('HTTP transport', () => {
  it('/health is open and reveals no credentials', async () => {
    const port = await listen();
    const res = await realFetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', mode: 'gateway' });
  });

  it('rejects /mcp without a valid S2S header (missing, wrong secret, stale)', async () => {
    const port = await listen();
    expect((await post(port, listTools, gatewayHeaders)).status).toBe(401);
    expect((await post(port, listTools, { ...gatewayHeaders, 'x-gateway-s2s': mint('wrong-secret-wrong-secret-wrong-secret') })).status).toBe(401);
    expect((await post(port, listTools, { ...gatewayHeaders, 'x-gateway-s2s': mint(FAKE_S2S_SECRET, Math.floor(Date.now() / 1000) - 3600) })).status).toBe(401);
  });

  it('answers 400 to a malformed request target instead of rejecting unhandled', async () => {
    const port = await listen();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      // fetch normalizes the target, so write the raw request line.
      const statusLine = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => socket.write('GET //h:99999/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'));
        let data = '';
        socket.setTimeout(2000, () => {
          socket.destroy();
          reject(new Error('no response within 2s'));
        });
        socket.on('data', (chunk) => (data += chunk.toString()));
        socket.on('end', () => resolve(data.split('\r\n')[0]));
        socket.on('error', reject);
      });
      expect(statusLine).toBe('HTTP/1.1 400 Bad Request');
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('enforces MCP_ALLOWED_HOSTS', async () => {
    const port = await listen({ allowedHosts: new Set(['zabbix-mcp.internal']) });
    expect((await post(port, listTools, signed())).status).toBe(403);
  });

  it('rejects bodies over 1 MiB with 413', async () => {
    const port = await listen();
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(1024 * 1024) } });
    // The server answers 413 and drops the socket; the client may see the 413 or an EPIPE/reset mid-upload.
    const outcome = await post(port, big, signed()).then(
      (res) => res.status,
      (err: Error & { cause?: { code?: string } }) => err.cause?.code,
    );
    expect([413, 'EPIPE', 'ECONNRESET']).toContain(outcome);
  });

  it.each([['x-zabbix-api-token'], ['x-zabbix-base-url']])('gateway mode requires both credential headers (missing %s -> 401)', async (missing) => {
    const port = await listen();
    const headers: Record<string, string> = signed();
    delete headers[missing];
    const res = await post(port, listTools, headers);
    expect(res.status).toBe(401);
    expect(await res.text()).toMatch(/X-Zabbix-Base-Url and X-Zabbix-Api-Token/);
  });

  it('gateway mode rejects unsafe, traversal, or placeholder base URLs with 400', async () => {
    process.env.ZABBIX_ALLOW_PRIVATE_BASE_URL = '1';
    const port = await listen();
    for (const bad of [
      'http://zabbix.contoso-test.net',
      'https://169.254.169.254',
      'https://10.0.0.5/zabbix',
      'https://[::ffff:127.0.0.1]',
      'https://localhost',
      'https://zabbix.contoso-test.net/zabbix/../admin',
      'https://zabbix.contoso-test.net/%2e%2e/admin',
      'https://zabbix.contoso-test.net/zabbix%2fapi',
      'https://user:pw@zabbix.contoso-test.net',
      'https://zabbix.example.com',
    ]) {
      const res = await post(port, listTools, { ...signed(), 'x-zabbix-base-url': bad });
      expect(res.status, bad).toBe(400);
    }
  });

  it('lists 18 read tools and runs a call with header credentials only, never env', async () => {
    process.env.AUTH_MODE = 'gateway';
    process.env.ZABBIX_BASE_URL = ENV_BASE_URL;
    process.env.ZABBIX_API_TOKEN = FAKE_ENV_TOKEN;
    const upstream = stubZabbixOnly({ 'problem.get': [{ eventid: '9', name: 'Disk full on db01', severity: '5' }] });
    const port = await listen();

    const list = await post(port, listTools, signed());
    expect(list.status).toBe(200);
    const tools = ((await list.json()) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } }).result.tools;
    expect(tools).toHaveLength(18);
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);

    const res = await post(port, callProblems, signed());
    const body = (await res.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(body.result.isError).toBeFalsy();
    expect(body.result.content[0].text).toContain('Disk full on db01');
    expect(body.result.content[0].text).not.toContain(FAKE_TOKEN);
    expect(upstream.map((u) => u.method)).toEqual(['apiinfo.version', 'problem.get']);
    expect(upstream.every((u) => u.url === FAKE_API_URL)).toBe(true);
    expect(upstream[1].authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(JSON.stringify(upstream)).not.toContain(FAKE_ENV_TOKEN);
    expect(JSON.stringify(upstream)).not.toContain('env-tenant');
  });

  it('starting in gateway mode locks the process out of env credentials even if AUTH_MODE later changes', async () => {
    await listen();
    process.env.AUTH_MODE = 'env';
    process.env.ZABBIX_BASE_URL = ENV_BASE_URL;
    process.env.ZABBIX_API_TOKEN = FAKE_ENV_TOKEN;
    expect(() => resolveCredentials()).toThrow(/Gateway mode requires/);
  });

  describe('X-Conduit-Tool-Tiers (reduce-only)', () => {
    async function listWith(port: number, extra: Record<string, string>): Promise<string[]> {
      const res = await post(port, listTools, { ...signed(), ...extra });
      expect(res.status).toBe(200);
      return ((await res.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    }

    it('a present-but-empty (or unknown-only) header exposes zero tools and dispatches nothing', async () => {
      const upstream = stubZabbixOnly({ 'problem.get': [] });
      const port = await listen();
      expect(await listWith(port, {})).toHaveLength(18);
      expect(await listWith(port, { 'x-conduit-tool-tiers': 'read' })).toHaveLength(18);
      expect(await listWith(port, { 'x-conduit-tool-tiers': '' })).toEqual([]);
      expect(await listWith(port, { 'x-conduit-tool-tiers': 'admin,write' })).toEqual([]);
      const denied = await post(port, callProblems, { ...signed(), 'x-conduit-tool-tiers': '' });
      const result = ((await denied.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Error: Unknown tool: zabbix_problems_list');
      expect(upstream).toEqual([]);
    });
  });

  it('rejects non-POST methods on the stateless endpoint', async () => {
    const port = await listen();
    const res = await realFetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET', headers: { 'x-gateway-s2s': mint(FAKE_S2S_SECRET) } });
    expect(res.status).toBe(405);
  });
});
