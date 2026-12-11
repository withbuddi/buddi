import { expect, it, vi } from 'vitest';
import type { ResolvedProvider } from '@buddi/core';
import { listProviderModels, modelOptions } from './provider-models.js';
import { generateOllamaDeviceKey } from './ollama-signing.js';
import type { HttpTransport } from './transport.js';
const provider: ResolvedProvider = { kind: 'openai', baseUrl: 'https://example.test/api/v1', secret: 'fixture-secret', credentialKind: 'api-key', model: 'gpt-test' };
const response = (data: unknown, status = 200) => ({ ok: status === 200, status, json: async () => data }) as Awaited<ReturnType<HttpTransport>>;
it('uses only the configured account endpoint and key without sending a prompt', async () => {
  const transport = vi.fn<HttpTransport>().mockResolvedValue(response({ data: [{ id: 'gpt-test' }, { id: 'custom/model' }] }));
  expect((await listProviderModels(provider, transport)).models.map(m => m.id)).toEqual(['gpt-test', 'custom/model']);
  expect(transport).toHaveBeenCalledWith('https://example.test/api/v1/models', expect.objectContaining({ method: 'GET', headers: { accept: 'application/json', authorization: 'Bearer fixture-secret' }, maxBytes: 2097152 }));
  expect(transport.mock.calls[0]?.[1].body).toBeUndefined();
});
it('paginates Anthropic lists with the right authentication and deduplicates', async () => {
  const transport = vi.fn<HttpTransport>().mockResolvedValueOnce(response({ data: [{ id: 'claude-test', display_name: 'Claude Test' }], has_more: true, last_id: 'claude-test' }))
    .mockResolvedValue(response({ data: [{ id: 'claude-test' }, { id: 'claude-next' }], has_more: false }));
  const result = await listProviderModels({ ...provider, kind: 'anthropic', baseUrl: 'https://api.anthropic.com' }, transport);
  expect(result.models).toHaveLength(2);
  expect(transport.mock.calls[0]?.[1].headers).toMatchObject({ 'x-api-key': 'fixture-secret', 'anthropic-version': '2023-06-01' });
  expect(transport.mock.calls[1]?.[0]).toContain('after_id=claude-test');
});
it('uses subscription bearer auth without falling back and omits auth for no-key servers', async () => {
  const transport = vi.fn<HttpTransport>().mockResolvedValue(response({ data: [] }));
  await listProviderModels({ ...provider, kind: 'anthropic', credentialKind: 'subscription-token' }, transport);
  expect(transport.mock.calls[0]?.[1].headers).toMatchObject({ authorization: 'Bearer fixture-secret', 'anthropic-beta': 'oauth-2025-04-20' });
  await listProviderModels({ ...provider, secret: '' }, transport);
  expect(transport.mock.calls[1]?.[1].headers.authorization).toBeUndefined();
});
it('redacts error bodies and rejects malformed or looping pagination', async () => {
  const transport = vi.fn<HttpTransport>().mockResolvedValue(response({ secret: 'LEAK' }, 401));
  await expect(listProviderModels(provider, transport)).rejects.toMatchObject({ status: 401, message: 'Could not retrieve the provider model list.' });
  transport.mockResolvedValue(response({ data: [], has_more: true, last_id: 'same' }));
  await expect(listProviderModels(provider, transport)).rejects.toThrow('pagination');
  transport.mockResolvedValue(response({ data: 'LEAK' }));
  await expect(listProviderModels(provider, transport)).rejects.toThrow('Invalid provider');
});
it('returns only bounded model metadata, including native defaults', () => {
  expect(modelOptions([{ model: 'gpt-test', displayName: 'Test', isDefault: true, secret: 'LEAK' }], true)).toEqual([{ id: 'gpt-test', name: 'Test', isDefault: true }]);
  expect(modelOptions([{ id: 'bad\nmodel' }, { id: 'x'.repeat(151) }, null])).toEqual([]);
});
it('keeps the window a host lists: Anthropic, OpenRouter and vLLM each say it their way', async () => {
  expect(modelOptions([
    { id: 'claude-opus-5', display_name: 'Claude Opus 5', max_input_tokens: 1_000_000 },
    { id: 'meta/llama', context_length: 131_072 },
    { id: 'served', max_model_len: 32_768 },
    { id: 'tiny', max_input_tokens: 512 },
    { id: 'odd', context_length: '1000000' },
  ])).toEqual([
    { id: 'claude-opus-5', name: 'Claude Opus 5', isDefault: false, contextWindow: 1_000_000 },
    { id: 'meta/llama', name: 'meta/llama', isDefault: false, contextWindow: 131_072 },
    { id: 'served', name: 'served', isDefault: false, contextWindow: 32_768 },
    { id: 'tiny', name: 'tiny', isDefault: false },
    { id: 'odd', name: 'odd', isDefault: false },
  ]);
  // The number survives the fold across pages.
  const transport = vi.fn<HttpTransport>().mockResolvedValueOnce(response({ data: [{ id: 'claude-a', max_input_tokens: 200_000 }], has_more: true, last_id: 'claude-a' }))
    .mockResolvedValue(response({ data: [{ id: 'claude-b', max_input_tokens: 1_000_000 }], has_more: false }));
  const result = await listProviderModels({ ...provider, kind: 'anthropic', baseUrl: 'https://api.anthropic.com' }, transport);
  expect(result.models.map((m) => m.contextWindow)).toEqual([200_000, 1_000_000]);
});

it('tags what an Ollama host says can think, and leaves other hosts untagged', async () => {
  const calls: string[] = [];
  const transport = (async (url: string, init: any) => {
    calls.push(url);
    if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'gemma4:12b' }, { id: 'smollm:135m' }] }), { status: 200 });
    if (url.endsWith('/api/version')) return new Response(JSON.stringify({ version: '0.12.0' }), { status: 200 });
    if (url.endsWith('/api/show')) {
      const { model } = JSON.parse(init.body);
      return new Response(JSON.stringify({ capabilities: model === 'gemma4:12b' ? ['completion', 'thinking', 'vision'] : ['completion'] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as any;
  const local = { kind: 'openai', compatible: true, secret: '', baseUrl: 'http://localhost:11434/v1', model: 'x', credentialKind: 'api-key' } as any;
  const result = await listProviderModels(local, transport);
  expect(result.models).toEqual([
    { id: 'gemma4:12b', name: 'gemma4:12b', isDefault: false, thinks: true, vision: true },
    { id: 'smollm:135m', name: 'smollm:135m', isDefault: false, thinks: false, vision: false },
  ]);
  expect(calls.filter((u) => u.endsWith('/api/show'))).toHaveLength(2);
  // The background refresh asks only about the models agents use.
  calls.length = 0;
  const used = await listProviderModels(local, transport, { capabilities: false, capabilitiesFor: ['smollm:135m'] });
  expect(used.models.map((m) => m.vision)).toEqual([undefined, false]);
  expect(calls.filter((u) => u.endsWith('/api/show'))).toHaveLength(1);
  // A cloud model the local Ollama forwards to ollama.com is marked remote:
  // by what /api/show says, or by its id.
  const cloud = (async (url: string, init: any) => {
    if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'qwen3-vl:235b-cloud' }, { id: 'kimi-k2:cloud' }, { id: 'gemma4:12b' }, { id: 'proxied' }] }), { status: 200 });
    if (url.endsWith('/api/version')) return new Response(JSON.stringify({ version: '0.12.0' }), { status: 200 });
    if (url.endsWith('/api/show')) {
      const { model } = JSON.parse(init.body);
      return new Response(JSON.stringify({ capabilities: ['completion', 'vision'], ...(model === 'proxied' ? { remote_host: 'https://ollama.com:443', remote_model: 'qwen3-vl:235b' } : {}) }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as any;
  const remote = await listProviderModels(local, cloud);
  expect(remote.models.map((m) => [m.id, m.remote === true])).toEqual([
    ['qwen3-vl:235b-cloud', true], ['kimi-k2:cloud', true], ['gemma4:12b', false], ['proxied', true],
  ]);
  // A window refresh lists without the sweep: one request, no /api/show.
  calls.length = 0;
  const bare = await listProviderModels(local, transport, { capabilities: false });
  expect(bare.models.map((m) => m.thinks)).toEqual([undefined, undefined]);
  expect(calls).toEqual(['http://localhost:11434/v1/models']);

  // A host without a `/v1` suffix has no known sibling to ask.
  const other = { ...local, baseUrl: 'https://api.example.com' };
  calls.length = 0;
  const plain = await listProviderModels(other, transport);
  expect(plain.models.every((m) => m.thinks === undefined)).toBe(true);
  expect(calls.some((u) => u.endsWith('/api/show'))).toBe(false);

  // A `/v1` host that is not Ollama (mlxh: no /api/version) is asked nothing
  // per model: mlxh's manager would load a worker for each question.
  const mlxh = { ...local, baseUrl: 'http://127.0.0.1:1060/v1' };
  calls.length = 0;
  const notOllama: HttpTransport = async (url: string, init) => {
    calls.push(url);
    if (url.endsWith('/api/version') || url.endsWith('/api/show')) return new Response('not found', { status: 404 });
    return transport(url, init);
  };
  const quiet = await listProviderModels(mlxh, notOllama);
  expect(quiet.models.every((m) => m.thinks === undefined)).toBe(true);
  expect(calls.filter((u) => u.endsWith('/api/version'))).toHaveLength(1);
  expect(calls.some((u) => u.endsWith('/api/show'))).toBe(false);
});
it('signs the model list for an Ollama device key and sends no bearer token', async () => {
  const { privateKey, publicKey } = generateOllamaDeviceKey();
  const transport = vi.fn<HttpTransport>().mockResolvedValue(response({ data: [{ id: 'gpt-oss:120b' }] }));
  await listProviderModels({ kind: 'openai', compatible: true, baseUrl: 'https://ollama.com/v1', secret: '', credentialKind: 'api-key', model: 'gpt-oss:120b', deviceKey: privateKey }, transport);
  const [url, init] = transport.mock.calls[0]!;
  expect(url).toMatch(/^https:\/\/ollama\.com\/v1\/models\?ts=\d+$/);
  const authorization = (init.headers as Record<string, string>).authorization!;
  expect(`ssh-ed25519 ${authorization.split(':')[0]}`).toBe(publicKey);
  expect(authorization).not.toMatch(/^Bearer/);
});
it("strips Google's leading models/ so a Gemini id is the bare one every table speaks", () => {
  expect(modelOptions([{ id: 'models/gemini-3.1-pro-preview' }, { id: 'gemini-2.5-flash' }]).map((m) => m.id)).toEqual(['gemini-3.1-pro-preview', 'gemini-2.5-flash']);
});
