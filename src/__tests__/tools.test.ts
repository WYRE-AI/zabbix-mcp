import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetVersionCache } from '../client.js';
import { DEFAULT_LIMIT, MAX_LIMIT } from '../config.js';
import { createServer } from '../server.js';
import { ALL_TOOL_DEFS, buildToolset, pickDeclaredArgs, type Toolset } from '../tools/index.js';
import { FAKE_API_URL, FAKE_BASE_URL, FAKE_TOKEN, mockZabbix, textOf } from './helpers.js';

let ts: Toolset;

beforeEach(() => {
  process.env.ZABBIX_BASE_URL = FAKE_BASE_URL;
  process.env.ZABBIX_API_TOKEN = FAKE_TOKEN;
  ts = buildToolset(new Set(['read']), { sensitive: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetVersionCache();
  for (const k of ['ZABBIX_BASE_URL', 'ZABBIX_API_TOKEN']) delete process.env[k];
});

/** Dispatches one tool and returns the single upstream API call's params. */
async function paramsFor(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const def = ALL_TOOL_DEFS.find((d) => d.tool.name === name)!;
  const { apiCalls } = mockZabbix({ [def.method]: () => [] });
  const res = await ts.dispatch(name, args);
  expect(res.isError, textOf(res)).toBeFalsy();
  expect(apiCalls()).toHaveLength(1);
  return apiCalls()[0].body.params as Record<string, unknown>;
}

async function rejects(name: string, args: Record<string, unknown>, why: RegExp): Promise<void> {
  const { calls } = mockZabbix();
  const res = await ts.dispatch(name, args);
  expect(res.isError).toBe(true);
  expect(textOf(res)).toMatch(why);
  expect(calls).toHaveLength(0);
}

const EXPECTED_METHODS: Record<string, string> = {
  zabbix_api_version: 'apiinfo.version',
  zabbix_hosts_list: 'host.get',
  zabbix_hostgroups_list: 'hostgroup.get',
  zabbix_problems_list: 'problem.get',
  zabbix_events_list: 'event.get',
  zabbix_triggers_list: 'trigger.get',
  zabbix_maintenance_list: 'maintenance.get',
  zabbix_items_list: 'item.get',
  zabbix_history_get: 'history.get',
  zabbix_trends_get: 'trend.get',
  zabbix_alerts_list: 'alert.get',
  zabbix_templates_list: 'template.get',
  zabbix_host_interfaces_list: 'hostinterface.get',
  zabbix_proxies_list: 'proxy.get',
  zabbix_proxy_groups_list: 'proxygroup.get',
  zabbix_web_scenarios_list: 'httptest.get',
  zabbix_services_list: 'service.get',
  zabbix_slas_list: 'sla.get',
  zabbix_sla_sli_get: 'sla.getsli',
  zabbix_dashboards_list: 'dashboard.get',
  zabbix_auditlog_list: 'auditlog.get',
};

describe('every tool calls exactly its Zabbix method', () => {
  it.each(Object.entries(EXPECTED_METHODS))('%s -> %s', async (name, method) => {
    const { calls, apiCalls } = mockZabbix({ [method]: () => (method === 'apiinfo.version' ? '7.0.5' : []) });
    const required = ALL_TOOL_DEFS.find((d) => d.tool.name === name)!.tool.inputSchema.required ?? [];
    const res = await ts.dispatch(name, Object.fromEntries(required.map((k) => [k, '1'])));
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(calls.every((c) => c.url === FAKE_API_URL && c.method === 'POST')).toBe(true);
    if (method === 'apiinfo.version') {
      expect(calls).toHaveLength(1);
      expect(calls[0].body.params).toEqual([]);
    } else {
      expect(apiCalls().map((c) => c.body.method)).toEqual([method]);
    }
  });
});

describe('parameters go on the wire as JSON-RPC params', () => {
  it('ID and integer lists are JSON arrays (deduplicated), not query strings', async () => {
    const params = await paramsFor('zabbix_problems_list', { hostids: ['10084', 10085, '10084'], groupids: ['2'], severities: [4, 5] });
    expect(params).toEqual({ hostids: ['10084', '10085'], groupids: ['2'], severities: [4, 5], limit: DEFAULT_LIMIT });
  });

  it('tags, search, and filter objects pass through validated', async () => {
    const params = await paramsFor('zabbix_hosts_list', {
      tags: [{ tag: 'customer', value: 'contoso', operator: 1 }, { tag: 'site' }],
      evaltype: 2,
      search: { name: 'web' },
      filter: { status: 0, host: ['web01', 'web02'] },
      searchWildcardsEnabled: true,
      output: ['hostid', 'name'],
      selectHostGroups: ['name'],
      selectInterfaces: 'count',
    });
    expect(params).toEqual({
      tags: [{ tag: 'customer', value: 'contoso', operator: 1 }, { tag: 'site' }],
      evaltype: 2,
      search: { name: 'web' },
      filter: { status: 0, host: ['web01', 'web02'] },
      searchWildcardsEnabled: true,
      output: ['hostid', 'name'],
      selectHostGroups: ['name'],
      selectInterfaces: 'count',
      limit: DEFAULT_LIMIT,
    });
  });

  it('flag parameters are sent only when true (Zabbix treats any value as set)', async () => {
    expect(await paramsFor('zabbix_triggers_list', { only_true: true, monitored: false, skipDependent: true })).toEqual({
      only_true: true,
      skipDependent: true,
      limit: DEFAULT_LIMIT,
    });
  });

  it('boolean parameters keep false (acknowledged=false means only unacknowledged)', async () => {
    expect(await paramsFor('zabbix_problems_list', { acknowledged: false, recent: true })).toEqual({ acknowledged: false, recent: true, limit: DEFAULT_LIMIT });
  });

  it('time parameters accept Unix seconds or ISO 8601', async () => {
    const params = await paramsFor('zabbix_events_list', { time_from: 1762646400, time_till: '2025-11-09T12:00:00Z' });
    expect(params).toMatchObject({ time_from: 1762646400, time_till: 1762689600 });
  });

  it('sla.getsli sends its documented params and no limit', async () => {
    expect(await paramsFor('zabbix_sla_sli_get', { slaid: '3', periods: 12, serviceids: ['5'] })).toEqual({ slaid: '3', periods: 12, serviceids: ['5'] });
  });
});

describe('pagination is passed through, never automated', () => {
  it('keyset and sort parameters reach Zabbix unchanged, in one call', async () => {
    const params = await paramsFor('zabbix_problems_list', { eventid_till: '991200', sortfield: 'eventid', sortorder: 'DESC', limit: 50 });
    expect(params).toEqual({ eventid_till: '991200', sortfield: 'eventid', sortorder: 'DESC', limit: 50 });
  });

  it('history pages by time range', async () => {
    const params = await paramsFor('zabbix_history_get', { history: 0, itemids: ['23296'], time_from: 100, time_till: 200, sortfield: ['clock'], sortorder: 'ASC' });
    expect(params).toEqual({ history: 0, itemids: ['23296'], time_from: 100, time_till: 200, sortfield: ['clock'], sortorder: 'ASC', limit: DEFAULT_LIMIT });
  });

  it(`caps limit at ${MAX_LIMIT}`, async () => {
    expect((await paramsFor('zabbix_events_list', { limit: 100000 })).limit).toBe(MAX_LIMIT);
  });

  it('applies no default limit when counting', async () => {
    expect(await paramsFor('zabbix_hosts_list', { countOutput: true })).toEqual({ countOutput: true });
  });

  it('returns exactly what Zabbix returned (no extra paging calls)', async () => {
    const { apiCalls } = mockZabbix({ 'event.get': () => [{ eventid: '7' }, { eventid: '6' }] });
    const res = await ts.dispatch('zabbix_events_list', { limit: 2 });
    expect(JSON.parse(textOf(res))).toEqual([{ eventid: '7' }, { eventid: '6' }]);
    expect(apiCalls()).toHaveLength(1);
  });
});

describe('validation happens before any request', () => {
  it.each([
    ['../../etc', 'hostids'],
    ['10084/../1', 'hostids'],
    ['%2e%2e', 'hostids'],
    ['1;2', 'hostids'],
    ['-1', 'hostids'],
  ])('rejects ID %j', async (bad, key) => {
    await rejects('zabbix_hosts_list', { [key]: [bad] }, /numeric Zabbix ID/);
  });

  it('rejects a traversal-shaped keyset ID and SLA ID', async () => {
    await rejects('zabbix_problems_list', { eventid_from: '../1' }, /eventid_from.*numeric Zabbix ID/);
    await rejects('zabbix_sla_sli_get', { slaid: '1/../2' }, /slaid.*numeric Zabbix ID/);
    await rejects('zabbix_sla_sli_get', {}, /"slaid" is required/);
  });

  it.each([
    ['zabbix_problems_list', { severities: [6] }, /severities.*0, 1, 2, 3, 4, 5/],
    ['zabbix_problems_list', { source: 1 }, /source.*0, 3, 4/],
    ['zabbix_hosts_list', { evaltype: 1 }, /evaltype.*0, 2/],
    ['zabbix_hosts_list', { sortfield: 'password' }, /sortfield.*hostid, host, name, status/],
    ['zabbix_hosts_list', { sortorder: 'down' }, /ASC or DESC/],
    ['zabbix_hosts_list', { output: 'everything' }, /output.*"extend"/],
    ['zabbix_hosts_list', { selectTags: ['bad field!'] }, /property name/],
    ['zabbix_hosts_list', { filter: { 'a.b': 1 } }, /property name/],
    ['zabbix_hosts_list', { tags: [{ tag: 'x', operator: 9 }] }, /operator/],
    ['zabbix_hosts_list', { tags: [{ tag: 'x', extra: 1 }] }, /unsupported properties: extra/],
    ['zabbix_hosts_list', { monitored_hosts: 'yes' }, /true or false/],
    ['zabbix_hosts_list', { limit: 0 }, /at least 1/],
    ['zabbix_events_list', { time_from: 'yesterday' }, /Unix timestamp/],
    ['zabbix_history_get', { history: 7 }, /history.*0, 1, 2, 3, 4, 5, 6/],
    ['zabbix_sla_sli_get', { slaid: '1', periods: 101 }, /between 1 and 100/],
    ['zabbix_triggers_list', { min_severity: 9 }, /between 0 and 5/],
  ])('%s rejects %j', async (name, args, why) => {
    await rejects(name, args, why);
  });

  it('drops undeclared arguments (e.g. a base URL or method override) before the handler runs', async () => {
    const tool = ALL_TOOL_DEFS.find((d) => d.tool.name === 'zabbix_hosts_list')!.tool;
    expect(pickDeclaredArgs(tool, { hostids: ['1'], baseUrl: 'https://evil.example.net', method: 'script.execute', auth: 'x' })).toEqual({ hostids: ['1'] });
    const params = await paramsFor('zabbix_hosts_list', { method: 'script.execute', scriptid: '1', selectMacros: 'extend' });
    expect(params).toEqual({ limit: DEFAULT_LIMIT });
  });

  it('no tool declares macro, media type, user, or preprocessing selects', () => {
    for (const d of ALL_TOOL_DEFS) {
      for (const key of Object.keys(d.tool.inputSchema.properties ?? {})) {
        expect(key, d.tool.name).not.toMatch(/^select(Macros|Mediatypes|Users|UserGroups|Preprocessing|Items)$/);
      }
    }
  });
});

describe('end to end over MCP (mocked Zabbix)', () => {
  it('lists tools and reads open problems through a real MCP client', async () => {
    const { apiCalls } = mockZabbix({
      'problem.get': () => [{ eventid: '991200', objectid: '13491', name: 'High CPU on web01', severity: '4', acknowledged: '0', clock: '1762689600' }],
    });
    const server = createServer(buildToolset(new Set(['read'])));
    const client = new Client({ name: 'test', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    expect(tools.length).toBe(18);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)).toBe(true);

    const res = await client.callTool({ name: 'zabbix_problems_list', arguments: { severities: [4, 5], sortfield: 'eventid', sortorder: 'DESC', limit: 25 } });
    expect(res.isError).toBeFalsy();
    const content = res.content as Array<{ type: string; text: string }>;
    expect(JSON.parse(content[0].text)).toEqual([
      { eventid: '991200', objectid: '13491', name: 'High CPU on web01', severity: '4', acknowledged: '0', clock: '1762689600' },
    ]);
    expect(apiCalls()[0].body).toMatchObject({ method: 'problem.get', params: { severities: [4, 5], sortfield: 'eventid', sortorder: 'DESC', limit: 25 } });
    expect(apiCalls()[0].headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    await client.close();
  });
});
