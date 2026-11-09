import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetVersionCache } from '../client.js';
import { outboundFetch, outboundSignal, pinnedLookup, readBoundedText, resolveAllowed, setResolver, setTransport } from '../egress.js';
import { isBlockedAddress } from '../ip-policy.js';
import { buildToolset } from '../tools/index.js';
import { UnsafeBaseUrlError } from '../types.js';
import { FAKE_TOKEN, jsonResponse, textOf } from './helpers.js';

const PUBLIC = '93.184.216.34';
const post = (body = '{}') => ({ method: 'POST' as const, headers: {}, body, signal: outboundSignal() });

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.100.100.200',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fd00:ec2::254',
    'fc00::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::127.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::10.0.0.1',
    '2002:0a00:0001::1',
    '2002:a9fe:a9fe::',
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([PUBLIC, '8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808'])('allows %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe('resolveAllowed / pinnedLookup', () => {
  afterEach(() => setResolver(undefined));

  it('rejects the whole answer if any address is private (mixed A records)', async () => {
    setResolver(async () => [
      { address: PUBLIC, family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);
    await expect(resolveAllowed('zabbix.contoso-test.net', false)).rejects.toBeInstanceOf(UnsafeBaseUrlError);
  });

  it('re-resolves and re-validates on every connection, so a rebind to a private address is refused', async () => {
    const answers = [PUBLIC, '127.0.0.1'];
    setResolver(async () => [{ address: answers.shift()!, family: 4 }]);
    const lookup = pinnedLookup(false);
    const once = () =>
      new Promise<{ err: Error | null; address: string }>((resolve) =>
        lookup('zabbix.contoso-test.net', {}, (err, address) => resolve({ err, address: String(address) })),
      );
    expect(await once()).toEqual({ err: null, address: PUBLIC });
    expect((await once()).err).toBeInstanceOf(UnsafeBaseUrlError);
  });

  it('honours all:true (autoSelectFamily) and family filters', async () => {
    setResolver(async () => [
      { address: PUBLIC, family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
    const lookup = pinnedLookup(false);
    const all = await new Promise<unknown>((resolve) => lookup('h', { all: true }, (_e, addrs) => resolve(addrs)));
    expect(all).toHaveLength(2);
    const v6 = await new Promise<unknown>((resolve) => lookup('h', { family: 6 }, (_e, a) => resolve(a)));
    expect(v6).toBe('2606:4700:4700::1111');
  });
});

describe('real pinned transport', () => {
  let server: Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits++;
      if (req.url === '/redirect/api_jsonrpc.php') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pad: 'x'.repeat(4096) }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', result: '7.0.5', id: 1 }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    setTransport((url, init) => globalThis.fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal, redirect: 'manual' }));
  });
  beforeEach(() => {
    hits = 0;
    setTransport(undefined);
  });
  afterEach(() => {
    setResolver(undefined);
    resetVersionCache();
    for (const k of ['ZABBIX_ALLOW_PRIVATE_BASE_URL', 'AUTH_MODE', 'ZABBIX_BASE_URL', 'ZABBIX_API_TOKEN']) delete process.env[k];
  });

  it('connects to the address our resolver validated, not to whatever the OS resolves', async () => {
    process.env.ZABBIX_ALLOW_PRIVATE_BASE_URL = '1';
    const resolved: string[] = [];
    setResolver(async (host) => {
      resolved.push(host);
      return [{ address: '127.0.0.1', family: 4 }];
    });
    const res = await outboundFetch(`http://zabbix.unresolvable-in-dns.invalid:${port}/api_jsonrpc.php`, post());
    expect(await res.json()).toEqual({ jsonrpc: '2.0', result: '7.0.5', id: 1 });
    expect(resolved).toEqual(['zabbix.unresolvable-in-dns.invalid']);
  });

  it('refuses to connect when the tenant host resolves to loopback (no socket is opened)', async () => {
    setResolver(async () => [{ address: '127.0.0.1', family: 4 }]);
    await expect(outboundFetch(`https://zabbix.contoso-test.net:${port}/api_jsonrpc.php`, post())).rejects.toBeInstanceOf(UnsafeBaseUrlError);
    expect(hits).toBe(0);
  });

  it('applies to tool calls (the version probe) and surfaces a safe tool error', async () => {
    process.env.ZABBIX_BASE_URL = 'https://zabbix.contoso-test.net';
    process.env.ZABBIX_API_TOKEN = FAKE_TOKEN;
    setResolver(async () => [{ address: '169.254.169.254', family: 4 }]);
    const res = await buildToolset(new Set(['read'])).dispatch('zabbix_hosts_list', {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/resolves to a private, loopback, link-local, or reserved address/);
    expect(hits).toBe(0);
  });

  it('refuses IP-literal private targets and plain http before any transport runs', async () => {
    const spy = vi.fn();
    setTransport(spy);
    for (const url of ['https://127.0.0.1/x', 'https://[::ffff:a9fe:a9fe]/x', 'https://169.254.169.254/x', 'http://zabbix.contoso-test.net/x']) {
      await expect(outboundFetch(url, post()), url).rejects.toBeInstanceOf(UnsafeBaseUrlError);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('gateway mode ignores ZABBIX_ALLOW_PRIVATE_BASE_URL at the socket layer too', async () => {
    process.env.ZABBIX_ALLOW_PRIVATE_BASE_URL = '1';
    process.env.AUTH_MODE = ' Gateway ';
    setResolver(async () => [{ address: '127.0.0.1', family: 4 }]);
    await expect(outboundFetch(`http://zabbix.contoso-test.net:${port}/x`, post())).rejects.toBeInstanceOf(UnsafeBaseUrlError);
    expect(hits).toBe(0);
  });

  it('never follows redirects at the socket layer', async () => {
    process.env.ZABBIX_ALLOW_PRIVATE_BASE_URL = '1';
    setResolver(async () => [{ address: '127.0.0.1', family: 4 }]);
    const res = await outboundFetch(`http://tenant.local-test:${port}/redirect/api_jsonrpc.php`, post());
    expect(res.status).toBe(302);
    expect(hits).toBe(1);
  });

  it('a redirect from a real server becomes a tool error, with one request only', async () => {
    process.env.ZABBIX_ALLOW_PRIVATE_BASE_URL = '1';
    process.env.ZABBIX_BASE_URL = `http://tenant.local-test:${port}/redirect`;
    process.env.ZABBIX_API_TOKEN = FAKE_TOKEN;
    setResolver(async () => [{ address: '127.0.0.1', family: 4 }]);
    const res = await buildToolset(new Set(['read'])).dispatch('zabbix_api_version', {});
    expect(textOf(res)).toMatch(/redirect \(HTTP 302\); refusing to follow/);
    expect(hits).toBe(1);
  });

  it('bounds a streamed upstream body before parsing', async () => {
    process.env.ZABBIX_ALLOW_PRIVATE_BASE_URL = '1';
    setResolver(async () => [{ address: '127.0.0.1', family: 4 }]);
    const res = await outboundFetch(`http://tenant.local-test:${port}/big`, post());
    await expect(readBoundedText(res, 1024, 'host.get')).rejects.toThrow(/exceeded 1024 bytes/);
  });
});

describe('cancellation', () => {
  beforeEach(() => {
    process.env.ZABBIX_BASE_URL = 'https://zabbix.contoso-test.net';
    process.env.ZABBIX_API_TOKEN = FAKE_TOKEN;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetVersionCache();
    for (const k of ['ZABBIX_BASE_URL', 'ZABBIX_API_TOKEN']) delete process.env[k];
  });

  it('aborting the MCP request aborts the in-flight Zabbix call', async () => {
    let apiSignal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { method: string; id: number };
        if (body.method === 'apiinfo.version') return jsonResponse({ jsonrpc: '2.0', result: '7.0.5', id: body.id });
        apiSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
        });
      }),
    );
    const controller = new AbortController();
    const pending = buildToolset(new Set(['read'])).dispatch('zabbix_hosts_list', {}, controller.signal);
    await vi.waitFor(() => expect(apiSignal).toBeDefined());
    controller.abort();
    const res = await pending;
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/cancelled by the client/);
    expect(apiSignal!.aborted).toBe(true);
  });
});
