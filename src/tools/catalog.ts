/**
 * The 21 Zabbix API read methods this server exposes, one tool each, all
 * read tier. Parameter names, types, and enums follow the Zabbix 8.0 API
 * reference (manual/api/reference/<object>/get); review changes against it.
 *
 * Deliberately not exposed even though the docs list them: selectMacros
 * (user macros often hold passwords), selectItems on hosts/templates (raw
 * item values), selectMediatypes/selectUsers on alerts and dashboards (media
 * type credentials, user PII), and selectPreprocessing on items (scripts).
 */
import { MAX_LIMIT } from '../config.js';
import { methodTool, type MethodSpec, type Param } from './method.js';
import type { ToolDef } from './types.js';

// ---- shared parameters ----------------------------------------------------

const ids = (what: string): Param => ({ type: 'ids', description: `Only return ${what} with these IDs.` });
const idsOf = (description: string): Param => ({ type: 'ids', description });
const select = (description: string): Param => ({ type: 'select', description: `${description} "extend" for all properties, "count" where supported, or an array of property names.` });
const flag = (description: string): Param => ({ type: 'flag', description: `${description} Sent only when true.` });
const bool = (description: string): Param => ({ type: 'boolean', description });
const time = (description: string): Param => ({ type: 'time', description: `${description} Unix seconds or ISO 8601.` });

const SEVERITIES = [0, 1, 2, 3, 4, 5] as const;
const SEVERITY_NOTE = '0 not classified, 1 information, 2 warning, 3 average, 4 high, 5 disaster';
const severities: Param = { type: 'intList', values: SEVERITIES, description: `Only these severities (${SEVERITY_NOTE}).` };
const evaltype: Param = { type: 'intEnum', values: [0, 2], description: 'Tag evaluation: 0 And/Or (default), 2 Or.' };
const tags = (what: string): Param => ({ type: 'tags', description: `Only ${what} with these tags, e.g. [{"tag":"customer","value":"contoso","operator":1}].` });

/** Common get parameters (output, count, search/filter, sort, limit). */
function listParams(sortfields: readonly string[], opts: { search?: boolean } = {}): Record<string, Param> {
  const out: Record<string, Param> = {
    output: { type: 'output', description: 'Properties to return: "extend" for all, or an array of property names. Fewer properties keep responses small.' },
    countOutput: bool('Return only the number of matching objects instead of the objects.'),
    limit: { type: 'limit', description: `Maximum objects to return (1-${MAX_LIMIT}; larger values are capped; defaults to 100). Zabbix has no offset paging: page by ID or time range.` },
    sortfield: { type: 'sortfield', values: sortfields, description: `Sort by: ${sortfields.join(', ')}.` },
    sortorder: { type: 'sortorder', description: 'Sort direction: ASC or DESC.' },
    filter: { type: 'object', description: 'Exact-match filter: property name to value or array of values, e.g. {"status": 0}.' },
  };
  if (opts.search !== false) {
    out.search = { type: 'object', description: 'Case-insensitive substring search: property name to string, e.g. {"name": "web"}.' };
    out.searchByAny = bool('Match any search criterion instead of all.');
    out.startSearch = bool('Search only from the start of the value.');
    out.excludeSearch = bool('Return objects that do NOT match the search.');
    out.searchWildcardsEnabled = bool('Allow * wildcards in search values.');
  }
  return out;
}

// ---- methods --------------------------------------------------------------

const METHODS: MethodSpec[] = [
  {
    name: 'zabbix_api_version',
    method: 'apiinfo.version',
    description: 'Get the Zabbix API version of this frontend (e.g. "7.0.5"). Sent without credentials; use it to test the connection. Features differ by version (proxy groups need 7.0+).',
    emptyArrayParams: true,
  },
  {
    name: 'zabbix_hosts_list',
    method: 'host.get',
    paged: true,
    description:
      'List or search monitored hosts with optional host groups, interfaces, tags, inventory, and linked templates. Use groupids to scope to one customer/site. Example: {"search":{"name":"web"},"selectHostGroups":["name"],"limit":50}.',
    params: {
      hostids: ids('hosts'),
      groupids: idsOf('Only hosts in these host groups.'),
      proxyids: idsOf('Only hosts monitored by these proxies.'),
      templateids: idsOf('Only hosts linked to these templates.'),
      maintenanceids: idsOf('Only hosts affected by these maintenances.'),
      monitored_hosts: flag('Only monitored (enabled) hosts.'),
      with_triggers: flag('Only hosts that have triggers.'),
      withProblemsSuppressed: bool('Only hosts with suppressed problems (true).'),
      severities: { ...severities, description: `Only hosts with problems of these severities (${SEVERITY_NOTE}).` },
      evaltype,
      tags: tags('hosts'),
      searchInventory: { type: 'object', description: 'Case-insensitive search on inventory fields, e.g. {"os": "windows"}.' },
      selectHostGroups: select('Include host groups.'),
      selectInterfaces: select('Include host interfaces.'),
      selectTags: select('Include host tags.'),
      selectInventory: select('Include inventory data.'),
      selectParentTemplates: select('Include linked templates.'),
      ...listParams(['hostid', 'host', 'name', 'status']),
    },
  },
  {
    name: 'zabbix_hostgroups_list',
    method: 'hostgroup.get',
    paged: true,
    description: 'List host groups. MSPs usually map one host group per customer or site; use the group IDs to scope other calls.',
    params: {
      groupids: ids('host groups'),
      hostids: idsOf('Only host groups that contain these hosts.'),
      maintenanceids: idsOf('Only host groups affected by these maintenances.'),
      with_hosts: flag('Only host groups that contain hosts.'),
      with_monitored_hosts: flag('Only host groups that contain monitored hosts.'),
      with_triggers: flag('Only host groups that contain hosts with triggers.'),
      selectHosts: select('Include the hosts in each group.'),
      ...listParams(['groupid', 'name']),
    },
  },
  {
    name: 'zabbix_problems_list',
    method: 'problem.get',
    paged: true,
    description:
      'List current problems (unresolved, or recently resolved with recent=true) for NOC triage, newest first with sortfield "eventid" and sortorder "DESC". Page with eventid_till (older) or eventid_from (newer). Use zabbix_events_list for history.',
    params: {
      eventids: ids('problems'),
      groupids: idsOf('Only problems from objects in these host groups.'),
      hostids: idsOf('Only problems from these hosts.'),
      objectids: idsOf('Only problems created by these objects (e.g. trigger IDs).'),
      source: { type: 'intEnum', values: [0, 3, 4], description: 'Problem source: 0 trigger (default), 3 internal, 4 service.' },
      object: { type: 'intEnum', values: [0, 4, 5, 6], description: 'Object type: 0 trigger (default), 4 item, 5 LLD rule, 6 service.' },
      acknowledged: bool('true: only acknowledged; false: only unacknowledged.'),
      suppressed: bool('true: only suppressed; false: only unsuppressed.'),
      symptom: bool('true: only symptom problems; false: only cause problems.'),
      severities,
      evaltype,
      tags: tags('problems'),
      recent: bool('true: also return problems resolved within the OK period.'),
      eventid_from: { type: 'id', description: 'Only problems with event ID >= this (keyset paging).' },
      eventid_till: { type: 'id', description: 'Only problems with event ID <= this (keyset paging).' },
      time_from: time('Only problems created at or after this time.'),
      time_till: time('Only problems created at or before this time.'),
      selectAcknowledges: select('Include problem updates (acknowledgements, messages, severity changes).'),
      selectTags: select('Include problem tags.'),
      selectSuppressionData: select('Include active maintenances and manual suppressions.'),
      ...listParams(['eventid']),
    },
  },
  {
    name: 'zabbix_events_list',
    method: 'event.get',
    paged: true,
    description:
      'List event history: problem and recovery events, with acknowledgement history and generated alerts. Bound it with time_from/time_till or eventid_from/eventid_till and page by event ID.',
    params: {
      eventids: ids('events'),
      groupids: idsOf('Only events from objects in these host groups.'),
      hostids: idsOf('Only events from these hosts.'),
      objectids: idsOf('Only events created by these objects (e.g. trigger IDs).'),
      source: { type: 'intEnum', values: [0, 1, 2, 3, 4], description: 'Event source: 0 trigger (default), 1 discovery, 2 autoregistration, 3 internal, 4 service.' },
      object: {
        type: 'intEnum',
        values: [0, 1, 2, 3, 4, 5, 6],
        description: 'Object type: 0 trigger (default), 1 discovered host, 2 discovered service, 3 autoregistered host, 4 item, 5 LLD rule, 6 service.',
      },
      acknowledged: bool('true: only acknowledged events.'),
      suppressed: bool('true: only suppressed events.'),
      symptom: bool('true: only symptom events.'),
      severities,
      evaltype,
      tags: tags('events'),
      value: { type: 'intList', values: [0, 1, 2, 3], description: 'Only events with these values (trigger events: 0 OK, 1 problem).' },
      eventid_from: { type: 'id', description: 'Only events with ID >= this (keyset paging).' },
      eventid_till: { type: 'id', description: 'Only events with ID <= this (keyset paging).' },
      time_from: time('Only events created at or after this time.'),
      time_till: time('Only events created at or before this time.'),
      selectAcknowledges: select('Include event updates (acknowledgements).'),
      selectAlerts: select('Include alerts generated by the event.'),
      selectHosts: select('Include hosts.'),
      selectTags: select('Include event tags.'),
      selectSuppressionData: select('Include suppression data.'),
      ...listParams(['eventid', 'objectid', 'clock']),
    },
  },
  {
    name: 'zabbix_triggers_list',
    method: 'trigger.get',
    paged: true,
    description:
      'List trigger definitions and state. For triggers currently in problem use {"only_true":true,"monitored":true,"skipDependent":true,"expandDescription":true,"filter":{"value":1}}. min_severity filters by priority.',
    params: {
      triggerids: ids('triggers'),
      groupids: idsOf('Only triggers on hosts or templates in these groups.'),
      templateids: idsOf('Only triggers on these templates.'),
      hostids: idsOf('Only triggers on these hosts.'),
      itemids: idsOf('Only triggers that use these items.'),
      maintenanceids: idsOf('Only triggers affected by these maintenances.'),
      host: { type: 'string', description: 'Only triggers on the host with this technical name.' },
      group: { type: 'string', description: 'Only triggers on hosts in the group with this name.' },
      monitored: flag('Only enabled triggers on monitored hosts with only enabled items.'),
      active: flag('Only enabled triggers on monitored hosts.'),
      maintenance: bool('true: only enabled triggers on hosts in maintenance.'),
      only_true: flag('Only triggers recently in a problem state.'),
      skipDependent: flag('Skip problem triggers that depend on other triggers.'),
      withUnacknowledgedEvents: flag('Only triggers with unacknowledged events.'),
      withLastEventUnacknowledged: flag('Only triggers whose last event is unacknowledged.'),
      min_severity: { type: 'integer', minimum: 0, maximum: 5, description: `Only triggers with severity >= this (${SEVERITY_NOTE}).` },
      lastChangeSince: time('Only triggers whose state changed after this time.'),
      lastChangeTill: time('Only triggers whose state changed before this time.'),
      evaltype,
      tags: tags('triggers'),
      expandDescription: flag('Expand macros in the trigger name.'),
      expandComment: flag('Expand macros in the trigger description.'),
      selectHostGroups: select('Include host groups.'),
      selectHosts: select('Include hosts.'),
      selectLastEvent: select('Include the last significant event.'),
      selectTags: select('Include trigger tags.'),
      selectDependencies: select('Include triggers this trigger depends on.'),
      ...listParams(['triggerid', 'description', 'status', 'priority', 'lastchange', 'hostname']),
    },
  },
  {
    name: 'zabbix_maintenance_list',
    method: 'maintenance.get',
    paged: true,
    description: 'List maintenance windows (active and scheduled) with their hosts, host groups, and time periods. active_since/active_till are Unix seconds.',
    params: {
      maintenanceids: ids('maintenances'),
      groupids: idsOf('Only maintenances assigned to these host groups.'),
      hostids: idsOf('Only maintenances assigned to these hosts.'),
      triggerids: idsOf('Only maintenances assigned to these triggers.'),
      selectHostGroups: select('Include assigned host groups.'),
      selectHosts: select('Include assigned hosts.'),
      selectTimeperiods: select('Include time periods.'),
      selectTags: select('Include problem tags.'),
      ...listParams(['maintenanceid', 'name', 'maintenance_type', 'active_since', 'active_till']),
    },
  },
  {
    name: 'zabbix_items_list',
    method: 'item.get',
    paged: true,
    sensitive: true,
    description:
      'List items (metrics) on hosts with their last value. Opt-in tool: item values can contain log lines or other sensitive text. Scope with hostids and output, e.g. {"hostids":["10084"],"output":["itemid","name","key_","lastvalue","units"]}.',
    params: {
      itemids: ids('items'),
      hostids: idsOf('Only items on these hosts.'),
      groupids: idsOf('Only items on hosts in these groups.'),
      templateids: idsOf('Only items on these templates.'),
      proxyids: idsOf('Only items monitored by these proxies.'),
      interfaceids: idsOf('Only items using these interfaces.'),
      triggerids: idsOf('Only items used in these triggers.'),
      host: { type: 'string', description: 'Only items on the host with this name.' },
      group: { type: 'string', description: 'Only items in the host group with this name.' },
      webitems: flag('Include web scenario items.'),
      monitored: bool('true: only enabled items on monitored hosts.'),
      inherited: bool('true: only items inherited from a template.'),
      templated: bool('true: only items on templates.'),
      with_triggers: bool('true: only items used in triggers.'),
      evaltype,
      tags: tags('items'),
      selectHosts: select('Include hosts.'),
      selectTags: select('Include item tags.'),
      selectTriggers: select('Include triggers using the item.'),
      ...listParams(['itemid', 'name', 'key_', 'delay', 'history', 'trends', 'type', 'status']),
    },
  },
  {
    name: 'zabbix_history_get',
    method: 'history.get',
    paged: true,
    sensitive: true,
    description:
      'Get raw history values for items. Opt-in tool. Set history to the item value type (0 float, 1 character, 2 log, 3 unsigned (default), 4 text, 5 binary, 6 JSON), always pass itemids and a time range, and page by time with sortfield "clock".',
    params: {
      history: { type: 'intEnum', values: [0, 1, 2, 3, 4, 5, 6], description: 'Value type: 0 float, 1 character, 2 log, 3 unsigned (default), 4 text, 5 binary, 6 JSON.' },
      itemids: idsOf('Only history of these items.'),
      hostids: idsOf('Only history of items on these hosts.'),
      time_from: time('Only values received at or after this time.'),
      time_till: time('Only values received at or before this time.'),
      ...listParams(['itemid', 'clock', 'ns']),
    },
  },
  {
    name: 'zabbix_trends_get',
    method: 'trend.get',
    paged: true,
    description: 'Get hourly trend aggregates (num, value_min, value_avg, value_max) for numeric items, for capacity reporting. Pass itemids and a time range.',
    params: {
      itemids: idsOf('Only trends of these items.'),
      time_from: time('Only trends collected at or after this time.'),
      time_till: time('Only trends collected at or before this time.'),
      output: { type: 'output', description: 'Properties to return: "extend" or an array, e.g. ["itemid","clock","value_avg"].' },
      countOutput: bool('Return only the number of trend records.'),
      limit: { type: 'limit', description: `Maximum records to return (1-${MAX_LIMIT}; defaults to 100).` },
    },
  },
  {
    name: 'zabbix_alerts_list',
    method: 'alert.get',
    paged: true,
    description:
      'List alerts (notifications and remote-command results) sent by actions, to check whether someone was paged for an event. status shows sent/failed; error explains failures.',
    params: {
      alertids: ids('alerts'),
      actionids: idsOf('Only alerts generated by these actions.'),
      eventids: idsOf('Only alerts generated by these events.'),
      groupids: idsOf('Only alerts from objects in these host groups.'),
      hostids: idsOf('Only alerts from objects on these hosts.'),
      objectids: idsOf('Only alerts from these objects.'),
      eventsource: { type: 'intEnum', values: [0, 1, 2, 3, 4], description: 'Event source: 0 trigger (default), 1 discovery, 2 autoregistration, 3 internal, 4 service.' },
      eventobject: { type: 'intEnum', values: [0, 1, 2, 3, 4, 5, 6], description: 'Event object type: 0 trigger (default), 1 discovered host, 2 discovered service, 3 autoregistered host, 4 item, 5 LLD rule, 6 service.' },
      time_from: time('Only alerts generated at or after this time.'),
      time_till: time('Only alerts generated at or before this time.'),
      selectHosts: select('Include hosts that triggered the action.'),
      ...listParams(['alertid', 'clock', 'eventid', 'mediatypeid', 'sendto', 'status']),
    },
  },
  {
    name: 'zabbix_templates_list',
    method: 'template.get',
    paged: true,
    description: 'List templates and the hosts they are linked to, for monitoring coverage review.',
    params: {
      templateids: ids('templates'),
      groupids: idsOf('Only templates in these template groups.'),
      parentTemplateids: idsOf('Only templates that these templates are linked to.'),
      hostids: idsOf('Only templates linked to these hosts or templates.'),
      with_items: flag('Only templates that have items.'),
      with_triggers: flag('Only templates that have triggers.'),
      evaltype,
      tags: tags('templates'),
      selectHosts: select('Include linked hosts.'),
      selectTags: select('Include template tags.'),
      selectTemplateGroups: select('Include template groups.'),
      selectParentTemplates: select('Include templates linked to this template.'),
      ...listParams(['hostid', 'host', 'name', 'status']),
    },
  },
  {
    name: 'zabbix_host_interfaces_list',
    method: 'hostinterface.get',
    paged: true,
    sensitive: true,
    description:
      'List agent, SNMP, IPMI, and JMX interfaces with availability (available: 0 unknown, 1 available, 2 unavailable) and last error. Opt-in tool; SNMP community strings and passphrases are redacted.',
    params: {
      interfaceids: ids('interfaces'),
      hostids: idsOf('Only interfaces of these hosts.'),
      itemids: idsOf('Only interfaces used by these items.'),
      triggerids: idsOf('Only interfaces used by items in these triggers.'),
      selectHosts: select('Include hosts.'),
      ...listParams(['interfaceid', 'dns', 'ip']),
    },
  },
  {
    name: 'zabbix_proxies_list',
    method: 'proxy.get',
    paged: true,
    description: 'List proxies (often one per customer site) with last-seen time and state, to spot a site collector that stopped reporting.',
    params: {
      proxyids: ids('proxies'),
      proxy_groupids: idsOf('Only proxies in these proxy groups (Zabbix 7.0+).'),
      selectHosts: select('Include monitored hosts.'),
      selectProxyGroup: select('Include the proxy group (Zabbix 7.0+).'),
      ...listParams(['proxyid', 'name', 'operating_mode']),
    },
  },
  {
    name: 'zabbix_proxy_groups_list',
    method: 'proxygroup.get',
    paged: true,
    description: 'List proxy groups and their HA state (Zabbix 7.0+).',
    params: {
      proxy_groupids: ids('proxy groups'),
      proxyids: idsOf('Only proxy groups that contain these proxies.'),
      selectProxies: select('Include member proxies.'),
      ...listParams(['proxy_groupid', 'name']),
    },
  },
  {
    name: 'zabbix_web_scenarios_list',
    method: 'httptest.get',
    paged: true,
    description: 'List web scenarios (synthetic HTTP checks) with optional steps. Authentication fields and sensitive headers are redacted.',
    params: {
      httptestids: ids('web scenarios'),
      groupids: idsOf('Only web scenarios in these host groups.'),
      hostids: idsOf('Only web scenarios on these hosts.'),
      templateids: idsOf('Only web scenarios on these templates.'),
      monitored: bool('true: only enabled web scenarios on monitored hosts.'),
      inherited: bool('true: only web scenarios inherited from a template.'),
      templated: bool('true: only web scenarios on templates.'),
      expandName: flag('Expand macros in the scenario name.'),
      expandStepName: flag('Expand macros in step names.'),
      evaltype,
      tags: tags('web scenarios'),
      selectHosts: select('Include hosts.'),
      selectSteps: select('Include scenario steps.'),
      selectTags: select('Include tags.'),
      ...listParams(['httptestid', 'name']),
    },
  },
  {
    name: 'zabbix_services_list',
    method: 'service.get',
    paged: true,
    description: 'List business services and their status (-1 OK, otherwise the problem severity), with child/parent services for the service tree.',
    params: {
      serviceids: ids('services'),
      parentids: idsOf('Only services linked to these parent services.'),
      deep_parentids: flag('With parentids, return all direct and indirect children.'),
      childids: idsOf('Only services linked to these child services.'),
      slaids: idsOf('Only services linked to these SLAs.'),
      evaltype,
      tags: tags('services'),
      problem_tags: { type: 'tags', description: 'Only services mapped to these problem tags, e.g. [{"tag":"service","value":"mail","operator":1}].' },
      without_problem_tags: flag('Only services without problem tags.'),
      selectChildren: select('Include child services.'),
      selectParents: select('Include parent services.'),
      selectTags: select('Include service tags.'),
      selectProblemTags: select('Include problem tags.'),
      selectProblemEvents: select('Include problem events affecting the service.'),
      ...listParams(['serviceid', 'name', 'status', 'sortorder', 'created_at']),
    },
  },
  {
    name: 'zabbix_slas_list',
    method: 'sla.get',
    paged: true,
    description: 'List SLA definitions (SLO, period, schedule). Use zabbix_sla_sli_get for compliance figures.',
    params: {
      slaids: ids('SLAs'),
      serviceids: idsOf('Only SLAs matching these services.'),
      selectSchedule: select('Include SLA schedules.'),
      selectExcludedDowntimes: select('Include excluded downtimes.'),
      selectServiceTags: select('Include service tags.'),
      ...listParams(['slaid', 'name', 'period', 'slo', 'effective_date', 'timezone', 'status', 'description']),
    },
  },
  {
    name: 'zabbix_sla_sli_get',
    method: 'sla.getsli',
    description: 'Get SLI (availability) figures for one SLA per reporting period, for customer SLA reports. Give slaid and either periods or a period_from/period_to range.',
    params: {
      slaid: { type: 'id', required: true, description: 'ID of the SLA.' },
      period_from: time('Start of the reporting range (inclusive).'),
      period_to: time('End of the reporting range (inclusive).'),
      periods: { type: 'integer', minimum: 1, maximum: 100, description: 'Number of periods to report (1-100).' },
      serviceids: idsOf('Only these services.'),
    },
  },
  {
    name: 'zabbix_dashboards_list',
    method: 'dashboard.get',
    paged: true,
    description: 'List dashboards (IDs and names) to build deep links into the Zabbix frontend.',
    params: {
      dashboardids: ids('dashboards'),
      selectPages: select('Include dashboard pages and widgets.'),
      ...listParams(['dashboardid']),
    },
  },
  {
    name: 'zabbix_auditlog_list',
    method: 'auditlog.get',
    paged: true,
    description:
      'List audit log records (who changed what, including API calls). Zabbix allows this only for Super admin tokens; with the recommended read-only token it returns a permission error. Filter action/resourcetype via filter, e.g. {"filter":{"resourcetype":4}}.',
    params: {
      auditids: ids('audit records'),
      userids: idsOf('Only records created by these users.'),
      time_from: time('Only records created at or after this time.'),
      time_till: time('Only records created at or before this time.'),
      ...listParams(['auditid', 'userid', 'clock']),
    },
  },
];

export const CATALOG_TOOLS: readonly ToolDef[] = METHODS.map(methodTool);
