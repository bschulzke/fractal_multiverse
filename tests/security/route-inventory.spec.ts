// ASVS v5.0.0-8.1.1: access rules are documented for every function.
// Contract: in the Testing environment, GET /api/test/endpoints lists every
// routed endpoint as [{ "method": "GET", "route": "/api/health" }, …], one
// entry per method ("*" when the endpoint accepts any method), read from the
// app's own endpoint data sources.
import { ApiClient, describe } from '../acceptance/support/api.ts';
import { newClientIp } from '../acceptance/support/ids.ts';
import { expect, test } from '../acceptance/support/test.ts';
import { entryKey, matrix } from './authorization-matrix.ts';

test('every endpoint the app serves has an authorization-matrix entry, and every entry is served', async () => {
  const api = await ApiClient.create(newClientIp());
  const res = await api.call('GET', '/api/test/endpoints');
  expect(res.status, `GET /api/test/endpoints: got ${describe(res)}`).toBe(200);
  expect(res.contentType, `GET /api/test/endpoints should list endpoints as JSON, got ${describe(res)}`).toContain('application/json');
  const endpoints = res.json as { method: string; route: string }[];
  expect(Array.isArray(endpoints) && endpoints.length > 0, 'a non-empty list of endpoints').toBe(true);

  const served = new Set(endpoints.map((e) => entryKey(e.method, e.route)));
  const documented = new Set(matrix.map((e) => entryKey(e.method, e.route)));
  expect([...served].filter((k) => !documented.has(k)), 'endpoints with no matrix entry').toEqual([]);
  expect([...documented].filter((k) => !served.has(k)), 'matrix entries the app does not serve').toEqual([]);
});
