// ASVS v5.0.0-8.2.1: every non-public endpoint, called anonymously, returns 401.
import { ApiClient, describe } from '../acceptance/support/api.ts';
import { newClientIp, randomUUID } from '../acceptance/support/ids.ts';
import { newValidKey } from '../acceptance/support/fake-anthropic.ts';
import { expect, test } from '../acceptance/support/test.ts';
import { matrix, pathFor } from './authorization-matrix.ts';

test('every non-public endpoint returns 401 to an anonymous caller', async () => {
  const api = await ApiClient.create(newClientIp());
  const validKey = await newValidKey();
  const failures: string[] = [];
  for (const entry of matrix.filter((e) => e.access !== 'public')) {
    const path = pathFor(entry, randomUUID());
    const res = await api.call(entry.method, path, entry.body?.({ validKey }));
    if (res.status !== 401) failures.push(`${entry.method} ${path}: expected 401, got ${describe(res)}`);
  }
  expect(failures, 'non-public endpoints that did not answer 401').toEqual([]);
});
