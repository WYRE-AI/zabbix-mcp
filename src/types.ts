/**
 * Per-tenant Zabbix credentials. Zabbix is self-hosted, so every customer
 * has their own frontend and the base URL is part of the credential. The
 * API token is created per user in the frontend (Users > API tokens); the
 * data it can read is scoped by that user's role and host-group permissions.
 */
export interface ZabbixCredentials {
  /** Normalized frontend URL (origin + optional path, no trailing slash, no `/api_jsonrpc.php`). */
  baseUrl: string;
  apiToken: string;
}

/** Caller-supplied arguments failed validation. Never reaches Zabbix. */
export class ArgumentError extends Error {}

/** The API token is missing, malformed, or was rejected by Zabbix. Messages never contain the token. */
export class ZabbixAuthError extends Error {}

/** Any JSON-RPC error, non-2xx, redirect, oversized, malformed, or unreachable upstream response. */
export class ZabbixApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** JSON-RPC error code from Zabbix, e.g. -32602 (invalid params) or -32500 (application error). */
    readonly code?: number,
    /** The JSON-RPC request id this server sent and Zabbix echoed back, for correlating with frontend logs. */
    readonly requestId?: string,
  ) {
    super(message);
  }
}

/** The base URL is missing, malformed, a placeholder, or points somewhere this sidecar refuses to call. */
export class UnsafeBaseUrlError extends Error {}
