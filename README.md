# Zabbix MCP Server

Read-only [Model Context Protocol](https://modelcontextprotocol.io) server for the [Zabbix](https://www.zabbix.com) JSON-RPC API. It gives an MSP NOC hosts, host groups, open problems, event history, triggers, maintenance windows, alerts, proxies, business services, and SLAs from a customer's self-hosted Zabbix frontend.

Every tool is read-only and calls a single allowlisted `*.get` method. There is no generic JSON-RPC passthrough, because the same endpoint also carries every write method, including `script.execute`.

## Tools

18 tools are listed by default. The 3 opt-in tools appear only with `ZABBIX_ENABLE_SENSITIVE_TOOLS=1`.

| Tool | Zabbix method | Notes |
| --- | --- | --- |
| `zabbix_api_version` | `apiinfo.version` | Connection test. Sent without credentials. |
| `zabbix_hosts_list` | `host.get` | Groups, interfaces, tags, inventory, templates |
| `zabbix_hostgroups_list` | `hostgroup.get` | Usually one group per customer or site |
| `zabbix_problems_list` | `problem.get` | NOC triage. Keyset paging with `eventid_from`/`eventid_till` |
| `zabbix_events_list` | `event.get` | Problem and recovery history, acknowledgements |
| `zabbix_triggers_list` | `trigger.get` | `only_true`, `min_severity`, `skipDependent` |
| `zabbix_maintenance_list` | `maintenance.get` | Active and scheduled windows |
| `zabbix_trends_get` | `trend.get` | Hourly min/avg/max |
| `zabbix_alerts_list` | `alert.get` | Shows whether someone was paged |
| `zabbix_templates_list` | `template.get` | Coverage review |
| `zabbix_proxies_list` | `proxy.get` | Site collector health |
| `zabbix_proxy_groups_list` | `proxygroup.get` | Zabbix 7.0+ |
| `zabbix_web_scenarios_list` | `httptest.get` | Synthetic checks. Auth fields redacted |
| `zabbix_services_list` | `service.get` | Business service tree |
| `zabbix_slas_list` | `sla.get` | SLA definitions |
| `zabbix_sla_sli_get` | `sla.getsli` | SLI figures for customer reports |
| `zabbix_dashboards_list` | `dashboard.get` | For deep links |
| `zabbix_auditlog_list` | `auditlog.get` | Zabbix allows this only for Super admin tokens |
| `zabbix_items_list` | `item.get` | **Opt-in.** Last values can contain log text |
| `zabbix_history_get` | `history.get` | **Opt-in.** Raw history |
| `zabbix_host_interfaces_list` | `hostinterface.get` | **Opt-in.** SNMP secrets are redacted |

Parameter names and enums follow the Zabbix 8.0 API reference. Arrays such as `hostids` and `severities` are sent as JSON arrays. IDs must be digits. `limit` defaults to 100 and is capped at 500, because Zabbix has no API rate limiting or page cap. Zabbix has no offset paging, so page with `eventid_from`/`eventid_till` or a time range. Time parameters accept Unix seconds or ISO 8601.

The server leaves these documented selects out on purpose: `selectMacros` (user macros often hold passwords), `selectItems` on hosts and templates, `selectMediatypes` and `selectUsers` (media type credentials and user PII), and `selectPreprocessing`.

## Authentication and Zabbix versions

Create an API token under **Users > API tokens** for a dedicated user with:

- a read-only role (User role, or Admin with read-only host-group permissions);
- host-group permissions limited to the customer's groups;
- an expiry date.

Never use a Super admin token. Super admin can run `script.execute` (remote commands on every monitored agent), so a leaked Super admin token amounts to remote code execution across the customer estate.

The server calls `apiinfo.version` (without credentials) and caches the result per frontend for 10 minutes:

- **Zabbix 6.4 and later:** the token goes in `Authorization: Bearer <token>`.
- **Zabbix 6.0 and 6.2 LTS:** the token goes in the JSON-RPC body `auth` property. These docs do not document the header.

Zabbix 6.4 deprecated the body property, and the 7.2+ docs no longer document it.

Parameter names follow the 8.0 reference. A few older names differ. For example, 6.0 `host.get` uses `selectGroups` rather than `selectHostGroups`. Zabbix returns a clear "unexpected parameter" error in that case.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `ZABBIX_BASE_URL` | | Frontend URL that serves `/api_jsonrpc.php` (stdio / `AUTH_MODE=env`). https only |
| `ZABBIX_API_TOKEN` | | API token (stdio / `AUTH_MODE=env`) |
| `ZABBIX_ENABLE_SENSITIVE_TOOLS` | off | `1` lists the item, history, and interface tools |
| `ZABBIX_ALLOW_PRIVATE_BASE_URL` | off | `1` allows http and private hosts. Env mode only, ignored in gateway mode |
| `ZABBIX_TOOL_TIERS` | `read` | Only `read` exists |
| `AUTH_MODE` | `env` | `gateway` reads credentials only from request headers |
| `CONDUIT_S2S_SECRET` | | Required for HTTP. 32+ chars, no placeholders |
| `ZABBIX_REQUEST_TIMEOUT_MS` | 30000 | Upstream timeout |
| `ZABBIX_MAX_UPSTREAM_BYTES` | 4194304 | Upstream body cap |
| `ZABBIX_MAX_RESPONSE_CHARS` | 60000 | Tool output cap |

See `.env.example` for the full list.

### Conduit gateway mode

The container runs `MCP_TRANSPORT=http AUTH_MODE=gateway` on port 8080. Each request must carry:

- `X-Gateway-S2S`: HMAC proof from the gateway, verified against `CONDUIT_S2S_SECRET`
- `X-Zabbix-Base-Url`: the tenant's frontend URL
- `X-Zabbix-Api-Token`: the tenant's API token
- `X-Conduit-Tool-Tiers` (optional): can only narrow the tool set. A header that is present but empty exposes no tools.

Environment credentials are never read in gateway mode. The tenant URL is validated per request:

- https only, with no userinfo, query, fragment, or dot segments;
- no placeholder hosts;
- no private, loopback, link-local, metadata, or IPv6-embedded private addresses.

DNS is resolved and pinned for every connection, so a rebind cannot reach the sidecar's network. Redirects are never followed.

A frontend behind a firewall needs Conduit's egress IP allowlisted, or it can be reached through the on-prem tunnel.

## Development

```bash
npm ci --ignore-scripts
npm run build
npm test
npm run lint
npm run typecheck
npm run smoke   # spawns dist/index.js over stdio; no network
```

Tests stub `fetch` and the DNS resolver. No test makes a network call.

## Verifying the image

Release images on `ghcr.io/wyre-ai/zabbix-mcp` are signed with
[cosign](https://docs.sigstore.dev/cosign/overview/) keyless signing (Sigstore,
GitHub OIDC) by the shared
[release workflow](https://github.com/WYRE-AI/reusable-workflows#verifying-the-image).
Releases published before signing was turned on are not signed.

**cosign v3 or later is required.** Images are signed with cosign v3, which uses
the new Sigstore bundle format; cosign v2 does not find the signature.

Resolve the tag to a digest, then verify the digest:

```bash
IMAGE=ghcr.io/wyre-ai/zabbix-mcp
DIGEST=$(docker buildx imagetools inspect "$IMAGE:latest" --format '{{json .Manifest.Digest}}' | tr -d '"')

cosign verify "$IMAGE@$DIGEST" \
  --certificate-identity-regexp '^https://github\.com/WYRE-AI/reusable-workflows/\.github/workflows/mcp-server-release\.yml@.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-github-workflow-repository WYRE-AI/zabbix-mcp \
  --certificate-github-workflow-ref refs/heads/main \
  --certificate-github-workflow-trigger push
```

Deploy by the `@sha256:...` digest, not a tag. Each release's workflow summary
prints the digest and this command with the values filled in.

## License

Apache-2.0. This server calls the public Zabbix API. It does not embed or fork any AGPL-licensed Zabbix code.
