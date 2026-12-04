import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DataSource, type QueryRunner } from 'typeorm';
import { databaseOptions, DatabaseConfigError, quoteSchema } from './config';
import { assertSchema, MigrationError } from './schema';

type Mode = 'apply' | '--plan' | '--check';
interface Entry {
  name: string;
  checksum: string;
}
interface Migration extends Entry {
  sql: string;
}

// Reserved for individually reviewed external ledger entries, keyed by file and pinned SHA-256.
const externalMigrations: ReadonlyMap<string, string> = new Map();

export async function loadMigrations(directory: string): Promise<Migration[]> {
  const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  if (
    !names.length ||
    names.some(
      (name, index) =>
        !new RegExp(`^${String(index + 1).padStart(3, '0')}_[a-z][a-z0-9_]*\\.sql$`).test(name),
    )
  ) {
    throw new MigrationError('迁移文件必须从 001 开始，按编号连续且唯一。');
  }
  return Promise.all(
    names.map(async (name) => {
      // A Windows checkout may use CRLF. Normalize line endings before hashing and executing the SQL.
      const sql = (await readFile(join(directory, name), 'utf8')).replace(/\r\n/g, '\n');
      return { name, checksum: createHash('sha256').update(sql).digest('hex'), sql };
    }),
  );
}

export function planMigrations<T extends Entry>(
  local: T[],
  applied: Entry[],
  external = externalMigrations,
): T[] {
  const appliedNames = new Set<string>();
  for (const entry of applied) {
    const expected =
      local.find(({ name }) => name === entry.name)?.checksum ?? external.get(entry.name);
    if (!expected) throw new MigrationError('数据库迁移账本包含当前版本未知的迁移。');
    if (expected !== entry.checksum) throw new MigrationError('数据库迁移校验和与当前版本不一致。');
    appliedNames.add(entry.name);
  }
  const next = local.findIndex(({ name }) => !appliedNames.has(name));
  if (next === -1) return [];
  const pending = local.slice(next);
  if (pending.some(({ name }) => appliedNames.has(name)))
    throw new MigrationError('数据库已执行迁移的编号不连续。');
  return pending;
}

export async function runMigrations(
  db: QueryRunner,
  schema: string,
  migrations: Migration[],
  mode: Mode,
  verify = assertSchema,
): Promise<string[]> {
  const schemaSql = quoteSchema(schema);
  const ledger = `${schemaSql}.schema_migrations`;
  await db.startTransaction();
  try {
    if (mode !== 'apply') await db.query('SET TRANSACTION READ ONLY');
    await db.query("SET LOCAL lock_timeout = '10s'");
    await db.query("SET LOCAL statement_timeout = '120s'");
    // The two-part key scopes the lock to the app and schema within the target database.
    await db.query(
      'SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext($1), pg_catalog.hashtext($2))',
      ['youcommit-schema-migrations', schema],
    );
    const [{ present }]: [{ present: boolean }] = await db.query(
      'SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present',
      [ledger],
    );
    const applied: Entry[] = present
      ? await db.query(`SELECT name, checksum FROM ${ledger} ORDER BY name`)
      : [];
    const pending = planMigrations(migrations, applied);
    if (mode === 'apply' && pending.length) {
      if (!present) {
        const [{ exists }]: [{ exists: boolean }] = await db.query(
          'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS exists',
          [schema],
        );
        if (!exists) await db.query(`CREATE SCHEMA ${schemaSql}`);
        await db.query(
          `CREATE TABLE ${ledger} (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`,
        );
      }
      for (const migration of pending) {
        try {
          await db.query(migration.sql.replaceAll('{{schema}}', schemaSql));
          await db.query(`INSERT INTO ${ledger} (name, checksum) VALUES ($1, $2)`, [
            migration.name,
            migration.checksum,
          ]);
        } catch (error) {
          throw new MigrationError(`迁移 ${migration.name} 失败${sqlState(error)}。`);
        }
      }
    }
    if (mode === '--check' && (!present || pending.length))
      throw new MigrationError('数据库迁移账本未完整应用。');
    if (mode !== '--plan') await verify(db, schema);
    await db.commitTransaction();
    return pending.map(({ name }) => name);
  } catch (error) {
    await db.rollbackTransaction();
    throw error;
  }
}

function sqlState(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? `（错误码 ${code}）` : '';
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV !== 'production')
    throw new MigrationError('迁移入口要求 NODE_ENV=production。');
  const arg = process.argv[2];
  if (process.argv.length > 3 || (arg !== undefined && arg !== '--plan' && arg !== '--check'))
    throw new MigrationError('无效的迁移参数。');
  const mode: Mode = arg ?? 'apply';
  const options = databaseOptions(process.env);
  const migrations = await loadMigrations(join(__dirname, '..', '..', 'migrations'));
  const source = new DataSource(options);
  await source.initialize();
  try {
    const db = source.createQueryRunner();
    try {
      await db.connect();
      const names = await runMigrations(db, options.schema ?? 'public', migrations, mode);
      if (mode === '--check') console.log('迁移账本和业务表校验通过。');
      else if (!names.length) console.log('没有待执行迁移。');
      else
        console.log(
          `${mode === '--plan' ? '待执行迁移' : '已执行迁移'}（schema ${options.schema}） ${names.join(', ')}`,
        );
    } finally {
      await db.release();
    }
  } finally {
    await source.destroy();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.log(
      error instanceof MigrationError || error instanceof DatabaseConfigError
        ? error.message
        : `数据库迁移检查失败${sqlState(error)}。请核对连接、SSL、权限和数据库状态。`,
    );
    process.exitCode = 1;
  });
}
