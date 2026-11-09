import { vi } from 'vitest';
import type { CallToolResult } from '../tools/types.js';
import type { ZabbixCredentials } from '../types.js';

/**
 * Every fake credential used by the test suite lives here. .gitleaks.toml
 * allowlists these exact strings and nothing broader.
 */
export const FAKE_BASE_URL = 'https://zabbix.contoso-test.net/zabbix';
export const FAKE_API_URL = `${FAKE_BASE_URL}/api_jsonrpc.php`;
export const FAKE_TOKEN = 'f3a9c1e07b5d4e2a8c6b9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c';
export const FAKE_ENV_TOKEN = '0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d';
export const FAKE_S2S_SECRET = 'test-s2s-7Hq2Lw9Zr4Kx8Mv3Nb6Pc1Td5Fg0Yj';

export const CREDS: ZabbixCredentials = { baseUrl: FAKE_BASE_URL, apiToken: FAKE_TOKEN };

export function textOf(result: CallToolResult): string {
  const block = result.content?.[0];
  if (!block || block.type !== 'text') throw new Error(`Expected text content, got ${JSON.stringify(block)}`);
  return block.text;
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export interface RpcBody {
  jsonrpc: string;
  method: string;
  params: unknown;
  id: number;
  auth?: string;
}

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: RpcBody;
  redirect: RequestRedirect | undefined;
}

/** A route answers a JSON-RPC method with a result value, or a full Response to simulate transport-level behaviour. */
export type Handler = (call: RecordedCall) => unknown;

export function rpcResult(call: RecordedCall, result: unknown): Response {
  return jsonResponse({ jsonrpc: '2.0', result, id: call.body.id });
}

export function rpcError(call: RecordedCall, code: number, message: string, data: string): Response {
  return jsonResponse({ jsonrpc: '2.0', error: { code, message, data }, id: call.body.id });
}

/**
 * Stubs globalThis.fetch as a Zabbix frontend. `apiinfo.version` answers
 * `version` unless overridden; other methods go to `methods`. Unmatched
 * methods answer HTTP 599 so a wrong method fails the test loudly.
 */
export function mockZabbix(methods: Record<string, Handler> = {}, opts: { version?: string } = {}) {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const body = JSON.parse(String(init?.body ?? '{}')) as RpcBody;
    const call: RecordedCall = { url: String(input), method: init?.method ?? 'GET', headers, body, redirect: init?.redirect };
    calls.push(call);
    const handler = methods[body.method] ?? (body.method === 'apiinfo.version' ? () => opts.version ?? '7.0.5' : undefined);
    if (!handler) return new Response(`unmatched ${body.method}`, { status: 599 });
    const out = await handler(call);
    return out instanceof Response ? out : rpcResult(call, out);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    calls,
    fetchMock,
    apiCalls: () => calls.filter((c) => c.body.method !== 'apiinfo.version'),
    versionCalls: () => calls.filter((c) => c.body.method === 'apiinfo.version'),
  };
}
