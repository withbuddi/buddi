/**
 * The "read as text" mark (buddi-planning/specs/vision-processor.md): an
 * image a model that cannot see was sent as text is marked on the message
 * that carried it, from the `run.read-as-text` event the loop writes.
 *
 * Skipped unless DATABASE_URL is set.
 */
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CORE_MIGRATIONS_DIR, CORE_SCHEMA, createPool, ensureOwner, migrate } from '@buddi/core';
import { testDatabaseUrl } from '@buddi/core/testing';
import { readChatTranscript } from './chat.js';

const databaseUrl = await testDatabaseUrl();
const suite = databaseUrl ? describe : describe.skip;
const TEST_DB = `buddi_read_as_text_test_${process.pid}`;

suite('the read-as-text mark', () => {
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

  it('marks the attachments the event names, with the engine, and no other', async () => {
    const { rows } = await pool.query(`insert into core.conversations (agent_id) values ('finance') returning id`);
    const conversationId = String(rows[0].id);
    const ref = (artifactId: string) => ({ type: 'artifact_ref', artifactId, mime: 'image/png', kind: 'image', filename: `${artifactId}.png` });
    await pool.query(`insert into core.messages (conversation_id, role, content) values ($1, 'user', $2::jsonb)`,
      [conversationId, JSON.stringify([{ type: 'text', text: 'total?' }, ref('11111111-1111-1111-1111-111111111111'), ref('22222222-2222-2222-2222-222222222222')])]);
    const before = await readChatTranscript(pool, conversationId);
    expect(before!.messages[0]!.blocks.filter((b) => b.type === 'attachment').every((b) => !('readAs' in b))).toBe(true);

    await pool.query(`insert into core.events (kind, conversation_id, payload) values ('run.read-as-text', $1, $2::jsonb)`,
      [conversationId, JSON.stringify({ artifactIds: ['11111111-1111-1111-1111-111111111111'], engine: 'OCRia-nano-1' })]);
    const after = await readChatTranscript(pool, conversationId);
    const files = after!.messages[0]!.blocks.filter((b) => b.type === 'attachment');
    expect(files).toEqual([
      expect.objectContaining({ artifactId: '11111111-1111-1111-1111-111111111111', readAs: 'OCRia-nano-1' }),
      expect.not.objectContaining({ readAs: expect.anything() }),
    ]);
  });

  it('names the describer on the images whose note carried its caption', async () => {
    const { rows } = await pool.query(`insert into core.conversations (agent_id) values ('finance') returning id`);
    const conversationId = String(rows[0].id);
    const ids = ['33333333-3333-3333-3333-333333333333', '44444444-4444-4444-4444-444444444444'];
    await pool.query(`insert into core.messages (conversation_id, role, content) values ($1, 'user', $2::jsonb)`,
      [conversationId, JSON.stringify(ids.map((artifactId) => ({ type: 'artifact_ref', artifactId, mime: 'image/png', kind: 'image' })))]);
    await pool.query(`insert into core.events (kind, conversation_id, payload) values ('run.read-as-text', $1, $2::jsonb)`,
      [conversationId, JSON.stringify({ artifactIds: ids, engine: 'PaddleOCR', describer: 'gemma4:12b', describedIds: [ids[0]] })]);
    const files = (await readChatTranscript(pool, conversationId))!.messages[0]!.blocks.filter((b) => b.type === 'attachment');
    expect(files).toEqual([
      expect.objectContaining({ readAs: 'PaddleOCR', describedBy: 'gemma4:12b' }),
      expect.not.objectContaining({ describedBy: expect.anything() }),
    ]);
  });
});
