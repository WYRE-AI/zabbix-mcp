import { ZabbixAuthError } from './types.js';

/**
 * Zabbix API tokens are 64 hex characters (Users > API tokens); session ids
 * from user.login are 32. Anything outside 32-128 alphanumerics is refused
 * before a request is built, so a pasted header or placeholder never reaches
 * the frontend. Error messages never echo the value.
 */
const TOKEN_SHAPE = /^[A-Za-z0-9]{32,128}$/;

export function validateApiToken(raw: string | undefined): string {
  const token = (raw ?? '').trim();
  if (!token) throw new ZabbixAuthError('No Zabbix API token provided.');
  if (!TOKEN_SHAPE.test(token)) {
    throw new ZabbixAuthError('The value provided is not a valid Zabbix API token (expected the 64-character token from Users > API tokens).');
  }
  if (/^(.)\1+$/.test(token)) throw new ZabbixAuthError('The Zabbix API token looks like a placeholder.');
  return token;
}
