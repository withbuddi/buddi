/**
 * Captions are kept in the database (BD-152): a restart, which is a new
 * describer over the same database, does not ask the model again; a new
 * revision (another model, another language) does; a failure is never kept.
 *
 * Skipped unless DATABASE_URL is set.
 */
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CORE_MIGRATIONS_DIR, CORE_SCHEMA, createPool, ensureOwner, migrate, setOwnerProfile } from '@buddi/core';
import { testDatabaseUrl } from '@buddi/core/testing';
import { ImageDescriber, type DescriberBackend } from './describer.js';
import type { LocalVisionModel } from './provider-accounts.js';

const databaseUrl = await testDatabaseUrl();
const suite = databaseUrl ? describe : describe.skip;
const TEST_DB = `buddi_describer_test_${process.pid}`;

const local: LocalVisionModel = { accountId: 'ollama-local', label: 'Ollama Local', baseUrl: 'http://localhost:11434/v1', model: 'gemma4:12b', isDefault: true };
const png = { bytes: Buffer.from('png bytes'), mime: 'image/png' };

suite('captions kept across a restart', () => {
  let admin: Pool;
  let pool: Pool;

  beforeAll(async () => {
    admin = createPool(databaseUrl as string);
    await admin.query(`drop database if exists ${TEST_DB}`);
    await admin.query(`create database ${TEST_DB}`);
    const url = new URL(databaseUrl as string);
    url.pathname = `/${TEST_DB}`;
    pool = createPool(url.toString());
    await migrate(pool, { schema: CORE_SCHEMA, dir: CORE_MIGRATIONS_DIR });
    await ensureOwner(pool, 'owner');
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`drop database if exists ${TEST_DB}`);
      await admin.end();
    }
  });

  function describer(caption: DescriberBackend['caption'], models: LocalVisionModel[] = [local]): ImageDescriber {
    return new ImageDescriber({
      pool, models: () => models, log: () => {},
      backend: (choice, tag) => ({ engine: choice.model, revision: `test/${choice.model}/${tag}`, caption, ask: async () => 'a' }),
    });
  }

  it('a caption made once is read back by the next process, in the owner\'s language', async () => {
    await setOwnerProfile(pool, { language: 'French' });
    const first = vi.fn(async (_image: unknown, language: string) => `Une rue (${language}).`);
    await expect(describer(first).caption('sha-a', png, Date.now() + 5_000)).resolves.toEqual({ text: 'Une rue (French).', engine: 'gemma4:12b' });
    const { rows } = await pool.query(`select engine, revision, caption from core.image_captions where sha256 = 'sha-a'`);
    expect(rows).toEqual([{ engine: 'gemma4:12b', revision: 'test/gemma4:12b/fr', caption: 'Une rue (French).' }]);

    // "Restart": a new describer, nothing in memory.
    const second = vi.fn(async () => 'asked again');
    await expect(describer(second).caption('sha-a', png, Date.now() + 5_000)).resolves.toEqual({ text: 'Une rue (French).', engine: 'gemma4:12b' });
    expect(second).not.toHaveBeenCalled();

    // Another model is another caption.
    const other = vi.fn(async () => 'A street.');
    await expect(describer(other, [{ ...local, model: 'gemma4:e4b' }]).caption('sha-a', png, Date.now() + 5_000)).resolves.toEqual({ text: 'A street.', engine: 'gemma4:e4b' });
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('a failure is never kept', async () => {
    await describer(async () => { throw new Error('down'); }).caption('sha-b', png, Date.now() + 5_000);
    const { rows } = await pool.query(`select 1 from core.image_captions where sha256 = 'sha-b'`);
    expect(rows).toHaveLength(0);
  });
});
