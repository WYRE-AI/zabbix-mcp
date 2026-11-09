#!/usr/bin/env node
// Spawns the built stdio server (dist/index.js) and checks the tool surface
// plus argument and credential handling. Makes no network call: every tool
// call here is one the server must refuse before any request (a malformed
// token, a traversal-shaped ID, an unknown or opt-in tool). Upstream
// round-trips are covered by the mocked tests in src/__tests__.
// Usage: npm run build && npm run smoke
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const BAD_TOKEN = 'smoke-not-a-zabbix-token';

const EXPECTED = [
  'zabbix_alerts_list',
  'zabbix_api_version',
  'zabbix_auditlog_list',
  'zabbix_dashboards_list',
  'zabbix_events_list',
  'zabbix_hostgroups_list',
  'zabbix_hosts_list',
  'zabbix_maintenance_list',
  'zabbix_problems_list',
  'zabbix_proxies_list',
  'zabbix_proxy_groups_list',
  'zabbix_services_list',
  'zabbix_sla_sli_get',
  'zabbix_slas_list',
  'zabbix_templates_list',
  'zabbix_trends_get',
  'zabbix_triggers_list',
  'zabbix_web_scenarios_list',
];

function fail(message) {
  console.error(`smoke-stdio: FAIL - ${message}`);
  process.exitCode = 1;
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/index.js'],
  env: { PATH: process.env.PATH ?? '', LOG_LEVEL: 'error', ZABBIX_BASE_URL: 'https://zabbix.smoke-test.net/zabbix', ZABBIX_API_TOKEN: BAD_TOKEN },
});
const client = new Client({ name: 'smoke', version: '0.0.0' });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  if (tools.length !== EXPECTED.length) fail(`expected ${EXPECTED.length} tools, got ${tools.length}`);
  if (JSON.stringify(names) !== JSON.stringify(EXPECTED)) fail(`tool names differ: ${names.join(', ')}`);
  if (!tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)) fail('a tool is not annotated read-only');

  const refused = await client.callTool({ name: 'zabbix_hosts_list', arguments: {} });
  const text = refused.content?.[0]?.text ?? '';
  if (!refused.isError || !/not a valid Zabbix API token/.test(text)) fail(`malformed token was not refused: ${text.slice(0, 200)}`);
  if (text.includes(BAD_TOKEN)) fail('token leaked into tool output');

  const traversal = await client.callTool({ name: 'zabbix_sla_sli_get', arguments: { slaid: '../1' } });
  if (!traversal.isError || !/numeric Zabbix ID/.test(traversal.content?.[0]?.text ?? '')) fail('traversal-shaped ID was not refused');

  for (const name of ['zabbix_history_get', 'zabbix_script_execute']) {
    const unknown = await client.callTool({ name, arguments: {} });
    if (!unknown.isError || !/Unknown tool/.test(unknown.content?.[0]?.text ?? '')) fail(`${name} did not error as unknown`);
  }

  if (!process.exitCode) console.log(`smoke-stdio: OK (${tools.length} read-only tools; bad token, traversal ID, and opt-in/unknown tools refused without a network call)`);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  await client.close().catch(() => {});
}
