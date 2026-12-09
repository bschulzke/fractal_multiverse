// Direct Postgres access, to check and seed database state.
// Column names follow the schema the app creates (server/…/Data/AppDbContext.cs
// as of this PR): quoted PascalCase columns, enums stored as their names.
import { createHmac } from 'node:crypto';
import pg from 'pg';
import { databaseUrl, requiredSetting } from './env.ts';
import { randomUUID } from './ids.ts';

let pool: pg.Pool | undefined;
function db(): pg.Pool {
  pool ??= new pg.Pool({ connectionString: databaseUrl(), max: 4, allowExitOnIdle: true });
  return pool;
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db().query<T>(sql, params)).rows;
}

export interface UserRow {
  Id: string;
  Provider: string;
  ProviderUserId: string;
  Email: string;
  CreatedAt: Date;
  ActivatedAt: Date | null;
}

export interface ApiKeyRow {
  UserId: string;
  KeyHash: Buffer;
  EncryptedKey: string;
  KeyHint: string;
  ValidatedAt: Date;
}

export async function usersWithEmail(email: string): Promise<UserRow[]> {
  return query<UserRow>(`SELECT * FROM users WHERE lower("Email") = lower($1)`, [email]);
}

export async function userById(id: string): Promise<UserRow | undefined> {
  return (await query<UserRow>(`SELECT * FROM users WHERE "Id" = $1`, [id]))[0];
}

export async function apiKeyOf(userId: string): Promise<ApiKeyRow | undefined> {
  return (await query<ApiKeyRow>(`SELECT * FROM api_keys WHERE "UserId" = $1`, [userId]))[0];
}

export async function apiKeysWithHash(hash: Buffer): Promise<ApiKeyRow[]> {
  return query<ApiKeyRow>(`SELECT * FROM api_keys WHERE "KeyHash" = $1`, [hash]);
}

export async function apiKeysWithCiphertext(ciphertext: string): Promise<ApiKeyRow[]> {
  return query<ApiKeyRow>(`SELECT * FROM api_keys WHERE "EncryptedKey" = $1`, [ciphertext]);
}

/** HMAC-SHA256 of the key, keyed with the UTF-8 bytes of the configured ApiKeys:HmacSecret. */
export function expectedKeyHash(key: string): Buffer {
  return createHmac('sha256', Buffer.from(requiredSetting('API_KEY_HMAC_SECRET'), 'utf8')).update(key, 'utf8').digest();
}

/**
 * Inserts a tree with a seed node for the user (raising users.NodeCount by
 * one), plus one generation job per given status. Returns the job IDs in the
 * same order.
 */
export async function seedJobs(userId: string, statuses: string[]): Promise<string[]> {
  const treeId = randomUUID();
  const nodeId = randomUUID();
  await query(
    `INSERT INTO trees ("Id","UserId","Title","Breadth","Depth","TimeMode","TimeStep","MinJump","MaxJump","Tone","GenerationMode","Model","CreatedAt","UpdatedAt")
     VALUES ($1,$2,'Fixture tree',3,2,'Fixed',1,0,0,50,'Full','Sonnet',now(),now())`,
    [treeId, userId],
  );
  await query(
    `INSERT INTO nodes ("Id","TreeId","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Status","Pinned","Version","SortOrder","CreatedAt")
     VALUES ($1,$2,NULL,'Fixture seed','A synthetic seed event.','Year 0',0,'','Custom','Ready',false,1,0,now())`,
    [nodeId, treeId],
  );
  // users.NodeCount always equals the user's node rows (SPEC.md, "Data model").
  await query(`UPDATE users SET "NodeCount" = "NodeCount" + 1 WHERE "Id" = $1`, [userId]);
  const ids: string[] = [];
  for (const status of statuses) {
    const id = randomUUID();
    await query(
      `INSERT INTO generation_jobs ("Id","TreeId","ParentNodeId","ParentVersion","Status","Attempts","Error","CreatedAt")
       VALUES ($1,$2,$3,1,$4,0,NULL,now())`,
      [id, treeId, nodeId, status],
    );
    ids.push(id);
  }
  return ids;
}

export async function jobStatuses(ids: string[]): Promise<string[]> {
  const rows = await query<{ Id: string; Status: string }>(`SELECT "Id","Status" FROM generation_jobs WHERE "Id" = ANY($1::uuid[])`, [ids]);
  return ids.map((id) => rows.find((r) => r.Id === id)?.Status ?? '(missing)');
}

/**
 * Every row the user owns, serialized exactly as Postgres stores it, for a
 * byte-for-byte before/after comparison.
 */
export async function accountSnapshot(userId: string): Promise<string> {
  const parts = await Promise.all([
    query(`SELECT row_to_json(u)::text AS r FROM users u WHERE "Id" = $1`, [userId]),
    query(`SELECT row_to_json(k)::text AS r FROM api_keys k WHERE "UserId" = $1`, [userId]),
    query(`SELECT row_to_json(t)::text AS r FROM trees t WHERE "UserId" = $1 ORDER BY "Id"`, [userId]),
    query(
      `SELECT row_to_json(n)::text AS r FROM nodes n JOIN trees t ON t."Id" = n."TreeId" WHERE t."UserId" = $1 ORDER BY n."Id"`,
      [userId],
    ),
    query(
      `SELECT row_to_json(j)::text AS r FROM generation_jobs j JOIN trees t ON t."Id" = j."TreeId" WHERE t."UserId" = $1 ORDER BY j."Id"`,
      [userId],
    ),
  ]);
  return JSON.stringify(parts.map((rows) => rows.map((row) => row.r)), null, 1);
}
