/**
 * The only path to the Zabbix JSON-RPC API. Request contract:
 * - POST to exactly `<baseUrl>/api_jsonrpc.php`, checked after the URL is built;
 * - only methods in READ_METHODS can be sent (there is no generic passthrough,
 *   because the same endpoint carries every write method);
 * - the API token goes in `Authorization: Bearer` for Zabbix 6.4+ and in the
 *   body `auth` property for older frontends (6.0/6.2 LTS document only the
 *   body property; 6.4 added the header and deprecated `auth`). The version
 *   comes from `apiinfo.version`, which is always sent without credentials,
 *   and is cached per base URL;
 * - every 3xx is an error, bodies are bounded while streaming, and JSON-RPC
 *   errors keep code, message, data, and the request id.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { validateApiToken } from './auth.js';
import { API_PATH, normalizeBaseUrl } from './base-url.js';
import { allowPrivateBaseUrl, API_TOKEN_ENV, BASE_URL_ENV, isGatewayMode, maxUpstreamBytes } from './config.js';
import { outboundFetch, outboundSignal, readBoundedText } from './egress.js';
import { redactText } from './redact.js';
import { ArgumentError, UnsafeBaseUrlError, ZabbixApiError, ZabbixAuthError, type ZabbixCredentials } from './types.js';
import { VERSION } from './version.js';

/** Every Zabbix API method this server may call. All are side-effect-free `get`-style reads. */
export const READ_METHODS: ReadonlySet<string> = new Set([
  'apiinfo.version',
  'host.get',
  'hostgroup.get',
  'problem.get',
  'event.get',
  'trigger.get',
  'maintenance.get',
  'item.get',
  'history.get',
  'trend.get',
  'alert.get',
  'template.get',
  'hostinterface.get',
  'proxy.get',
  'proxygroup.get',
  'httptest.get',
  'service.get',
  'sla.get',
  'sla.getsli',
  'dashboard.get',
  'auditlog.get',
]);

const credentialStore = new AsyncLocalStorage<ZabbixCredentials>();

/** Runs fn with per-request credentials (gateway mode: from the X-Zabbix-* headers). */
export function runWithCredentials<T>(creds: ZabbixCredentials, fn: () => T): T {
  return credentialStore.run(creds, fn);
}

/** The per-request (gateway) token in scope, if any. Used by the logger to redact it exactly. */
export function scopedApiToken(): string | undefined {
  return credentialStore.getStore()?.apiToken.trim() || undefined;
}

/** Per-request credentials if in scope; otherwise ZABBIX_BASE_URL/ZABBIX_API_TOKEN, except in gateway mode, which never reads env. */
export function resolveCredentials(): ZabbixCredentials {
  const scoped = credentialStore.getStore();
  if (scoped) return scoped;
  if (isGatewayMode()) {
    throw new ZabbixAuthError('No Zabbix credentials on this request. Gateway mode requires the X-Zabbix-Base-Url and X-Zabbix-Api-Token headers.');
  }
  const baseUrl = process.env[BASE_URL_ENV]?.trim();
  const apiToken = process.env[API_TOKEN_ENV]?.trim();
  if (!baseUrl || !apiToken) {
    throw new ZabbixAuthError(`No Zabbix credentials configured. Set ${BASE_URL_ENV} and ${API_TOKEN_ENV} (Users > API tokens in the Zabbix frontend).`);
  }
  return { baseUrl: normalizeBaseUrl(baseUrl, { allowPrivate: allowPrivateBaseUrl() }), apiToken };
}

/** Builds `<baseUrl>/api_jsonrpc.php` and refuses anything that does not land on exactly that origin and path. */
export function apiUrl(baseUrl: string): string {
  const expected = `${baseUrl}${API_PATH}`;
  let url: URL;
  try {
    url = new URL(expected);
  } catch {
    throw new UnsafeBaseUrlError('Zabbix base URL is not a valid absolute URL.');
  }
  if (`${url.origin}${url.pathname}` !== expected || url.search || url.hash) {
    throw new UnsafeBaseUrlError('Refusing to call a path outside the Zabbix JSON-RPC endpoint.');
  }
  return expected;
}

export type AuthStyle = 'header' | 'body';

/** Zabbix 6.4 introduced `Authorization: Bearer`; older frontends only accept the body `auth` property. Unknown versions get the header. */
export function authStyleFor(version: string): AuthStyle {
  const m = /^(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return 'header';
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 6 || (major === 6 && minor >= 4) ? 'header' : 'body';
}

const VERSION_TTL_MS = 10 * 60 * 1000;
const VERSION_CACHE_MAX = 256;
const versionCache = new Map<string, { version: string; expires: number }>();

/** Test-only. */
export function resetVersionCache(): void {
  versionCache.clear();
}

/** The frontend's API version from `apiinfo.version` (no credentials sent), cached per base URL. */
export async function apiVersion(creds: ZabbixCredentials): Promise<string> {
  const hit = versionCache.get(creds.baseUrl);
  if (hit && hit.expires > Date.now()) return hit.version;
  const result = await rpc(creds, 'apiinfo.version', [], undefined);
  if (typeof result !== 'string') throw new ZabbixApiError('Zabbix apiinfo.version returned an unexpected result; check the base URL.');
  if (versionCache.size >= VERSION_CACHE_MAX) versionCache.delete(versionCache.keys().next().value as string);
  versionCache.set(creds.baseUrl, { version: result, expires: Date.now() + VERSION_TTL_MS });
  return result;
}

/** Calls one allowlisted read method with the tenant's token. */
export async function zabbixCall(creds: ZabbixCredentials, method: string, params: unknown): Promise<unknown> {
  if (!READ_METHODS.has(method)) throw new ArgumentError(`Refusing to call Zabbix method "${method}": not on the read-only allowlist.`);
  if (method === 'apiinfo.version') return rpc(creds, method, params, undefined);
  const token = validateApiToken(creds.apiToken);
  const style = authStyleFor(await apiVersion(creds));
  return rpc(creds, method, params, { token, style });
}

let nextId = 1;

async function rpc(creds: ZabbixCredentials, method: string, params: unknown, auth: { token: string; style: AuthStyle } | undefined): Promise<unknown> {
  const url = apiUrl(creds.baseUrl);
  const id = nextId++;
  const requestId = String(id);
  const payload: Record<string, unknown> = { jsonrpc: '2.0', method, params, id };
  const headers: Record<string, string> = {
    'content-type': 'application/json-rpc',
    accept: 'application/json',
    'user-agent': `zabbix-mcp/${VERSION}`,
  };
  if (auth?.style === 'header') headers.authorization = `Bearer ${auth.token}`;
  if (auth?.style === 'body') payload.auth = auth.token;
  const secrets = [auth?.token, creds.apiToken];

  let res: Response;
  try {
    res = await outboundFetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: outboundSignal() });
  } catch (err) {
    if (err instanceof UnsafeBaseUrlError || err instanceof ZabbixApiError) throw err;
    const name = (err as Error).name;
    if (name === 'TimeoutError') throw new ZabbixApiError(`Zabbix did not respond in time (${method}).`);
    if (name === 'AbortError') throw new ZabbixApiError(`Request cancelled by the client (${method}).`);
    throw new ZabbixApiError(`Could not reach the Zabbix frontend (${name}).`);
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new ZabbixApiError(`Zabbix answered ${method} with a redirect (HTTP ${res.status}); refusing to follow it. Check the base URL.`, res.status);
  }
  if (!res.ok) throw await httpError(res, method, secrets);

  const text = await readBoundedText(res, maxUpstreamBytes(), method);
  let parsed: { result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown }; id?: unknown };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new ZabbixApiError(`Zabbix returned a non-JSON body for ${method}; check that the base URL points at the Zabbix frontend.`, res.status);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new ZabbixApiError(`Zabbix returned an unexpected body for ${method}.`, res.status);
  }
  if (parsed.error) throw rpcError(parsed.error, method, requestId, secrets);
  if (!('result' in parsed)) throw new ZabbixApiError(`Zabbix returned neither result nor error for ${method}.`, res.status, undefined, requestId);
  return parsed.result;
}

const MAX_VENDOR_TEXT = 1000;

const AUTH_FAILURE = /not authori[sz]ed|session terminated|re-login|api token expired|invalid (api )?token|incorrect user name or password/i;

function rpcError(error: { code?: unknown; message?: unknown; data?: unknown }, method: string, requestId: string, secrets: readonly (string | undefined)[]): ZabbixApiError {
  const code = typeof error.code === 'number' ? error.code : undefined;
  const message = typeof error.message === 'string' ? error.message : '';
  const data = typeof error.data === 'string' ? error.data : '';
  const detail = redactText([message, data].filter(Boolean).join(' ').slice(0, MAX_VENDOR_TEXT), secrets);
  const hint = AUTH_FAILURE.test(`${message} ${data}`)
    ? ' The API token is invalid, expired, or disabled; create a new one under Users > API tokens.'
    : /no permissions/i.test(data)
      ? " The token's user role or host-group permissions do not cover this object, or it does not exist."
      : '';
  return new ZabbixApiError(
    `Zabbix API error${code !== undefined ? ` ${code}` : ''} on ${method}: ${detail || 'no details'}.${hint} (request id: ${requestId})`,
    undefined,
    code,
    requestId,
  );
}

async function httpError(res: Response, method: string, secrets: readonly (string | undefined)[]): Promise<ZabbixApiError> {
  const body = await readBoundedText(res, 64 * 1024, `${method} error`).catch(() => '');
  const status = res.status;
  const hint =
    status === 401 || status === 403
      ? ': the web server or a proxy in front of Zabbix refused the request (check firewall/WAF rules for Conduit egress and Authorization header forwarding)'
      : status === 404
        ? ': no Zabbix API at this base URL (it should be the frontend URL that serves /api_jsonrpc.php)'
        : status === 412
          ? ': Zabbix rejected the request headers'
          : '';
  const snippet = body.trim() ? ` ${redactText(body.trim().slice(0, 300), secrets)}` : '';
  return new ZabbixApiError(`Zabbix ${method} failed (HTTP ${status})${hint}.${snippet}`, status);
}
