import type { QueryRunner } from 'typeorm';
import { quoteSchema } from './config';

export class MigrationError extends Error {}

const tables = {
  keys: {
    key: ['character varying(20)', true],
    machine_id: ['character varying(255)', false],
    total: ['integer', true],
    used: ['integer', true, '0'],
    created_at: ['timestamp without time zone', true, 'now()'],
    activated_at: ['timestamp with time zone', false],
  },
  ai_channels: {
    id: ['integer', true, 'serial'],
    name: ['character varying(50)', true],
    base_url: ['character varying(255)', true],
    api_key: ['character varying(255)', true],
    model: ['character varying(100)', true],
    is_active: ['boolean', true, 'true'],
    priority: ['integer', true, '0'],
    created_at: ['timestamp without time zone', true, 'now()'],
  },
} as const;

interface Column {
  name: string;
  type: string;
  required: boolean;
  default_sql: string | null;
  identity: string;
}

export async function assertSchema(db: QueryRunner, schema: string): Promise<void> {
  for (const [table, spec] of Object.entries(tables)) {
    const columns: Column[] = await db.query(
      `
      SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
             a.attnotnull AS required, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_sql,
             a.attidentity AS identity
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
    `,
      [schema, table],
    );
    for (const [name, [type, required, defaultSql]] of Object.entries(spec)) {
      const column = columns.find((entry) => entry.name === name);
      if (
        !column ||
        column.type !== type ||
        column.required !== required ||
        !matchesDefault(column, defaultSql)
      ) {
        throw new MigrationError(
          `表结构与应用不兼容（${table}.${name}）。请核对旧库结构和迁移记录。`,
        );
      }
    }
    const keys: Array<{ name: string }> = await db.query(
      `
      SELECT a.attname AS name FROM pg_catalog.pg_constraint k
      JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(k.conkey)
      WHERE n.nspname = $1 AND c.relname = $2 AND k.contype = 'p'
    `,
      [schema, table],
    );
    if (keys.length !== 1 || keys[0].name !== Object.keys(spec)[0]) {
      throw new MigrationError(`表主键与应用不兼容（${table}）。`);
    }
    await db.query(
      `SELECT ${Object.keys(spec)
        .map((column) => `"${column}"`)
        .join(', ')} FROM ${quoteSchema(schema)}."${table}" LIMIT 0`,
    );
  }
}

function matchesDefault(column: Column, defaultSql?: string): boolean {
  if (!defaultSql) return true;
  if (defaultSql === 'serial')
    return Boolean(column.identity || column.default_sql?.startsWith('nextval('));
  return column.default_sql === defaultSql;
}
