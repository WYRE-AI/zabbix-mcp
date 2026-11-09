/**
 * Builds a read-only tool from a declarative description of one Zabbix API
 * method, so every tool validates and sends parameters the same way:
 * - IDs are numeric strings (Zabbix IDs); anything else is refused;
 * - arrays go on the wire as JSON arrays inside `params`;
 * - `flag` params are sent only when true (Zabbix treats any value, even
 *   false, as "set" for flag-type parameters);
 * - `limit` is capped at MAX_LIMIT and defaults to DEFAULT_LIMIT on paged
 *   methods; paging (eventid_from/eventid_till, time ranges, sortfield,
 *   sortorder) is passed through unchanged and never automated;
 * - enums, field names, and object keys are validated before any request.
 */
import type { Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { zabbixCall } from '../client.js';
import { DEFAULT_LIMIT, MAX_LIMIT } from '../config.js';
import { ArgumentError } from '../types.js';
import type { ToolArgs, ToolDef } from './types.js';

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

type Common = { description: string; required?: boolean };

export type Param =
  | (Common & { type: 'id' })
  | (Common & { type: 'ids' })
  | (Common & { type: 'string' })
  | (Common & { type: 'integer'; minimum: number; maximum: number })
  | (Common & { type: 'intEnum'; values: readonly number[] })
  | (Common & { type: 'intList'; values: readonly number[] })
  | (Common & { type: 'boolean' })
  | (Common & { type: 'flag' })
  | (Common & { type: 'time' })
  | (Common & { type: 'tags' })
  | (Common & { type: 'object' })
  | (Common & { type: 'output' })
  | (Common & { type: 'select' })
  | (Common & { type: 'sortfield'; values: readonly string[] })
  | (Common & { type: 'sortorder' })
  | (Common & { type: 'limit' });

export interface MethodSpec {
  name: string;
  description: string;
  /** Zabbix API method, e.g. `host.get`. Must be on the client's READ_METHODS allowlist. */
  method: string;
  params?: Record<string, Param>;
  /** Apply DEFAULT_LIMIT when the caller sets neither limit nor countOutput. */
  paged?: boolean;
  /** Opt-in only (ZABBIX_ENABLE_SENSITIVE_TOOLS=1). */
  sensitive?: boolean;
  /** Send `params` as an empty array (apiinfo.version) instead of an object. */
  emptyArrayParams?: boolean;
}

const MAX_STRING = 255;
const MAX_IDS = 500;
const MAX_FIELDS = 100;
const MAX_TAGS = 50;
const MAX_OBJECT_KEYS = 20;
const ID = /^[0-9]{1,20}$/;
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TAG_OPERATORS = [0, 1, 2, 3, 4, 5] as const;

const idSchema = { type: 'string', pattern: ID.source, description: 'Zabbix object ID (digits).' };
const fieldList = { type: 'array', maxItems: MAX_FIELDS, items: { type: 'string', pattern: FIELD.source } };

function schemaFor(p: Param): Record<string, unknown> {
  const d = p.description;
  switch (p.type) {
    case 'id':
      return { ...idSchema, description: d };
    case 'ids':
      return { type: 'array', description: d, maxItems: MAX_IDS, items: idSchema };
    case 'string':
      return { type: 'string', description: d, maxLength: MAX_STRING };
    case 'integer':
      return { type: 'integer', description: d, minimum: p.minimum, maximum: p.maximum };
    case 'intEnum':
      return { type: 'integer', description: d, enum: [...p.values] };
    case 'intList':
      return { type: 'array', description: d, maxItems: p.values.length, items: { type: 'integer', enum: [...p.values] } };
    case 'boolean':
    case 'flag':
      return { type: 'boolean', description: d };
    case 'time':
      return { description: d, anyOf: [{ type: 'integer', minimum: 0 }, { type: 'string', maxLength: 40 }] };
    case 'tags':
      return {
        type: 'array',
        description: d,
        maxItems: MAX_TAGS,
        items: {
          type: 'object',
          properties: {
            tag: { type: 'string', maxLength: MAX_STRING },
            value: { type: 'string', maxLength: MAX_STRING },
            operator: { type: 'integer', enum: [...TAG_OPERATORS], description: '0 contains (default), 1 equals, 2 does not contain, 3 does not equal, 4 exists, 5 does not exist.' },
          },
          required: ['tag'],
          additionalProperties: false,
        },
      };
    case 'object':
      return {
        type: 'object',
        description: d,
        maxProperties: MAX_OBJECT_KEYS,
        additionalProperties: {
          anyOf: [
            { type: 'string', maxLength: MAX_STRING },
            { type: 'number' },
            { type: 'array', maxItems: MAX_IDS, items: { anyOf: [{ type: 'string', maxLength: MAX_STRING }, { type: 'number' }] } },
          ],
        },
      };
    case 'output':
      return { description: d, anyOf: [{ type: 'string', enum: ['extend'] }, fieldList] };
    case 'select':
      return { description: d, anyOf: [{ type: 'string', enum: ['extend', 'count'] }, fieldList] };
    case 'sortfield':
      return {
        description: d,
        anyOf: [
          { type: 'string', enum: [...p.values] },
          { type: 'array', maxItems: p.values.length, items: { type: 'string', enum: [...p.values] } },
        ],
      };
    case 'sortorder':
      return { type: 'string', description: d, enum: ['ASC', 'DESC'] };
    case 'limit':
      return { type: 'integer', description: d, minimum: 1, maximum: MAX_LIMIT };
  }
}

function checkId(value: unknown, key: string): string {
  const s = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!ID.test(s)) throw new ArgumentError(`"${key}" must be a numeric Zabbix ID (digits only).`);
  return s;
}

function checkString(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new ArgumentError(`"${key}" must be a non-empty string.`);
  if (value.length > MAX_STRING) throw new ArgumentError(`"${key}" is too long (max ${MAX_STRING}).`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new ArgumentError(`"${key}" must not contain control characters.`);
  return value;
}

function checkInt(value: unknown, key: string): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) throw new ArgumentError(`"${key}" must be an integer.`);
  return n;
}

function checkArray(value: unknown, key: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new ArgumentError(`"${key}" must be an array.`);
  if (value.length > max) throw new ArgumentError(`"${key}" accepts at most ${max} values.`);
  return value;
}

function checkField(value: unknown, key: string): string {
  if (typeof value !== 'string' || !FIELD.test(value)) throw new ArgumentError(`"${key}" must be a Zabbix property name (letters, digits, underscore).`);
  return value;
}

function checkFieldList(value: unknown, key: string, keywords: readonly string[]): string | string[] {
  if (typeof value === 'string') {
    if (!keywords.includes(value)) throw new ArgumentError(`"${key}" must be ${keywords.map((k) => `"${k}"`).join(' or ')}, or an array of property names.`);
    return value;
  }
  return checkArray(value, key, MAX_FIELDS).map((f, i) => checkField(f, `${key}[${i}]`));
}

/** Unix seconds, or an ISO 8601 date/time converted to Unix seconds. */
function checkTime(value: unknown, key: string): number {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0) throw new ArgumentError(`"${key}" must be a non-negative Unix timestamp in seconds.`);
    return value;
  }
  if (typeof value === 'string' && /^\d{1,12}$/.test(value.trim())) return Number(value.trim());
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value.trim())) {
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms) && ms >= 0) return Math.floor(ms / 1000);
  }
  throw new ArgumentError(`"${key}" must be a Unix timestamp in seconds or an ISO 8601 date/time (e.g. 2026-11-01T00:00:00Z).`);
}

function checkTags(value: unknown, key: string): Array<Record<string, string | number>> {
  return checkArray(value, key, MAX_TAGS).map((raw, i) => {
    const k = `${key}[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ArgumentError(`"${k}" must be an object with "tag" and optional "value" and "operator".`);
    const t = raw as Record<string, unknown>;
    const extra = Object.keys(t).filter((p) => !['tag', 'value', 'operator'].includes(p));
    if (extra.length) throw new ArgumentError(`"${k}" has unsupported properties: ${extra.join(', ')}.`);
    const out: Record<string, string | number> = { tag: checkString(t.tag, `${k}.tag`) };
    if (t.value !== undefined) {
      if (typeof t.value !== 'string' || t.value.length > MAX_STRING) throw new ArgumentError(`"${k}.value" must be a string (max ${MAX_STRING}).`);
      out.value = t.value;
    }
    if (t.operator !== undefined) {
      const op = checkInt(t.operator, `${k}.operator`);
      if (!(TAG_OPERATORS as readonly number[]).includes(op)) throw new ArgumentError(`"${k}.operator" must be one of: ${TAG_OPERATORS.join(', ')}.`);
      out.operator = op;
    }
    return out;
  });
}

function checkScalar(value: unknown, key: string): string | number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length <= MAX_STRING) return value;
  throw new ArgumentError(`"${key}" values must be strings (max ${MAX_STRING}) or numbers.`);
}

function checkObject(value: unknown, key: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ArgumentError(`"${key}" must be an object of property name to value.`);
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_OBJECT_KEYS) throw new ArgumentError(`"${key}" accepts at most ${MAX_OBJECT_KEYS} properties.`);
  const out: Record<string, unknown> = {};
  for (const [prop, v] of entries) {
    const name = checkField(prop, `${key} property`);
    out[name] = Array.isArray(v) ? checkArray(v, `${key}.${name}`, MAX_IDS).map((x, i) => checkScalar(x, `${key}.${name}[${i}]`)) : checkScalar(v, `${key}.${name}`);
  }
  return out;
}

/** Validates one argument. Returns undefined when nothing should be sent (an unset flag or an empty list). */
export function wireValue(key: string, p: Param, value: unknown): unknown {
  switch (p.type) {
    case 'id':
      return checkId(value, key);
    case 'ids': {
      const ids = checkArray(value, key, MAX_IDS).map((v, i) => checkId(v, `${key}[${i}]`));
      return ids.length ? [...new Set(ids)] : undefined;
    }
    case 'string':
      return checkString(value, key);
    case 'integer': {
      const n = checkInt(value, key);
      if (n < p.minimum || n > p.maximum) throw new ArgumentError(`"${key}" must be between ${p.minimum} and ${p.maximum}.`);
      return n;
    }
    case 'intEnum': {
      const n = checkInt(value, key);
      if (!p.values.includes(n)) throw new ArgumentError(`"${key}" must be one of: ${p.values.join(', ')}.`);
      return n;
    }
    case 'intList': {
      const list = checkArray(value, key, p.values.length).map((v, i) => {
        const n = checkInt(v, `${key}[${i}]`);
        if (!p.values.includes(n)) throw new ArgumentError(`"${key}" entries must be one of: ${p.values.join(', ')}.`);
        return n;
      });
      return list.length ? [...new Set(list)] : undefined;
    }
    case 'boolean':
      if (typeof value !== 'boolean') throw new ArgumentError(`"${key}" must be true or false.`);
      return value;
    case 'flag':
      if (typeof value !== 'boolean') throw new ArgumentError(`"${key}" must be true or false.`);
      return value ? true : undefined;
    case 'time':
      return checkTime(value, key);
    case 'tags':
      return checkTags(value, key);
    case 'object':
      return checkObject(value, key);
    case 'output':
      return checkFieldList(value, key, ['extend']);
    case 'select':
      return checkFieldList(value, key, ['extend', 'count']);
    case 'sortfield': {
      const check = (v: unknown, k: string) => {
        if (typeof v !== 'string' || !p.values.includes(v)) throw new ArgumentError(`"${k}" must be one of: ${p.values.join(', ')}.`);
        return v;
      };
      return typeof value === 'string' ? check(value, key) : checkArray(value, key, p.values.length).map((v, i) => check(v, `${key}[${i}]`));
    }
    case 'sortorder':
      if (value !== 'ASC' && value !== 'DESC') throw new ArgumentError(`"${key}" must be ASC or DESC.`);
      return value;
    case 'limit': {
      const n = checkInt(value, key);
      if (n < 1) throw new ArgumentError(`"${key}" must be at least 1.`);
      return Math.min(n, MAX_LIMIT);
    }
  }
}

/** Validates the declared arguments and returns the JSON-RPC `params` object. */
export function buildParams(spec: MethodSpec, args: ToolArgs): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(spec.params ?? {})) {
    const value = args[key];
    if (value === undefined || value === null) {
      if (p.required) throw new ArgumentError(`"${key}" is required.`);
      continue;
    }
    const wire = wireValue(key, p, value);
    if (wire !== undefined) params[key] = wire;
  }
  if (spec.paged && params.limit === undefined && params.countOutput !== true) params.limit = DEFAULT_LIMIT;
  return params;
}

export function methodTool(spec: MethodSpec): ToolDef {
  const params = spec.params ?? {};
  const properties: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(params)) properties[key] = schemaFor(p);
  const required = Object.entries(params)
    .filter(([, p]) => p.required)
    .map(([key]) => key);

  const tool: Tool = {
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false } as Tool['inputSchema'],
    annotations: READ_ONLY,
  };

  return {
    tier: 'read',
    sensitive: spec.sensitive === true,
    method: spec.method,
    tool,
    handler: (args, creds) => zabbixCall(creds, spec.method, spec.emptyArrayParams ? [] : buildParams(spec, args)),
  };
}
