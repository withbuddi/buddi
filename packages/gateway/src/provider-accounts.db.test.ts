import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryVault, createPool, providerFromEnv, runMigrations, type AgentCatalog, type AgentFrontmatter, type CatalogAgent } from '@buddi/core';
import { testDatabaseUrl } from '@buddi/core/testing';
import type { Pool } from 'pg';
import { createServer } from 'node:http';
import { ProviderAccounts, REFUSAL_TTL_MS } from './provider-accounts.js';
import { ImageDescriber } from './describer.js';
const url = await testDatabaseUrl();
const suite = url ? describe : describe.skip;
const name = `buddi_provider_accounts_${process.pid}`;
suite('named provider accounts', () => {
  let admin: Pool, pool: Pool;
  beforeAll(async () => {
    admin = createPool(url!); await admin.query(`create database ${name}`);
    const target = new URL(url!); target.pathname = `/${name}`;
    pool = createPool(target.toString()); await runMigrations(pool, []);
  }, 60_000);
  afterAll(async () => { await pool?.end(); if (admin) { await admin.query(`drop database if exists ${name}`); await admin.end(); } });
  beforeEach(async () => { await pool.query('truncate core.agent_provider_accounts, core.provider_account_limits, core.provider_accounts, core.provider_account_migrations, core.provider_credential_state, core.provider_settings'); });
  function fixture(env: NodeJS.ProcessEnv = { OPENAI_API_KEY: 'legacy-fixture-api' }) {
    const agents = [
      { id: 'ledger', model: 'claude-sonnet-5', provider: providerFromEnv(env) },
      { id: 'scout', model: 'gpt-5', provider: providerFromEnv(env, 'gpt-5', 'openai') },
    ] as CatalogAgent[];
    const catalog = { list: () => agents, get: (id: string) => agents.find(a => a.id === id) } as unknown as AgentCatalog;
    const vault = createMemoryVault(), reload = vi.fn(), test = vi.fn(async (_resolved: unknown) => {});
    const listModels = vi.fn(async (_provider: unknown) => ({ models: [{ id: 'claude-test', name: 'Test', isDefault: false }], truncated: false }));
    const service = new ProviderAccounts({ pool, env, vault, catalog: () => catalog, reload, test, listModels });
    return { env, agents, catalog, vault, reload, test, listModels, service };
  }
  const settings = { label: 'Work API', kind: 'anthropic', auth: 'api-key', defaultModel: 'claude-sonnet-5', enabled: true, secret: 'private-fixture-value' };
  const codexSettings = { label: 'Personal Codex', kind: 'codex', auth: 'chatgpt', defaultModel: 'gpt-5', enabled: true };
  const claudeSettings = { label: 'Personal Claude', kind: 'anthropic', auth: 'anthropic-oauth', defaultModel: 'claude-sonnet-5', enabled: true };
  const oauthTokens = { version: 1 as const, state: 'ready' as const, accessToken: 'oauth-access', refreshToken: 'oauth-refresh', expiresAt: Date.now() + 3600_000, scopes: ['user:inference'] };
  async function connectClaude(f: ReturnType<typeof fixture>, expiresAt = oauthTokens.expiresAt) {
    const { id } = await f.service.save(claudeSettings);
    vi.spyOn(f.service.anthropic!.protocol, 'exchange').mockResolvedValue({ ...oauthTokens, expiresAt });
    const login = await f.service.anthropicAction(id, 'login', { revision: 1 }, 'owner') as { verificationUrl: string; attemptId: string };
    const code = `fixture-code#${new URL(login.verificationUrl).searchParams.get('state')}`;
    await f.service.anthropicAction(id, 'complete-login', { revision: 2, attemptId: login.attemptId, code }, 'owner');
    return id;
  }
  it('offers Claude sign-in by default, rejects pasted credentials and wrong provider kinds', async () => {
    const f = fixture(); await f.service.initialize();
    f.env.BUDDI_SUBSCRIPTION_SIGNINS = 'off';
    await expect(f.service.save(claudeSettings)).rejects.toThrow('turned off');
    expect(f.service.view()).toMatchObject({ anthropicOAuthEnabled: false });
    delete f.env.BUDDI_SUBSCRIPTION_SIGNINS;
    expect(f.service.view()).toMatchObject({ anthropicOAuthEnabled: true, codexEnabled: true });
    await expect(f.service.save({ ...claudeSettings, secret: 'secret' })).rejects.toThrow('not a pasted token');
    await expect(f.service.save({ ...claudeSettings, kind: 'openai' })).rejects.toThrow('Anthropic account');
    const id = await connectClaude(f);
    expect(f.service.view().accounts.find(a => a.id === id)).toMatchObject({ configured: true, refreshable: true, tokenExpiresAt: new Date(oauthTokens.expiresAt).toISOString() });
    expect(JSON.stringify(f.service.view())).not.toContain('oauth-access');
    expect(JSON.stringify((await pool.query('select * from core.provider_accounts where id=$1', [id])).rows)).not.toContain('oauth-access');
    await f.service.models(id); await f.service.test(id);
    expect(f.listModels).toHaveBeenCalledWith(expect.objectContaining({ secret: 'oauth-access', credentialKind: 'subscription-token' }));
    expect(f.test).toHaveBeenCalledWith(expect.objectContaining({ secret: 'oauth-access', credentialKind: 'subscription-token' }));
    f.env.BUDDI_ANTHROPIC_OAUTH_EXPERIMENT = '0';
    await expect(f.service.models(id, true)).rejects.toThrow('turned off');
    delete f.env.BUDDI_ANTHROPIC_OAUTH_EXPERIMENT;
    await f.service.anthropicAction(id, 'logout', { revision: 3 }, 'owner');
    expect(f.service.view().accounts.find(a => a.id === id)?.configured).toBe(false);
  });
  it('refreshes once across two service instances sharing the same vault and database', async () => {
    const f = fixture({}); await f.service.initialize();
    const id = await connectClaude(f, Date.now() + 1000);
    const other = new ProviderAccounts(f.service.deps); await other.initialize();
    let finish!: () => void;
    const refresh = vi.spyOn(f.service.anthropic!.protocol, 'refresh').mockImplementation(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { ...oauthTokens, accessToken: 'new-access', refreshToken: 'new-refresh' };
    });
    const otherRefresh = vi.spyOn(other.anthropic!.protocol, 'refresh');
    const first = f.service.models(id);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const second = other.models(id);
    finish(); await Promise.all([first, second]);
    expect(otherRefresh).not.toHaveBeenCalled();
    expect(f.listModels).toHaveBeenCalledTimes(2);
    expect(f.listModels).toHaveBeenLastCalledWith(expect.objectContaining({ secret: 'new-access' }));
  });
  it('waits for refresh before disconnect and never resurrects the deleted credential', async () => {
    const f = fixture({}); await f.service.initialize();
    const id = await connectClaude(f, Date.now() + 1000);
    const other = new ProviderAccounts(f.service.deps); await other.initialize();
    let finish!: () => void;
    const refresh = vi.spyOn(f.service.anthropic!.protocol, 'refresh').mockImplementation(async () => {
      await new Promise<void>(resolve => { finish = resolve; }); return oauthTokens;
    });
    const pending = f.service.models(id);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const disconnected = other.anthropicAction(id, 'logout', { revision: 3 }, 'owner');
    finish(); await Promise.allSettled([pending]); await disconnected;
    await f.service.refresh();
    expect(f.service.view().accounts.find(a => a.id === id)?.configured).toBe(false);
    await expect(f.service.models(id, true)).rejects.toThrow('Connect this Claude');
  });
  it('invalidates pending sign-ins after disable or another process starts reconnect', async () => {
    const f = fixture({}); await f.service.initialize();
    const id = await connectClaude(f);
    const attempt = await f.service.anthropicAction(id, 'login', { revision: 3 }, 'owner') as { attemptId: string };
    const other = new ProviderAccounts(f.service.deps); await other.initialize();
    await other.save({ ...claudeSettings, id, revision: 4, enabled: false });
    await expect(f.service.anthropicAction(id, 'complete-login', { revision: 4, attemptId: attempt.attemptId, code: 'old' }, 'owner')).rejects.toThrow('changed');
    await other.remove(id, 5);
    await f.service.refresh(); expect(f.service.view().accounts.some(a => a.id === id)).toBe(false);
  });
  it('discovers with each account credential and invalidates cached lists after rotation', async () => {
    const f = fixture(); await f.service.initialize();
    const a = await f.service.save(settings);
    const b = await f.service.save({ ...settings, secret: 'second-fixture-key' });
    const first = await f.service.models(a.id); const again = await f.service.models(a.id);
    expect(f.listModels).toHaveBeenCalledTimes(1);
    expect(first.fetchedAt).toMatch(/^\d{4}-/); expect(again.fetchedAt).toBe(first.fetchedAt);
    expect(f.listModels.mock.calls[0]?.[0]).toMatchObject({ secret: settings.secret });
    await f.service.models(b.id);
    expect(f.listModels.mock.calls[1]?.[0]).toMatchObject({ secret: 'second-fixture-key' });
    const refreshed = await f.service.models(a.id, true); expect(f.listModels).toHaveBeenCalledTimes(3);
    expect(Date.parse(refreshed.fetchedAt!)).toBeGreaterThanOrEqual(Date.parse(first.fetchedAt!));
    await f.service.save({ ...settings, id: a.id, revision: 1, secret: 'rotated-fixture' });
    await f.service.models(a.id); expect(f.listModels.mock.calls[3]?.[0]).toMatchObject({ secret: 'rotated-fixture' });
    expect(f.test).not.toHaveBeenCalled();
    await f.service.save({ ...settings, id: a.id, revision: 2, enabled: false });
    await expect(f.service.models(a.id)).rejects.toThrow('Enable this account');
  });
  it('keeps the windows a model list reports and shows the default model\'s as the provider\'s', async () => {
    const f = fixture(); await f.service.initialize(); const a = await f.service.save(settings);
    const view = () => f.service.view().accounts.find(x => x.id === a.id)!;
    expect(view()).toMatchObject({ detectedContextWindowTokens: 1_000_000, detectedContextWindowSource: 'table' });
    expect(view()).not.toHaveProperty('reportedContextWindows');
    f.listModels.mockResolvedValueOnce({ models: [{ id: 'claude-sonnet-5', name: 'S', isDefault: true, contextWindow: 500_000 }, { id: 'old', name: 'O', isDefault: false, contextWindow: 64_000 }], truncated: false } as never);
    await f.service.models(a.id, true);
    expect(view()).toMatchObject({ detectedContextWindowTokens: 500_000, detectedContextWindowSource: 'provider' });
    f.listModels.mockResolvedValueOnce({ models: [{ id: 'claude-sonnet-5', name: 'S', isDefault: true, contextWindow: 600_000 }], truncated: false } as never);
    await f.service.models(a.id, true);
    f.listModels.mockRejectedValueOnce(new Error('down'));
    await expect(f.service.models(a.id, true)).rejects.toThrow();
    const { rows } = await pool.query('select reported_context_windows as m from core.provider_accounts where id=$1', [a.id]);
    // A forced, full listing replaces what the last one said: `old` is gone.
    expect(rows[0].m).toEqual({ 'claude-sonnet-5': 600_000 });
    await f.service.refresh();
    expect(view()).toMatchObject({ detectedContextWindowTokens: 600_000, detectedContextWindowSource: 'provider' });
    // A label edit keeps them; another key drops them, until its own list says.
    const { secret: _secret, ...unchanged } = settings;
    await f.service.save({ ...unchanged, id: a.id, revision: 1, label: 'Renamed' });
    expect(view()).toMatchObject({ detectedContextWindowTokens: 600_000, detectedContextWindowSource: 'provider' });
    await f.service.save({ ...settings, id: a.id, revision: 2, secret: 'another-fixture-key' });
    expect(view()).toMatchObject({ detectedContextWindowTokens: 1_000_000, detectedContextWindowSource: 'table' });
    expect((await pool.query('select reported_context_windows as m from core.provider_accounts where id=$1', [a.id])).rows[0].m).toEqual({});
  });
  it('fills an Anthropic account\'s windows in the background, at start and after a new key, and only for accounts that can say one', async () => {
    const f = fixture({}); await f.service.initialize();
    const listed = { models: [{ id: 'claude-sonnet-5', name: 'S', isDefault: false, contextWindow: 1_000_000 }, { id: 'claude-haiku-4-5', name: 'H', isDefault: false, contextWindow: 200_000 }], truncated: false };
    f.listModels.mockResolvedValue(listed as never);
    // Saved before the gateway kept windows: nothing is fetched until it starts.
    const a = await f.service.save(settings);
    await f.service.save({ label: 'Disabled', kind: 'anthropic', auth: 'api-key', defaultModel: 'claude-sonnet-5', enabled: false, secret: 'disabled-fixture-key' });
    await f.service.save({ label: 'OpenAI', kind: 'openai', auth: 'api-key', defaultModel: 'gpt-5', enabled: true, secret: 'sk-fixture-openai-0123456789' });
    expect(f.listModels).not.toHaveBeenCalled();
    const windows = async (id: string) => (await pool.query('select reported_context_windows as m from core.provider_accounts where id=$1', [id])).rows[0]?.m;
    f.service.refreshWindows();
    await vi.waitFor(async () => expect(await windows(a.id)).toEqual({ 'claude-sonnet-5': 1_000_000, 'claude-haiku-4-5': 200_000 }));
    // One list, without the capability sweep: the disabled account and the OpenAI one are not asked.
    expect(f.listModels).toHaveBeenCalledTimes(1);
    expect((f.listModels.mock.calls[0] as unknown[] | undefined)?.[2]).toEqual({ capabilities: false, capabilitiesFor: ['claude-sonnet-5'] });
    await vi.waitFor(() => expect(f.service.view().accounts.find(x => x.id === a.id)).toMatchObject({ detectedContextWindowTokens: 1_000_000, detectedContextWindowSource: 'provider' }));
    // From now on a new key fetches its account's windows at once.
    f.listModels.mockResolvedValue({ models: [{ id: 'claude-sonnet-5', name: 'S', isDefault: false, contextWindow: 900_000 }], truncated: false } as never);
    await f.service.save({ ...settings, id: a.id, revision: 1, secret: 'rotated-fixture' });
    await vi.waitFor(async () => expect((await windows(a.id))['claude-sonnet-5']).toBe(900_000));
    // A label edit does not.
    const calls = f.listModels.mock.calls.length;
    const { secret: _secret, ...unchanged } = settings;
    await f.service.save({ ...unchanged, id: a.id, revision: 2, label: 'Renamed' });
    expect(f.listModels).toHaveBeenCalledTimes(calls);
    expect((await windows(a.id))['claude-sonnet-5']).toBe(900_000);
    // A failing list is silent, and the table answers meanwhile.
    f.listModels.mockRejectedValue(new Error('down'));
    const b = await f.service.save({ ...settings, label: 'Second' });
    await vi.waitFor(() => expect(f.listModels).toHaveBeenCalledTimes(calls + 1));
    expect(f.service.view().accounts.find(x => x.id === b.id)).toMatchObject({ detectedContextWindowTokens: 1_000_000, detectedContextWindowSource: 'table' });
  });
  it('fills an mlxh account\'s windows from its max_prompt_tokens, else 8192, and flags its image models', async () => {
    const f = fixture({}); await f.service.initialize();
    const probe = vi.fn(async (_opts: unknown) => ({ running: true, baseUrl: 'http://127.0.0.1:1060/v1', manager: true,
      models: [{ id: 'gemma4-e2b-it', loaded: true, kind: 'language' as const }, { id: 'klein', loaded: true, kind: 'image' as const }] }));
    const service = new ProviderAccounts({ ...f.service.deps, probeMlxh: probe as never }); await service.initialize();
    f.listModels.mockResolvedValue({ models: [{ id: 'gemma4-e2b-it', name: 'gemma4-e2b-it', isDefault: false }, { id: 'klein', name: 'klein', isDefault: false }], truncated: false } as never);
    const a = await service.save({ label: 'mlxh', kind: 'openai-compatible', auth: 'none', baseUrl: 'http://127.0.0.1:1060/v1', defaultModel: 'gemma4-e2b-it', enabled: true });
    const view = () => service.view().accounts.find(x => x.id === a.id)!;
    // Before any list: mlxh's default limit, not the model's own window.
    expect(view()).toMatchObject({ detectedContextWindowTokens: 8192, detectedContextWindowSource: 'mlxh' });
    const listed = await service.models(a.id, true);
    expect(probe).toHaveBeenCalledWith({ baseUrl: 'http://127.0.0.1:1060/v1' });
    expect(listed.models).toEqual([
      { id: 'gemma4-e2b-it', name: 'gemma4-e2b-it', isDefault: false, contextWindow: 8192 },
      { id: 'klein', name: 'klein', isDefault: false, contextWindow: 8192, image: true },
    ]);
    const { rows } = await pool.query('select reported_context_windows as m, mlxh_prompt_limit as l from core.provider_accounts where id=$1', [a.id]);
    // Only the limit mlxh enforces is kept, in its own column; never a number from buddi's table.
    expect(rows[0]).toEqual({ m: {}, l: 8192 });
    // A number on the list loses to the limit mlxh enforces.
    f.listModels.mockResolvedValueOnce({ models: [{ id: 'gemma4-e2b-it', name: 'gemma4-e2b-it', isDefault: false, contextWindow: 131_072 }], truncated: false } as never);
    expect((await service.models(a.id, true)).models[0]?.contextWindow).toBe(8192);
    expect(view()).toMatchObject({ detectedContextWindowTokens: 8192, detectedContextWindowSource: 'mlxh', mlxh: true });
    // The limit off: the list's own number decides, and says so.
    probe.mockResolvedValueOnce({ running: true, baseUrl: 'http://127.0.0.1:1060/v1', manager: false, maxPromptTokens: 0,
      models: [{ id: 'gemma4-e2b-it', loaded: true, kind: 'language' as const }] } as never);
    f.listModels.mockResolvedValueOnce({ models: [{ id: 'gemma4-e2b-it', name: 'gemma4-e2b-it', isDefault: false, contextWindow: 131_072 }], truncated: false } as never);
    await service.models(a.id, true);
    expect(view()).toMatchObject({ detectedContextWindowTokens: 131_072, detectedContextWindowSource: 'provider', mlxh: true });
    // A pinned server that reports its own limit wins.
    probe.mockResolvedValueOnce({ running: true, baseUrl: 'http://127.0.0.1:1060/v1', manager: false, maxPromptTokens: 40960,
      models: [{ id: 'gemma4-e2b-it', loaded: true, kind: 'language' as const }] } as never);
    await service.models(a.id, true);
    expect(view()).toMatchObject({ detectedContextWindowTokens: 40960, detectedContextWindowSource: 'mlxh' });
    // Another compatible endpoint is never probed.
    probe.mockClear();
    const other = await service.save({ label: 'Local', kind: 'openai-compatible', auth: 'none', baseUrl: 'http://localhost:11434/v1', defaultModel: 'qwen3:8b', enabled: true });
    await service.models(other.id, true);
    expect(probe).not.toHaveBeenCalled();
    expect(service.view().accounts.find(x => x.id === other.id)).toMatchObject({ detectedContextWindowSource: 'table' });
  });
  it('treats every identity change the same: windows and mlxh limit cleared, then the new endpoint asked', async () => {
    const f = fixture({}); await f.service.initialize();
    const windows = async (id: string) => (await pool.query('select reported_context_windows as m, mlxh_prompt_limit as l from core.provider_accounts where id=$1', [id])).rows[0];
    const seed = (id: string) => pool.query(`update core.provider_accounts set reported_context_windows='{"old-model":64000}'::jsonb, mlxh_prompt_limit=4096 where id=$1`, [id]);
    f.listModels.mockResolvedValue({ models: [{ id: 'qwen3:8b', name: 'q', isDefault: false, contextWindow: 40_000 }], truncated: false } as never);
    const local = await f.service.save({ label: 'Local', kind: 'openai-compatible', auth: 'none', baseUrl: 'http://localhost:11434/v1', defaultModel: 'qwen3:8b', enabled: true });
    await seed(local.id); await f.service.refresh();
    f.service.refreshWindows();
    await vi.waitFor(async () => expect(await windows(local.id)).toEqual({ m: { 'qwen3:8b': 40_000 }, l: 4096 }));
    // A no-key endpoint's new address is another host: cleared, and asked again.
    await seed(local.id); await f.service.refresh();
    f.listModels.mockResolvedValue({ models: [{ id: 'qwen3:8b', name: 'q', isDefault: false, contextWindow: 32_768 }], truncated: false } as never);
    await f.service.save({ label: 'Local', kind: 'openai-compatible', auth: 'none', baseUrl: 'http://localhost:11435/v1', defaultModel: 'qwen3:8b', enabled: true, id: local.id, revision: 1 });
    await vi.waitFor(async () => expect(await windows(local.id)).toEqual({ m: { 'qwen3:8b': 32_768 }, l: null }));
    // ChatGPT signed out: its windows go too.
    const codex = await f.service.save(codexSettings);
    await seed(codex.id); await f.service.refresh();
    const lists = f.listModels.mock.calls.length;
    await f.service.codexAction(codex.id, 'logout', 1);
    expect(await windows(codex.id)).toEqual({ m: {}, l: null });
    // A new account version, so a listing in flight writes nothing; and no listing for a signed-out account.
    expect(f.service.view().accounts.find(x => x.id === codex.id)?.revision).toBe(2);
    expect(f.listModels).toHaveBeenCalledTimes(lists);
  });
  it('never writes a listing\'s windows onto an account that changed while it was listing', async () => {
    const f = fixture(); await f.service.initialize(); const a = await f.service.save(settings);
    // Another process changes the key between the listing's own check and its write.
    let interleave: (() => Promise<unknown>) | null = () => pool.query(`update core.provider_accounts set revision=revision+1, reported_context_windows='{}'::jsonb where id=$1`, [a.id]);
    const racing = { connect: pool.connect.bind(pool), query: async (text: string, params?: unknown[]) => {
      if (interleave && String(text).includes('set reported_context_windows=$2')) { const run = interleave; interleave = null; await run(); }
      return pool.query(text, params as never);
    } };
    const service = new ProviderAccounts({ ...f.service.deps, pool: racing as never }); await service.initialize();
    f.listModels.mockResolvedValueOnce({ models: [{ id: 'claude-sonnet-5', name: 'S', isDefault: true, contextWindow: 500_000 }], truncated: false } as never);
    await service.models(a.id, true);
    expect(interleave).toBeNull();
    expect((await pool.query('select reported_context_windows as m from core.provider_accounts where id=$1', [a.id])).rows[0].m).toEqual({});
  });
  it('the newest-started listing publishes, whichever finishes last', async () => {
    const ordinaryList = { models: [{ id: 'claude-sonnet-5', name: 'S', isDefault: true, contextWindow: 400_000 }, { id: 'gone-model', name: 'G', isDefault: false, contextWindow: 64_000 }], truncated: false };
    const forcedList = { models: [{ id: 'claude-sonnet-5', name: 'S', isDefault: true, contextWindow: 500_000 }], truncated: false };
    for (const last of ['ordinary', 'forced'] as const) {
      const f = fixture(); await f.service.initialize(); const a = await f.service.save(settings);
      const answers: Array<(value: unknown) => void> = [];
      f.listModels.mockImplementation(() => new Promise(resolve => { answers.push(resolve); }) as never);
      const ordinary = f.service.models(a.id);
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      // A forced call during the ordinary one makes its own listing.
      const forced = f.service.models(a.id, true);
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      if (last === 'ordinary') {
        answers[1]!(forcedList); await forced;
        answers[0]!(ordinaryList); await ordinary;
      } else {
        answers[0]!(ordinaryList); await ordinary;
        answers[1]!(forcedList); await forced;
      }
      expect(f.listModels).toHaveBeenCalledTimes(2);
      const stored = (await pool.query('select reported_context_windows as m from core.provider_accounts where id=$1', [a.id])).rows[0].m;
      expect(stored, `${last} finished last`).toEqual({ 'claude-sonnet-5': 500_000 });
      // The cache is the forced list too: an ordinary call now answers from it.
      expect((await f.service.models(a.id)).models, `${last} finished last`).toEqual(forcedList.models);
      expect(f.listModels).toHaveBeenCalledTimes(2);
    }
  });
  it('hands a plugin each account with its audio capabilities and never a key (host API 1.30)', async () => {
    const f = fixture({}); await f.service.initialize();
    const openai = await f.service.save({ label: 'OpenAI key', kind: 'openai', auth: 'api-key', defaultModel: 'gpt-5', enabled: true, secret: 'sk-fixture-openai-0123456789' });
    const gemini = await f.service.save({ label: 'Gemini', kind: 'openai-compatible', auth: 'api-key', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/', defaultModel: 'gemini-2.5-flash', enabled: true, secret: 'gemini-fixture-key-0123456789' });
    const local = await f.service.save({ label: 'Local', kind: 'openai-compatible', auth: 'none', baseUrl: 'http://localhost:11434/v1', defaultModel: 'qwen3:8b', enabled: true });
    const codex = await f.service.save(codexSettings);
    const claude = await f.service.save(settings);
    const listed = f.service.pluginAccess().list();
    const caps = (id: string) => listed.find((a) => a.id === id)?.capabilities;
    expect(caps(openai.id)).toEqual({ audioIn: true, audioOut: true, source: 'known' });
    expect(caps(gemini.id)).toEqual({ audioIn: true, audioOut: true, source: 'known' });
    expect(caps(local.id)).toEqual({ audioIn: false, audioOut: false, source: 'probe' });
    expect(caps(codex.id)).toEqual({ audioIn: false, audioOut: false, source: 'none' });
    expect(caps(claude.id)).toEqual({ audioIn: false, audioOut: false, source: 'none' });
    expect(JSON.stringify(listed)).not.toMatch(/fixture-openai|gemini-fixture|private-fixture/);
  });
  it('redacts discovery failures and never falls back to another credential', async () => {
    const f = fixture(); await f.service.initialize(); const a = await f.service.save(settings);
    f.listModels.mockRejectedValue(Object.assign(new Error('SECRET-RESPONSE'), { status: 401 }));
    await expect(f.service.models(a.id)).rejects.toThrow('did not accept this key');
    expect(f.listModels).toHaveBeenCalledTimes(1);
    await expect(f.service.models('missing')).rejects.toThrow('not found');
  });
  it('coalesces concurrent discovery and refuses results from an edited account', async () => {
    const f = fixture(); await f.service.initialize(); const a = await f.service.save(settings);
    let finish!: (value: { models: Array<{ id: string; name: string; isDefault: boolean }>; truncated: boolean }) => void;
    f.listModels.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const one = f.service.models(a.id), two = f.service.models(a.id);
    const settled = Promise.allSettled([one, two]);
    await vi.waitFor(() => expect(f.listModels).toHaveBeenCalledTimes(1));
    await f.service.save({ ...settings, id: a.id, revision: 1, label: 'Edited' });
    finish({ models: [], truncated: false });
    const results = await settled;
    expect(results.every(r => r.status === 'rejected')).toBe(true);
    expect(f.listModels).toHaveBeenCalledTimes(1);
  });
  it('routes Codex discovery through its native account lease, never the API', async () => {
    const f = fixture({}); await f.service.initialize();
    const a = await f.service.save(codexSettings);
    vi.spyOn(f.service.codex!, 'models').mockResolvedValue({ models: [{ id: 'gpt-test', name: 'Test', isDefault: true }], truncated: false });
    expect((await f.service.models(a.id)).models[0]?.isDefault).toBe(true);
    expect(f.listModels).not.toHaveBeenCalled();
  });
  const metadata = (f: ReturnType<typeof fixture>, id: string) => {
    const a = f.service.view().accounts.find(a => a.id === id)!;
    return { id: a.id, revision: a.revision, label: a.label, kind: a.kind, auth: a.auth, baseUrl: a.baseUrl, defaultModel: a.defaultModel, enabled: a.enabled };
  };
  it('gates native accounts and forbids pasted tokens or API fallback', async () => {
    const disabled = fixture({ BUDDI_SUBSCRIPTION_SIGNINS: 'off' }); await disabled.service.initialize();
    await expect(disabled.service.save(codexSettings)).rejects.toThrow('turned off');
    expect(disabled.service.view()).toMatchObject({ codexEnabled: false, anthropicOAuthEnabled: false });
    const f = fixture({}); await f.service.initialize();
    await expect(f.service.save({ ...codexSettings, secret: 'pasted-token' })).rejects.toThrow('device sign-in');
    await expect(f.service.save({ ...codexSettings, auth: 'api-key' })).rejects.toThrow('require ChatGPT');
    const account = await f.service.save(codexSettings);
    expect(f.service.view().accounts.find(a => a.id === account.id)).toMatchObject({ kind: 'codex', configured: false });
    await expect(f.service.test(account.id)).rejects.toThrow('output-token cap');
    expect(f.test).not.toHaveBeenCalled();
  });
  it('serializes native credentials across processes and allows disabling and removal', async () => {
    const f = fixture({}); await f.service.initialize();
    const account = await f.service.save(codexSettings);
    let finish!: () => void;
    vi.spyOn(f.service.codex!, 'login').mockResolvedValue({ view: { state: 'pending' }, finished: new Promise<void>(resolve => { finish = resolve; }) });
    await f.service.codexAction(account.id, 'login', 1);
    const other = fixture({}); await other.service.initialize();
    await expect(other.service.save({ ...metadata(other, account.id), enabled: false })).rejects.toThrow('busy');
    finish();
    await vi.waitFor(async () => {
      const client = await pool.connect();
      try {
        const result = await client.query("select pg_try_advisory_lock(hashtext('buddi-codex'),hashtext($1)) as acquired", [account.id]);
        expect(result.rows[0].acquired).toBe(true);
        await client.query("select pg_advisory_unlock(hashtext('buddi-codex'),hashtext($1))", [account.id]);
      } finally { client.release(); }
    });
    await other.service.save({ ...metadata(other, account.id), enabled: false });
    await other.service.remove(account.id, 2);
    expect(other.service.view().accounts.some(a => a.id === account.id)).toBe(false);
  });
  it('removes an account whose only assignment is an agent that was deleted', async () => {
    const f = fixture({}); await f.service.initialize();
    const account = await f.service.save(settings);
    f.agents.push({ id: 'credit-coach' } as CatalogAgent);
    await f.service.assign('credit-coach', { accountId: account.id, model: 'claude-sonnet-5' });
    const still = f.service.view().accounts.find(a => a.id === account.id)!;
    expect(still.assignedAgents).toEqual(['credit-coach']);
    await expect(f.service.remove(account.id, still.revision)).rejects.toThrow('Reassign');
    // The agent's file is deleted; its assignment row is not.
    f.agents.splice(f.agents.findIndex(a => a.id === 'credit-coach'), 1);
    const orphaned = f.service.view().accounts.find(a => a.id === account.id)!;
    expect(orphaned.assignedAgents).toEqual([]);
    await f.service.remove(account.id, orphaned.revision);
    expect(f.service.view().accounts.some(a => a.id === account.id)).toBe(false);
    const { rows } = await pool.query('select 1 from core.agent_provider_accounts where agent_id = $1', ['credit-coach']);
    expect(rows).toHaveLength(0);
  });
  it('migrates existing choices atomically and never reassigns on restart or discovers another key', async () => {
    const f = fixture(); await f.service.initialize();
    // OpenAI's legacy key becomes an account; Anthropic has no legacy variable,
    // so the Anthropic agent is left for the owner to give an account.
    expect(f.service.view().bindings).toEqual([{ agentId: 'scout', accountId: 'legacy-openai-api', model: 'gpt-5' }]);
    expect(f.service.view().accounts.map(a => a.id)).toEqual(['legacy-openai-api']);
    expect(f.service.selection({ id: 'ledger' } as AgentFrontmatter).availability.ok).toBe(false);
    const created = await f.service.save(settings);
    await f.service.assign('ledger', { accountId: created.id, model: 'claude-haiku-4-5' });
    f.env.OPENAI_API_KEY = 'another-fixture-api';
    await f.service.initialize();
    expect(f.service.view().bindings.find(b => b.agentId === 'ledger')).toMatchObject({ accountId: created.id, model: 'claude-haiku-4-5' });
    f.agents.push({ id: 'new-agent' } as CatalogAgent);
    await f.service.initialize();
    expect(f.service.selection({ id: 'new-agent' } as AgentFrontmatter).availability.ok).toBe(false);
  });
  it('keeps independent accounts and secret values out of SQL, UI responses and the environment', async () => {
    const f = fixture(); await f.service.initialize();
    const a = await f.service.save(settings), b = await f.service.save({ ...settings, label: 'Second', secret: 'other-private-fixture' });
    expect(a.id).not.toBe(b.id);
    const rows = (await pool.query('select * from core.provider_accounts')).rows;
    expect(JSON.stringify(rows)).not.toContain('private-fixture');
    expect(JSON.stringify(f.service.view())).not.toContain('private-fixture');
    expect(JSON.stringify(f.env)).not.toContain('private-fixture');
    await f.service.test(a.id); await f.service.test(b.id);
    expect(f.test.mock.calls.map(c => (c[0] as { secret: string }).secret)).toEqual(['private-fixture-value', 'other-private-fixture']);
  });
  it('keeps an active run pinned and refuses disabled/changed accounts before network calls', async () => {
    const f = fixture(); await f.service.initialize();
    const a = await f.service.save(settings), b = await f.service.save({ ...settings, label: 'Second' });
    await f.service.assign('ledger', { accountId: a.id, model: 'claude-sonnet-5' });
    const ref = f.service.selection({ id: 'ledger' } as AgentFrontmatter).provider;
    const runtime = f.service.provider(ref);
    await f.service.assign('ledger', { accountId: b.id, model: 'claude-sonnet-5' });
    expect(ref.accountId).toBe(a.id);
    await f.service.save({ ...metadata(f, a.id), enabled: false });
    await expect(runtime.complete({ system: '', tools: [], messages: [] })).rejects.toThrow('changed');
    expect(f.service.selection({ id: 'ledger' } as AgentFrontmatter).provider.accountId).toBe(b.id);
  });
  it('protects assignments, stale edits, endpoint credentials and unsupported auth', async () => {
    const f = fixture(); await f.service.initialize();
    const a = await f.service.save(settings);
    await f.service.assign('ledger', { accountId: a.id, model: 'claude-sonnet-5' });
    await expect(f.service.remove(a.id, 1)).rejects.toThrow('Reassign');
    await f.service.save({ ...metadata(f, a.id), label: 'Renamed' });
    await expect(f.service.save({ ...metadata(f, a.id), revision: 1 })).rejects.toThrow('changed');
    await expect(f.service.assign('ledger', { accountId: a.id, model: 'gpt-5' })).rejects.toThrow();
    await expect(f.service.save({ ...settings, auth: 'setup-token' })).rejects.toThrow('Invalid account settings');
    const local = await f.service.save({ ...settings, kind: 'openai-compatible', baseUrl: 'https://one.example/v1', defaultModel: 'custom-model' });
    await expect(f.service.save({ ...metadata(f, local.id), baseUrl: 'https://two.example/v1' })).rejects.toThrow('credential again');
  });
  it('rotates independently and never resurrects the old environment credential', async () => {
    const f = fixture(); await f.service.initialize();
    const id = 'legacy-openai-api';
    await f.service.save({ ...metadata(f, id), secret: 'rotated-private-fixture' });
    await f.service.test(id);
    expect(f.test).toHaveBeenLastCalledWith(expect.objectContaining({ secret: 'rotated-private-fixture' }));
    const row = (await pool.query('select secret_ref, legacy_env from core.provider_accounts where id=$1', [id])).rows[0];
    expect(row.legacy_env).toBeNull();
    // The rotated credential is an owner secret: deleting its storage entry
    // (not the retired raw name) is what takes the account offline.
    const { rows: secretRows } = await pool.query('select id from core.secrets where name = $1', [row.secret_ref]);
    await f.vault.delete(`owner-secret:${secretRows[0].id}`);
    await f.service.load();
    expect((await f.service.test(id)).state).toBe('unavailable');
    expect(f.test).toHaveBeenCalledTimes(1);
  });
  it('redacts provider failures and discards a test result if its account changed', async () => {
    const f = fixture(); await f.service.initialize();
    const a = await f.service.save(settings);
    // The provider's words reach Details only, and never with the key in them.
    f.test.mockRejectedValueOnce(Object.assign(new Error('SECRET RESPONSE private-fixture-value'), { status: 401 }));
    const refused = await f.service.test(a.id);
    expect(refused).toMatchObject({ state: 'authentication-error', detail: expect.stringContaining('SECRET RESPONSE') });
    expect(refused.message).not.toContain('SECRET');
    expect(JSON.stringify(f.service.view())).not.toContain('private-fixture-value');
    f.test.mockRejectedValueOnce(Object.assign(new Error('SECRET RESPONSE'), { status: 429, retryAt: '2026-09-19T04:00:00.000Z' }));
    expect(await f.service.test(a.id)).toMatchObject({ state: 'rate-limited', httpStatus: 429, retryAt: '2026-09-19T04:00:00.000Z' });
    expect(f.service.view().accounts.find(row => row.id === a.id)?.test?.retryAt).toBe('2026-09-19T04:00:00.000Z');
    expect(f.service.view().accounts.find(row => row.id === a.id)?.test?.message).not.toContain('SECRET');
    let finish!: () => void;
    f.test.mockImplementationOnce(() => new Promise<void>(r => { finish = r; }));
    const testing = f.service.test(a.id);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await expect(f.service.test(a.id)).rejects.toThrow('already running');
    await f.service.save({ ...metadata(f, a.id), label: 'Updated' });
    finish(); await expect(testing).rejects.toThrow('changed');
  });
  it('scrubs a credential the provider echoes in a successful reply, before the reply is cut short', async () => {
    const f = fixture(); await f.service.initialize();
    const a = await f.service.save(settings);
    // The key straddles the 40-character cut: scrubbing after the cut would
    // leave its first characters behind.
    const echo = `${'x'.repeat(29)} private-fixture-value and more`;
    f.test.mockResolvedValueOnce({ content: [{ type: 'text', text: echo }], usage: { input: 10, output: 5 } } as never);
    const result = await f.service.test(a.id);
    expect(result.state).toBe('connected');
    for (const shown of [result.reply ?? '', result.message, JSON.stringify(f.service.view())]) {
      expect(shown).not.toContain('private-fixture-value');
      expect(shown).not.toContain('private-fi');
    }
  });
  it('answers a test again within the cooldown, and calls the provider once it has passed or the account changed', async () => {
    const f = fixture(); await f.service.initialize();
    const a = await f.service.save(settings);
    const first = await f.service.test(a.id, { reuseWithinMs: 10_000 });
    expect(await f.service.test(a.id, { reuseWithinMs: 10_000 })).toBe(first);
    expect(f.test).toHaveBeenCalledTimes(1);
    await f.service.test(a.id, { reuseWithinMs: 10_000, now: Date.parse(first.checkedAt) + 10_001 });
    expect(f.test).toHaveBeenCalledTimes(2);
    await f.service.save({ ...metadata(f, a.id), label: 'Renamed' });
    await f.service.test(a.id, { reuseWithinMs: 10_000 });
    expect(f.test).toHaveBeenCalledTimes(3);
    // Without the option (a direct caller), every test calls the provider.
    await f.service.test(a.id);
    expect(f.test).toHaveBeenCalledTimes(4);
  });
  it('does not migrate a removed legacy credential back into service', async () => {
    const f = fixture();
    await pool.query("insert into core.provider_credential_state(name,removed) values ('OPENAI_API_KEY',true)");
    await f.service.initialize();
    expect(f.service.view().accounts.find(a => a.id === 'legacy-openai-api')?.enabled).toBe(false);
  });
  it('fails closed when vault deletion fails, and removal survives reinitialization', async () => {
    const f = fixture(); await f.service.initialize();
    const a = await f.service.save(settings);
    vi.spyOn(f.vault, 'delete').mockRejectedValueOnce(new Error('SECRET'));
    await expect(f.service.remove(a.id, 1)).rejects.toThrow('Account disabled');
    expect(f.service.view().accounts.find(row => row.id === a.id)?.enabled).toBe(false);
    await f.service.remove(a.id, 2);
    await f.service.initialize();
    expect(f.service.view().accounts.find(row => row.id === a.id)).toBeUndefined();
  });
  it('remembers which models take images, from the host and from a refusal, and sends a blind one none', async () => {
    const f = fixture(); await f.service.initialize();
    let refuse = true;
    const server = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const hasImage = JSON.stringify(body.messages).includes('image_url');
      res.setHeader('content-type', 'application/json');
      if (hasImage && refuse) { res.statusCode = 400; res.end(JSON.stringify({ error: { message: 'this model does not support image input', type: 'invalid_request_error' } })); return; }
      res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as { port: number }).port;
      const a = await f.service.save({ label: 'Local', kind: 'openai-compatible', auth: 'none', baseUrl: `http://127.0.0.1:${port}/v1`, defaultModel: 'text-only', enabled: true });
      await f.service.assign('ledger', { accountId: a.id, model: 'text-only' });
      const kept = async () => (await pool.query('select model_vision as m from core.provider_accounts where id=$1', [a.id])).rows[0].m;
      const refusals = async () => (await pool.query('select model_refusals as m from core.provider_accounts where id=$1', [a.id])).rows[0].m;
      const revision = async () => (await pool.query('select revision from core.provider_accounts where id=$1', [a.id])).rows[0].revision;
      const sees = (model: string) => f.service.provider({ kind: 'openai', accountId: a.id, model } as never).capabilities?.multimodalImage;
      // Nothing learned: the row stands.
      expect(sees('text-only')).toBe(true);
      // The host says (Ollama's capability list, through the picker's sweep).
      f.listModels.mockResolvedValueOnce({ models: [{ id: 'text-only', name: 'T', isDefault: true, vision: false }, { id: 'eyes', name: 'E', isDefault: false, vision: true }, { id: 'far:cloud', name: 'F', isDefault: false, vision: true }, { id: 'proxied', name: 'P', isDefault: false, vision: true, remote: true }], truncated: false } as never);
      await f.service.models(a.id, true);
      await vi.waitFor(async () => expect(await kept()).toEqual({ 'text-only': 'blind', eyes: 'sees', 'far:cloud': 'remote', proxied: 'remote' }));
      expect(f.service.modelVision(a.id, 'text-only')).toBe('blind');
      expect(sees('text-only')).toBe(false);
      expect(sees('eyes')).toBe(true);
      // A remote model still sees, for the agent that chose it; it only never describes.
      expect(sees('proxied')).toBe(true);
      expect(f.service.localVisionModels().filter((m) => m.accountId === a.id).map((m) => m.model)).toEqual(['eyes']);
      // A model the host calls seeing that turns an image down is remembered as refusing, apart from the host's word.
      const image = { role: 'user' as const, content: [{ type: 'image' as const, mime: 'image/png', data: 'iVBORw0K' }] };
      await expect(f.service.provider({ kind: 'openai', accountId: a.id, model: 'eyes' } as never).complete({ system: 's', messages: [image], tools: [] })).rejects.toMatchObject({ reason: 'images-unsupported' });
      expect(Object.keys(await refusals())).toEqual(['eyes']);
      expect(sees('eyes')).toBe(false);
      // The host's word does not undo a refusal.
      f.listModels.mockResolvedValueOnce({ models: [{ id: 'text-only', name: 'T', isDefault: true, vision: false }, { id: 'eyes', name: 'E', isDefault: false, vision: true }], truncated: false } as never);
      await f.service.models(a.id, true);
      expect(sees('eyes')).toBe(false);
      // That full listing no longer has the cloud models: they are forgotten.
      await vi.waitFor(async () => expect(await kept()).toEqual({ 'text-only': 'blind', eyes: 'sees' }));
      // A refusal older than a week is tried again.
      await pool.query(`update core.provider_accounts set model_refusals=$2::jsonb where id=$1`, [a.id, JSON.stringify({ eyes: new Date(Date.now() - REFUSAL_TTL_MS - 1000).toISOString() })]);
      await f.service.load();
      expect(sees('eyes')).toBe(true);
      // Saving the account (any edit) clears a recent one.
      await pool.query(`update core.provider_accounts set model_refusals=$2::jsonb where id=$1`, [a.id, JSON.stringify({ eyes: new Date().toISOString() })]);
      await f.service.load();
      expect(sees('eyes')).toBe(false);
      await f.service.save({ label: 'Local eyes', kind: 'openai-compatible', auth: 'none', baseUrl: `http://127.0.0.1:${port}/v1`, defaultModel: 'text-only', enabled: true, id: a.id, revision: await revision() });
      expect(await refusals()).toEqual({});
      expect(sees('eyes')).toBe(true);
      // So does testing it.
      await pool.query(`update core.provider_accounts set model_refusals=$2::jsonb where id=$1`, [a.id, JSON.stringify({ eyes: new Date().toISOString() })]);
      await f.service.load();
      await f.service.test(a.id);
      expect(await refusals()).toEqual({});
      expect(sees('eyes')).toBe(true);
      // A new endpoint forgets everything learned from the old one.
      refuse = false;
      await f.service.save({ label: 'Local', kind: 'openai-compatible', auth: 'none', baseUrl: `http://localhost:${port}/v1`, defaultModel: 'text-only', enabled: true, id: a.id, revision: await revision() });
      expect(await kept()).toEqual({});
    } finally { await new Promise<void>((r, reject) => server.close(e => e ? reject(e) : r())); }
  });
  it('the background refresh sweeps a local Ollama for vision models, and only used models elsewhere', async () => {
    const f = fixture();
    await pool.query(`insert into core.provider_accounts (id,label,kind,auth,base_url,default_model) values ('sweep-local','L','openai-compatible','none','http://127.0.0.1:11434/v1','qwen3:8b')`);
    await f.service.initialize();
    f.listModels.mockImplementation(async () => ({ models: [{ id: 'qwen3:8b', name: 'Q', isDefault: false, vision: false }, { id: 'gemma4:12b', name: 'G', isDefault: false, vision: true }], truncated: false }) as never);
    f.service.refreshWindows();
    await vi.waitFor(() => expect(f.service.localVisionModels().filter((m) => m.accountId === 'sweep-local').map((m) => m.model)).toEqual(['gemma4:12b']));
    const call = f.listModels.mock.calls.find((c) => (c[0] as { baseUrl?: string }).baseUrl === 'http://127.0.0.1:11434/v1');
    expect((call as unknown[] | undefined)?.[2]).toEqual({ capabilities: true });
    await pool.query(`delete from core.provider_accounts where id='sweep-local'`);
  });
  it('describes images only with a seeing model on a loopback account that holds no device key', async () => {
    const f = fixture();
    const insert = (id: string, auth: string, baseUrl: string, defaultModel: string, vision: Record<string, string>, secretRef: string | null = null) => pool.query(
      `insert into core.provider_accounts (id,label,kind,auth,base_url,default_model,secret_ref,model_vision) values ($1,$1,'openai-compatible',$2,$3,$4,$5,$6::jsonb)`,
      [id, auth, baseUrl, defaultModel, secretRef, JSON.stringify(vision)]);
    await insert('vis-local', 'none', 'http://localhost:11434/v1', 'gemma4:12b', { 'gemma4:e4b': 'sees', 'gemma4:12b': 'sees', 'text-only': 'blind', 'qwen3-vl:235b': 'remote', 'kimi-k2:1t-cloud': 'sees' });
    await insert('vis-lan', 'none', 'http://192.168.1.20:11434/v1', 'llava', { llava: 'sees' });
    await insert('vis-cloud', 'device-key', 'https://ollama.com/v1', 'glm-5.3-flash', { 'glm-5.3-flash': 'sees' }, 'ref');
    await f.service.initialize();
    const local = f.service.localVisionModels().filter((m) => m.accountId.startsWith('vis-'));
    // The account's default model first; nothing off the machine (a cloud model the local Ollama forwards included), nothing blind.
    expect(local.map((m) => [m.accountId, m.model, m.isDefault])).toEqual([
      ['vis-local', 'gemma4:12b', true],
      ['vis-local', 'gemma4:e4b', false],
    ]);
    // A describer pinned to a cloud model falls through to a local one.
    const pinned = new ImageDescriber({ models: () => f.service.localVisionModels(), pool: { query: async () => ({ rows: [{ value: { mode: 'ollama', accountId: 'vis-local', model: 'kimi-k2:1t-cloud' } }] }) } as never, log: () => {} });
    await expect(pinned.available()).resolves.toBe('gemma4:12b');
    await pool.query(`delete from core.provider_accounts where id like 'vis-%'`);
  });
  it('sends a tool-calling turn through the explicitly assigned compatible endpoint', async () => {
    const f = fixture(); await f.service.initialize();
    let requestBody: any, authorization: string | undefined;
    const server = createServer(async (req, res) => {
      authorization = req.headers.authorization;
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      requestBody = JSON.parse(Buffer.concat(chunks).toString());
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'local-model', choices: [{ finish_reason: 'tool_calls', message: { content: null,
        tool_calls: [{ id: 'call-1', type: 'function', function: { name: requestBody.tools[0].function.name, arguments: '{"value":1}' } }] } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as { port: number }).port;
      const a = await f.service.save({ label: 'Local model', kind: 'openai-compatible', auth: 'none', baseUrl: `http://127.0.0.1:${port}/v1`, defaultModel: 'local-model', enabled: true });
      await f.service.assign('ledger', { accountId: a.id, model: 'local-model' });
      const ref = f.service.selection({ id: 'ledger' } as AgentFrontmatter).provider;
      const response = await f.service.provider(ref).complete({ system: 'fixture', messages: [], tools: [{ name: 'fixture.read', description: 'Read', input_schema: { type: 'object', properties: { value: { type: 'number' } } } }] });
      expect(authorization).toBeUndefined(); expect(requestBody.model).toBe('local-model');
      expect(response.content).toContainEqual({ type: 'tool_use', id: 'call-1', name: 'fixture.read', input: { value: 1 } });
    } finally { await new Promise<void>((r, reject) => server.close(e => e ? reject(e) : r())); }
  });
  it('keeps a spent daily quota on the account, refuses calls until the reset, and lifts it on success', async () => {
    const f = fixture(); await f.service.initialize();
    let calls = 0; let limited = true;
    const server = createServer(async (req, res) => {
      calls += 1;
      for await (const _ of req) { /* drain */ }
      res.setHeader('content-type', 'application/json');
      if (limited) {
        res.statusCode = 429;
        res.end(JSON.stringify([{ error: { code: 429, message: 'Quota exceeded for metric: generate_content_free_tier_requests, limit: 20. Please retry in 20s.', details: [
          { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] },
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '20s' }] } }]));
        return;
      }
      res.end(JSON.stringify({ model: 'm', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as { port: number }).port;
      const a = await f.service.save({ label: 'Free tier', kind: 'openai-compatible', auth: 'none', baseUrl: `http://127.0.0.1:${port}/v1`, defaultModel: 'm', enabled: true });
      await f.service.assign('ledger', { accountId: a.id, model: 'm' });
      const runtime = f.service.provider(f.service.selection({ id: 'ledger' } as AgentFrontmatter).provider);
      const request = { system: '', messages: [], tools: [] };
      const first = await runtime.complete(request).catch((e: unknown) => e) as { limit?: { scope: string; limit?: number } };
      expect(first.limit).toMatchObject({ scope: 'day', limit: 20 });
      expect(calls).toBe(1);
      expect(f.service.view().accounts.find(x => x.id === a.id)?.rateLimit).toMatchObject({ scope: 'day', limit: 20, freeTier: true });
      // A second service — another process — sees it too, and the provider is not asked again.
      const other = fixture(); await other.service.load();
      expect(other.service.rateLimit(a.id)?.scope).toBe('day');
      const second = await runtime.complete(request).catch((e: unknown) => e) as { status?: number; retryAt?: string };
      expect(second.status).toBe(429);
      expect(second.retryAt).toBeTruthy();
      expect(calls).toBe(1);
      // Past the reset, a call that works lifts the limit.
      await pool.query(`update core.provider_account_limits set until = now() - interval '1 second'`);
      limited = false;
      await runtime.complete(request);
      expect(calls).toBe(2);
      expect(f.service.rateLimit(a.id)).toBeNull();
      expect((await pool.query('select count(*)::int as n from core.provider_account_limits')).rows[0].n).toBe(0);
    } finally { await new Promise<void>((r, reject) => server.close(e => e ? reject(e) : r())); }
  });
  describe('the ready prompt, against recorded provider answers', () => {
    type Recorded = { status: number; headers?: Record<string, string>; body: unknown };
    async function against(recorded: Recorded, run: (f: ReturnType<typeof fixture>, base: string, sent: () => Record<string, any>) => Promise<void>) {
      const f = fixture();
      // No test double: the real adapter talks to a server replaying the provider.
      const service = new ProviderAccounts({ pool, env: f.env, vault: f.vault, catalog: () => f.catalog, reload: f.reload, listModels: f.listModels });
      await service.initialize();
      let body: Record<string, any> = {};
      const server = createServer(async (req, res) => {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        body = JSON.parse(Buffer.concat(chunks).toString());
        res.statusCode = recorded.status;
        res.setHeader('content-type', 'application/json');
        for (const [k, v] of Object.entries(recorded.headers ?? {})) res.setHeader(k, v);
        res.end(JSON.stringify(recorded.body));
      });
      await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
      try {
        await run({ ...f, service }, `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, () => body);
      } finally { await new Promise<void>((r, reject) => server.close(e => e ? reject(e) : r())); }
    }
    const account = (base: string, model = 'gemini-3.1-flash') => ({ label: 'Replay', kind: 'openai-compatible', auth: 'api-key', baseUrl: base, defaultModel: model, enabled: true, secret: 'replay-secret-key-0123456789' });

    it('ok: sends one five-token prompt with no tools and says what came back', async () => {
      await against({ status: 200, body: { model: 'gemini-3.1-flash', choices: [{ finish_reason: 'stop', message: { content: 'ready' } }], usage: { prompt_tokens: 14, completion_tokens: 2 } } }, async (f, base, sent) => {
        const a = await f.service.save(account(base));
        const result = await f.service.test(a.id);
        expect(sent().messages.at(-1).content).toContain('Reply with the single word: ready');
        expect(sent().max_tokens ?? sent().max_completion_tokens).toBe(5);
        expect(sent().tools ?? []).toEqual([]);
        expect(result).toMatchObject({ state: 'connected', model: 'gemini-3.1-flash', reply: 'ready', tokens: 16 });
        expect(result.message).toMatch(/^Asked gemini-3\.1-flash to say ready → it said ‘ready’ in \d+\.\d s · about 16 tokens\.$/);
      });
    });
    it('429 with a retry header: one sentence, the retry time and the raw words kept for Details', async () => {
      await against({ status: 429, headers: { 'retry-after': '30' }, body: { error: { message: 'Resource has been exhausted (e.g. check quota). key=replay-secret-key-0123456789', type: 'rate_limit' } } }, async (f, base) => {
        const a = await f.service.save(account(base));
        const result = await f.service.test(a.id);
        expect(result).toMatchObject({ state: 'rate-limited', httpStatus: 429 });
        expect(result.retryAt).toMatch(/^\d{4}-/);
        expect(result.message).toBe('Replay says this key has reached its limit for gemini-3.1-flash. Wait a little, or pick another model.');
        expect(result.detail).toContain('Resource has been exhausted');
        expect(JSON.stringify(f.service.view())).not.toContain('replay-secret-key-0123456789');
      });
    });
    it('403 model not allowed: says the key may not use the model, and what to do', async () => {
      await against({ status: 403, body: { error: { message: 'Permission denied: model gemini-3.1-pro is not allowed for this project.', type: 'permission_denied' } } }, async (f, base) => {
        const a = await f.service.save(account(base, 'gemini-3.1-pro'));
        const result = await f.service.test(a.id);
        expect(result).toMatchObject({ state: 'access-denied', httpStatus: 403 });
        expect(result.message).toBe('Replay says this key may not use gemini-3.1-pro. Check the key’s permissions, or pick another model.');
        expect(result.message).not.toContain('Permission denied');
        expect(result.detail).toContain('not allowed for this project');
      });
    });
    it('bad key: asks for a new key, never echoes it', async () => {
      await against({ status: 401, body: { error: { message: 'Incorrect API key provided: replay-secret-key-0123456789', type: 'invalid_request_error' } } }, async (f, base) => {
        const a = await f.service.save(account(base));
        const result = await f.service.test(a.id);
        expect(result).toMatchObject({ state: 'authentication-error', httpStatus: 401 });
        expect(result.message).toMatch(/^Replay did not accept this key\. Check it or paste a new one/);
        expect(result.detail).toContain('Incorrect API key');
        expect(result.detail).not.toContain('replay-secret-key-0123456789');
      });
    });
  });
});
