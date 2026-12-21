import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import {
  createPlaywrightTestDatabase,
  dropPlaywrightTestDatabase,
  resolvePlaywrightTestDatabase
} from '../e2e/support/playwright-test-database.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('preserves the run hash when a long database prefix limits the readable part', () => {
  const prefix = 't'.repeat(45);
  vi.stubEnv('MAR_TEST_DATABASE_ADMIN_URL', 'mysql://test@localhost/');
  vi.stubEnv('MAR_TEST_DATABASE_PREFIX', prefix);
  const common = 'a'.repeat(32);
  const one = resolvePlaywrightTestDatabase(common + '-one');
  const two = resolvePlaywrightTestDatabase(common + '-two');
  expect(one.databaseName.startsWith(prefix + '_')).toBe(true);
  expect(one.databaseName.length).toBeLessThanOrEqual(64);
  expect(one.databaseName).not.toBe(two.databaseName);
  expect(new URL(one.databaseUrl).pathname).toBe('/' + one.databaseName);
  vi.stubEnv('MAR_TEST_DATABASE_PREFIX', 't'.repeat(52));
  expect(() => resolvePlaywrightTestDatabase(common)).toThrow('MAR_TEST_DATABASE_PREFIX_INVALID');
});

vi.mock('mysql2/promise', () => ({ default: { createConnection: vi.fn() } }));

async function databaseFixture() {
  const directory = await mkdtemp(join(tmpdir(), 'mar-database-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  vi.stubEnv('MAR_TEST_DATABASE_ADMIN_URL', 'mysql://fixture@db.invalid/');
  vi.stubEnv('MAR_TEST_DATABASE_PREFIX', 'mar_test');
  const database = {
    ...resolvePlaywrightTestDatabase('isolation'),
    markerPath: join(directory, 'owner.json')
  };
  const query = vi.fn().mockResolvedValue([[]]);
  const end = vi.fn();
  vi.mocked(mysql.createConnection)
    .mockReset()
    .mockResolvedValue({ query, end } as unknown as Awaited<
      ReturnType<typeof mysql.createConnection>
    >);
  return { database, query, end };
}

it('refuses a pre-existing database without claiming or dropping it', async () => {
  const { database, query, end } = await databaseFixture();
  query.mockResolvedValueOnce([[{ SCHEMA_NAME: database.databaseName }]]);
  await expect(createPlaywrightTestDatabase(database)).rejects.toThrow(
    'TEST_DATABASE_ALREADY_EXISTS'
  );
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^SELECT /u), [
    database.databaseName
  ]);
  await expect(readFile(database.markerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(end).toHaveBeenCalledOnce();
});

it('rolls back only its own creation if another owner holds the marker', async () => {
  const { database, query, end } = await databaseFixture();
  const foreign = JSON.stringify({ databaseName: 'other_run' });
  await writeFile(database.markerPath, foreign);
  await expect(createPlaywrightTestDatabase(database)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(query).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining('CREATE DATABASE `' + database.databaseName + '`')
  );
  expect(query).toHaveBeenLastCalledWith('DROP DATABASE `' + database.databaseName + '`');
  await expect(dropPlaywrightTestDatabase(database)).rejects.toThrow(
    'TEST_DATABASE_MARKER_MISMATCH'
  );
  expect(mysql.createConnection).toHaveBeenCalledOnce();
  expect(await readFile(database.markerPath, 'utf8')).toBe(foreign);
  expect(end).toHaveBeenCalledOnce();
});

it('retains ownership on failed cleanup and drops the database once on retry', async () => {
  const { database, query, end } = await databaseFixture();
  await createPlaywrightTestDatabase(database);
  query.mockClear().mockRejectedValueOnce(new Error('drop failed'));
  await expect(dropPlaywrightTestDatabase(database)).rejects.toThrow('drop failed');
  expect(JSON.parse(await readFile(database.markerPath, 'utf8'))).toEqual({
    databaseName: database.databaseName
  });
  await dropPlaywrightTestDatabase(database);
  expect(query).toHaveBeenLastCalledWith('DROP DATABASE `' + database.databaseName + '`');
  await expect(readFile(database.markerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  await dropPlaywrightTestDatabase(database);
  const drop = 'DROP DATABASE `' + database.databaseName + '`';
  expect(query.mock.calls).toEqual([[drop], [drop]]);
  expect(end).toHaveBeenCalledTimes(3);
  expect(mysql.createConnection).toHaveBeenCalledTimes(3);
});
