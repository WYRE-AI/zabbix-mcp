# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Released versions are appended by semantic-release from Conventional Commits.

## [Unreleased]

### Added

- Read-only MCP server for the Zabbix JSON-RPC API (WYREAI-442), with stdio and stateless streamable HTTP (Conduit gateway) transports.
- 21 read-tier tools, one per Zabbix method:
  - `apiinfo.version`, `host.get`, `hostgroup.get`, `problem.get`, `event.get`, `trigger.get`, `maintenance.get`;
  - `trend.get`, `alert.get`, `template.get`, `proxy.get`, `proxygroup.get`, `httptest.get`;
  - `service.get`, `sla.get`, `sla.getsli`, `dashboard.get`, `auditlog.get`;
  - opt-in: `item.get`, `history.get`, `hostinterface.get`.
- Parameters follow the Zabbix 8.0 API reference. Every enum, ID, and property name is validated before a request is sent.
- `limit` defaults to 100 and is capped at 500. Keyset and time-range paging parameters pass through unchanged, and nothing is paged automatically.
- Vendor errors become tool errors that keep the JSON-RPC code, message, data, and request id. They include hints for expired or invalid tokens, host-group permission gaps, and wrong base URLs.
- The auth style follows the frontend version from `apiinfo.version`, cached per frontend: `Authorization: Bearer` on 6.4+, the body `auth` property on 6.0 and 6.2.

### Fixed

- JWT redaction now runs in linear time. The old regex was quadratic on runs such as `-eyJ-eyJ...`: 200k characters took 11 s, and 4M characters now take about 11 ms. JWTs glued to other text, or back to back, are now fully redacted.
- `truncate()` no longer splits a surrogate pair at the cut.
- The HTTP transport answers 400 when the request target cannot be parsed (for example `//h:99999/`). Before this fix, the URL error became an unhandled promise rejection and the request got no response.

### Security


- Bump vite to 7.3.8 (via lockfile refresh) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).
- Only allowlisted read methods can be sent. There is no generic JSON-RPC passthrough, so `script.execute` and other write methods are unreachable.
- `item.get`, `history.get`, and `hostinterface.get` are off unless `ZABBIX_ENABLE_SENSITIVE_TOOLS=1`, matching the official Zabbix MCP server's defaults.
- The tenant base URL (`X-Zabbix-Base-Url`) is validated:
  - https only, with no userinfo, query, fragment, or dot or encoded-separator segments;
  - placeholder hosts are rejected;
  - private, loopback, link-local, metadata, and IPv6-embedded addresses are rejected.
- DNS is resolved and pinned on every connection, so a rebind cannot redirect traffic.
- Requests go only to `<base>/api_jsonrpc.php`, checked after the URL is built. Redirects are never followed.
- Gateway mode (`AUTH_MODE=gateway`) reads credentials only from `X-Zabbix-Base-Url` and `X-Zabbix-Api-Token`, never from the environment. The process locks itself to gateway mode once the HTTP server starts.
- The API token is redacted from tool output, tool errors, and logs. Redaction covers exact matches of the env token and the per-request token, `Bearer` values, and body `auth`.
- Zabbix secret fields are redacted from results:
  - SNMP `community`, `authpassphrase`, and `privpassphrase`;
  - `ipmi_password`, `tls_psk*`, and web scenario passwords;
  - sensitive name/value header pairs.
- `selectMacros`, `selectMediatypes`, `selectUsers`, `selectItems`, and `selectPreprocessing` are not exposed.
- The HTTP transport keeps the fleet contract:
  - `X-Gateway-S2S` verification;
  - fail-closed `CONDUIT_S2S_SECRET` (32+ characters, no placeholders);
  - `X-Conduit-Tool-Tiers` can only narrow the tool set, and a header that is present but empty exposes zero tools;
  - 1 MiB request cap and bounded upstream bodies (4 MiB default).
- The Docker image uses a digest-pinned base, `npm ci --ignore-scripts`, and a non-root user, with no secret build args.
- CI uses `--ignore-scripts` and `persist-credentials: false`.

### Changed

- Release images are now signed with cosign keyless signing (Sigstore, GitHub OIDC), by digest. The release workflow pin moves to `WYRE-AI/reusable-workflows@4c8ca03`, and the caller grants `actions: read` where it was missing. See "Verifying the image" in the README.

