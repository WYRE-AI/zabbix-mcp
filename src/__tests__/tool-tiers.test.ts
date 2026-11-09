import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TIERS, narrowTiers, parseToolTiers } from '../config.js';
import { ALL_TOOL_DEFS, buildToolset, getDefaultToolset, resetToolsets } from '../tools/index.js';
import { textOf } from './helpers.js';

const SENSITIVE = ['zabbix_history_get', 'zabbix_host_interfaces_list', 'zabbix_items_list'];

afterEach(() => {
  delete process.env.ZABBIX_ENABLE_SENSITIVE_TOOLS;
  resetToolsets();
});

describe('tool surface', () => {
  it('defines exactly 21 tools, all read tier, all read-only annotated', () => {
    expect(ALL_TOOL_DEFS).toHaveLength(21);
    for (const d of ALL_TOOL_DEFS) {
      expect(d.tier, d.tool.name).toBe('read');
      expect(d.tool.annotations, d.tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
      expect(d.tool.inputSchema.additionalProperties, d.tool.name).toBe(false);
    }
  });

  it('names are unique and follow zabbix_<area>_<action>', () => {
    const names = ALL_TOOL_DEFS.map((d) => d.tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^zabbix_[a-z]+(_[a-z]+)*_(list|get|version)$/);
  });

  it('every tool maps to a distinct read method', () => {
    const methods = ALL_TOOL_DEFS.map((d) => d.method);
    expect(new Set(methods).size).toBe(21);
    for (const m of methods) expect(m).toMatch(/\.(get|getsli|version)$/);
  });

  it('item.get, history.get, and hostinterface.get are opt-in only', () => {
    expect(ALL_TOOL_DEFS.filter((d) => d.sensitive).map((d) => d.tool.name).sort()).toEqual(SENSITIVE);
    const defaults = getDefaultToolset().tools.map((t) => t.name);
    expect(defaults).toHaveLength(18);
    for (const n of SENSITIVE) expect(defaults).not.toContain(n);

    resetToolsets();
    process.env.ZABBIX_ENABLE_SENSITIVE_TOOLS = '1';
    expect(getDefaultToolset().tools).toHaveLength(21);

    resetToolsets();
    process.env.ZABBIX_ENABLE_SENSITIVE_TOOLS = 'true';
    expect(getDefaultToolset().tools).toHaveLength(18);
  });

  it('an opt-in tool that is not enabled is indistinguishable from an unknown one', async () => {
    const res = await buildToolset(new Set(['read']), { sensitive: false }).dispatch('zabbix_history_get', {});
    expect(textOf(res)).toBe('Error: Unknown tool: zabbix_history_get');
  });
});

describe('tiers', () => {
  it('defaults to read', () => {
    expect([...DEFAULT_TIERS]).toEqual(['read']);
    expect([...parseToolTiers(undefined)]).toEqual(['read']);
    expect([...parseToolTiers('  ')]).toEqual(['read']);
  });

  it('rejects unknown tier names loudly', () => {
    expect(() => parseToolTiers('read,write')).toThrow(/Invalid ZABBIX_TOOL_TIERS/);
  });

  it('the tier header can only narrow; a present-but-empty header means zero tools', () => {
    const configured = parseToolTiers('read');
    expect([...narrowTiers(configured, undefined)]).toEqual(['read']);
    expect([...narrowTiers(configured, 'read,admin')]).toEqual(['read']);
    expect([...narrowTiers(configured, '')]).toEqual([]);
    expect([...narrowTiers(configured, ' , ')]).toEqual([]);
    expect([...narrowTiers(configured, 'write')]).toEqual([]);
    expect(buildToolset(narrowTiers(configured, '')).tools).toEqual([]);
  });

  it('a tool outside the enabled tiers is indistinguishable from an unknown one', async () => {
    const res = await buildToolset(new Set()).dispatch('zabbix_hosts_list', {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe('Error: Unknown tool: zabbix_hosts_list');
  });
});
