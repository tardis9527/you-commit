import type { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';

export class DatabaseConfigError extends Error {}

export function databaseOptions(env: NodeJS.ProcessEnv): PostgresConnectionOptions {
  const url = env.DATABASE_URL;
  try {
    const target = new URL(url ?? '');
    if (
      !url ||
      !['postgres:', 'postgresql:'].includes(target.protocol) ||
      !target.hostname ||
      target.pathname.length < 2
    ) {
      throw new Error();
    }
  } catch {
    throw new DatabaseConfigError('DATABASE_URL 必须是指定了主机和数据库的 PostgreSQL 连接 URL。');
  }
  const schema = env.DB_SCHEMA ?? 'public';
  if (
    !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema) ||
    /^pg_/i.test(schema) ||
    schema.toLowerCase() === 'information_schema'
  ) {
    throw new DatabaseConfigError('DB_SCHEMA 必须是有效的非系统 PostgreSQL schema 标识符。');
  }
  const synchronize = (env.DB_SYNCHRONIZE ?? 'false').toLowerCase();
  if (synchronize !== 'true' && synchronize !== 'false') {
    throw new DatabaseConfigError('DB_SYNCHRONIZE 只能为 true 或 false。');
  }
  if (env.NODE_ENV === 'production') {
    if (synchronize !== 'false')
      throw new DatabaseConfigError('生产环境要求 DB_SYNCHRONIZE=false。');
    if ((env.DATA_CLEANUP_ENABLED ?? 'false').toLowerCase() !== 'false') {
      throw new DatabaseConfigError('生产环境要求 DATA_CLEANUP_ENABLED=false。');
    }
  }
  return {
    type: 'postgres',
    url,
    schema,
    connectTimeoutMS: 8_000,
    synchronize: synchronize === 'true',
  };
}

export function quoteSchema(schema: string): string {
  return `"${schema.replace(/"/g, '""')}"`;
}
