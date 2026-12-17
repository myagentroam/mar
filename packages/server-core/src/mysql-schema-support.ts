import { createHash } from 'node:crypto';
import type { DatabaseIdentityReader } from './database-identity.js';
import type { MysqlMigration } from './mysql-migration-contracts.js';

export type MysqlSchema = Readonly<Record<string, string>>;

/** Preserve released DDL while projecting the current physical-key-free schema. */
export function mysqlSchemaWithoutForeignKeys(schema: MysqlSchema): MysqlSchema {
  return Object.fromEntries(
    Object.entries(schema).map(([table, sql]) => [
      table,
      sql
        .split('\n')
        .filter((line) => !/^\s*CONSTRAINT `[^`]+` FOREIGN KEY\b/u.test(line))
        .join('\n')
        .replace(/,\n\) ENGINE/u, '\n) ENGINE')
    ])
  );
}

/** Logical links are independent of installation DDL. */
export async function validateMysqlReferences(
  connection: DatabaseIdentityReader,
  references: readonly (readonly [string, string, string, string])[]
): Promise<void> {
  for (const [table, column, parent, key] of references) {
    const [rows] = await connection.query(`SELECT 1 AS orphan FROM \`${table}\` child
        LEFT JOIN \`${parent}\` parent ON parent.\`${key}\`=child.\`${column}\`
        WHERE child.\`${column}\` IS NOT NULL AND parent.\`${key}\` IS NULL LIMIT 1`);
    if (!Array.isArray(rows) || rows.length !== 0)
      throw Object.assign(new Error('SERVER_DATABASE_REFERENCE_INVALID'), {
        publicDetails: `The logical reference ${table}.${column} points to a missing ${parent}.${key} record.`
      });
  }
}
export async function assertMysqlNoForeignKeys(connection: DatabaseIdentityReader): Promise<void> {
  const [rows] =
    await connection.query(`SELECT 1 AS physical_key FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_TYPE='FOREIGN KEY' LIMIT 1`);
  if (!Array.isArray(rows) || rows.length !== 0)
    throw new Error('SERVER_DATABASE_FOREIGN_KEYS_UNSUPPORTED');
}

export function normalizeMysqlTableDefinition(sql: string): string {
  return sql
    .replace(/ AUTO_INCREMENT=\d+/gu, '')
    .split('\n')
    .map((line) => normalizeMysqlDefinitionLine(line.trim().replace(/,$/u, '')))
    .sort()
    .join('\n');
}

function normalizeMysqlDefinitionLine(line: string): string {
  const checkIndex = line.indexOf(' CHECK ');
  if (checkIndex === -1) return line;
  const expressionIndex = line.indexOf('(', checkIndex + ' CHECK '.length);
  if (expressionIndex === -1) return line;
  let expression = line.slice(expressionIndex);
  while (hasRedundantOuterParentheses(expression)) expression = expression.slice(1, -1);
  return `${line.slice(0, expressionIndex)}(${expression})`;
}

function hasRedundantOuterParentheses(value: string): boolean {
  if (!value.startsWith('(') || !value.endsWith(')')) return false;
  let depth = 0;
  let quote: "'" | '"' | '`' | undefined;
  for (let index = 0; index < value.length; index++) {
    const character = value[index]!;
    if (quote) {
      if (character === '\\') index++;
      else if (character === quote) {
        if (value[index + 1] === quote) index++;
        else quote = undefined;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
      continue;
    }
    if (character === '(') depth++;
    else if (character === ')') {
      depth--;
      if (depth === 0 && index !== value.length - 1) return false;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && quote === undefined;
}

export async function validateMysqlSchema(
  connection: DatabaseIdentityReader,
  schema: MysqlSchema
): Promise<void> {
  for (const [name, expected] of Object.entries(schema)) {
    if (!/^[a-z][a-z0-9_]+$/u.test(name)) throw new Error('SERVER_DATABASE_SCHEMA_CATALOG_INVALID');
    const [rows] = await connection.query(`SHOW CREATE TABLE \`${name}\``);
    const actual = (rows as { 'Create Table': unknown }[])[0]?.['Create Table'];
    if (
      typeof actual !== 'string' ||
      normalizeMysqlTableDefinition(actual) !== normalizeMysqlTableDefinition(expected)
    )
      throw new Error('SERVER_DATABASE_SCHEMA_MISMATCH');
  }
}

export function createMysqlBaselineMigration(
  name: string,
  schema: MysqlSchema,
  minimumCoreVersion?: number,
  version = 1
): MysqlMigration {
  return {
    version,
    name,
    checksum: createHash('sha256').update(JSON.stringify(schema)).digest('hex'),
    ...(minimumCoreVersion === undefined ? {} : { minimumCoreVersion }),
    up: async (connection) => {
      for (const [table, statement] of Object.entries(schema)) {
        await connection.query(statement.replace(/^CREATE TABLE /u, 'CREATE TABLE IF NOT EXISTS '));
        await validateMysqlSchema(connection, { [table]: statement });
      }
    }
  };
}
