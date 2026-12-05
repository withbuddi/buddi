/** Settings → "Images for models that can't see" (BD-157): the pinned describer, kept and validated. */
import { describe, expect, it, vi } from 'vitest';
import { ImageDescriber } from '../describer.js';
import type { LocalVisionModel } from '../provider-accounts.js';
import { visionSettingsRoute } from './vision-settings.js';

const local: LocalVisionModel = { accountId: 'ollama-local', label: 'Ollama Local', baseUrl: 'http://localhost:11434/v1', model: 'gemma4:12b', isDefault: true };

function describer() {
  let kept: unknown = null;
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.startsWith('insert')) { kept = JSON.parse(String(params[1])); return { rows: [] }; }
      return { rows: kept ? [{ value: kept }] : [] };
    }),
  };
  const qwen = { kind: 'vision.describe', plugin: 'vision', engine: 'Qwen3.5-2B', revision: 'q1', caption: async () => ({ text: '' }), ask: async () => ({ text: '' }) };
  return new ImageDescriber({ pool: pool as never, models: () => [local], plugin: () => qwen, memoryBytes: () => 16 * 1024 ** 3, log: () => {} });
}

describe('the vision settings route', () => {
  it('shows automatic with the Ollama model in use, and pins Qwen even with Ollama there', async () => {
    const d = describer();
    const before = await visionSettingsRoute(d, 'GET');
    expect(before.body).toMatchObject({ setting: { mode: 'auto' }, inUse: { engine: 'gemma4:12b', via: 'ollama' }, options: { plugin: { engine: 'Qwen3.5-2B' } } });
    const after = await visionSettingsRoute(d, 'PUT', { describer: { mode: 'plugin' } });
    expect(after).toMatchObject({ status: 200, body: { setting: { mode: 'plugin' }, inUse: { engine: 'Qwen3.5-2B', via: 'plugin' } } });
  });

  it('refuses a mode it does not know and an Ollama model that is not local and seeing', async () => {
    const d = describer();
    expect((await visionSettingsRoute(d, 'PUT', { describer: { mode: 'cloud' } })).status).toBe(400);
    expect((await visionSettingsRoute(d, 'PUT', { describer: { mode: 'ollama', model: 'gpt-oss:120b' } })).status).toBe(400);
    expect((await visionSettingsRoute(d, 'PUT', { describer: { mode: 'off' } })).body).toMatchObject({ setting: { mode: 'off' }, inUse: null });
    expect((await visionSettingsRoute(undefined, 'GET')).status).toBe(503);
  });
});
