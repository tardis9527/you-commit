const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolve } = require('node:path');
const { loadMigrations, planMigrations, runMigrations } = require('../dist/database/migrate.js');
const { databaseOptions } = require('../dist/database/config.js');

const initial = {
  name: '001_initial.sql',
  checksum: 'first',
  sql: 'CREATE TABLE {{schema}}.fake (id integer)',
};
const second = {
  name: '002_followup.sql',
  checksum: 'second',
  sql: 'ALTER TABLE {{schema}}.fake ADD COLUMN ready boolean',
};

function fakeDb(applied = null, failOn) {
  const calls = [];
  const runner = {
    async startTransaction() {
      calls.push('BEGIN');
    },
    async query(sql, params) {
      calls.push(params ? [sql, params] : sql);
      if (failOn && sql.startsWith(failOn))
        throw Object.assign(new Error('sensitive driver details'), { code: 'XX001' });
      if (sql.includes('to_regclass')) return [{ present: applied !== null }];
      if (sql.includes('SELECT name, checksum')) return applied;
      if (sql.includes('FROM pg_catalog.pg_namespace')) return [{ exists: false }];
    },
    async commitTransaction() {
      calls.push('COMMIT');
    },
    async rollbackTransaction() {
      calls.push('ROLLBACK');
    },
  };
  return { calls, runner };
}

const noSchemaCheck = async () => {};

test('loads ordered baseline with a SHA-256 and safely validates production config', async () => {
  const baseline = await loadMigrations(resolve(__dirname, '../migrations'));
  assert.equal(baseline[0].name, '001_initial_schema.sql');
  assert.match(baseline[0].checksum, /^[a-f0-9]{64}$/);
  const env = { NODE_ENV: 'production', DATABASE_URL: 'postgres://localhost/db' };
  assert.equal(databaseOptions(env).schema, 'public');
  assert.throws(() => databaseOptions({ ...env, DB_SYNCHRONIZE: 'true' }), /DB_SYNCHRONIZE/);
  assert.throws(() => databaseOptions({ ...env, DB_SCHEMA: 'public;select' }), /DB_SCHEMA/);
  assert.throws(
    () => databaseOptions({ ...env, DATABASE_URL: 'sensitive-value' }),
    (error) => !error.message.includes('sensitive-value'),
  );
});

test('plans pending migrations and rejects gaps, changed checksums or unknown external entries', () => {
  assert.deepEqual(planMigrations([initial, second], [initial]), [second]);
  assert.deepEqual(planMigrations([initial, second], [initial, second]), []);
  assert.throws(() => planMigrations([initial, second], [second]), /不连续/);
  assert.throws(
    () => planMigrations([initial, second], [{ ...initial, checksum: 'changed' }]),
    /校验和/,
  );
  const external = { name: 'external.sql', checksum: 'pinned' };
  assert.throws(() => planMigrations([initial], [external]), /未知/);
  assert.deepEqual(
    planMigrations([initial], [external], new Map([[external.name, external.checksum]])),
    [initial],
  );
  assert.throws(
    () => planMigrations([initial], [external], new Map([[external.name, 'changed']])),
    /校验和/,
  );
});

test('renders migration schema and writes ledger entries in the same locked transaction', async () => {
  const { runner, calls } = fakeDb();
  assert.deepEqual(await runMigrations(runner, 'App', [initial, second], 'apply', noSchemaCheck), [
    initial.name,
    second.name,
  ]);
  assert.equal(calls[0], 'BEGIN');
  assert.match(calls[3][0], /pg_advisory_xact_lock/);
  assert.deepEqual(calls.slice(-5), [
    'CREATE TABLE "App".fake (id integer)',
    [
      'INSERT INTO "App".schema_migrations (name, checksum) VALUES ($1, $2)',
      [initial.name, initial.checksum],
    ],
    'ALTER TABLE "App".fake ADD COLUMN ready boolean',
    [
      'INSERT INTO "App".schema_migrations (name, checksum) VALUES ($1, $2)',
      [second.name, second.checksum],
    ],
    'COMMIT',
  ]);
});

test('rolls back on a failed migration and exposes only the migration name and SQLSTATE', async () => {
  const { runner, calls } = fakeDb(null, 'ALTER TABLE');
  await assert.rejects(
    runMigrations(runner, 'public', [initial, second], 'apply', noSchemaCheck),
    (error) => {
      return (
        error.message.includes(second.name) &&
        error.message.includes('XX001') &&
        !error.message.includes('sensitive')
      );
    },
  );
  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.ok(!calls.includes('COMMIT'));
});

test('read-only modes issue no DDL or inserts and check refuses pending migrations', async () => {
  const plan = fakeDb();
  assert.deepEqual(await runMigrations(plan.runner, 'public', [initial], '--plan', noSchemaCheck), [
    initial.name,
  ]);
  assert.equal(plan.calls[1], 'SET TRANSACTION READ ONLY');
  assert.ok(!plan.calls.flat().some((arg) => /^CREATE|^INSERT/.test(arg)));
  await assert.rejects(
    runMigrations(fakeDb().runner, 'public', [initial], '--check', noSchemaCheck),
    /未完整/,
  );
  const check = fakeDb([initial]);
  assert.deepEqual(
    await runMigrations(check.runner, 'public', [initial], '--check', noSchemaCheck),
    [],
  );
  assert.equal(check.calls.at(-1), 'COMMIT');
});
