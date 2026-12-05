/**
 * `ctx.buddi`, built by core for each plugin (docs/plugin-host-api.md).
 *
 * What the spec promises, checked where it lives: the six always-present
 * areas and only the declared ones beside them; one host per plugin, however
 * many plugins share a run's context; the files and accounts scopes; the
 * transaction's search path; an undeclared host logged, not refused. The
 * database is created by this suite, named after this process, and dropped.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import { z } from 'zod';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPool, migrateCore } from '../db.js';
import { urlForDatabase } from '../backup/restore.js';
import { testDatabaseUrl } from '../testing/database-url.js';
import { ToolRegistry } from '../registry.js';
import { createAction } from '../actions/store.js';
import { runSources } from '../sources/run.js';
import { createSourceWatches } from '../sources/watch.js';
import { runSentinels } from '../sentinels/run.js';
import type { PluginManifest, CoreToolContext } from '../tools.js';
import type { ProviderAccountsAccess } from '../provider-accounts.js';
import { configurePluginHost, createPluginHost, hostBindingOf, resetPluginHost } from './build.js';
import type { BuddiHost } from './types.js';
import { BlockedError } from '../plugin/url.js';
import { clearChannels, deliverTo, listChannels } from '../notifications/channels.js';
import { activeVisionDescriber, activeVisionReader, clearVisionDescribers, clearVisionReaders } from '../vision/readers.js';
import type { RegisterHost } from './types.js';
import { setOwnerProfile } from '../onboarding/store.js';
import { countOpenAsks } from '../notifications/needs.js';

const databaseUrl = await testDatabaseUrl();
const suite = databaseUrl ? describe : describe.skip;

const DB = `buddi_host_${process.pid}`;

/** A plugin whose one tool hands back the host it was given. */
function plugin(name: string, extra: Partial<PluginManifest> = {}): PluginManifest {
  return {
    name,
    version: '1.0.0',
    schema: name,
    migrationsDir: '',
    tools: [
      {
        name: `${name}.host`,
        description: 'hand back ctx.buddi',
        tier: 'auto',
        input: z.object({}),
        execute: async (_input: unknown, ctx: CoreToolContext) => ctx.buddi,
      },
    ],
    ...extra,
  };
}

suite('ctx.buddi', () => {
  let admin: Pool;
  let pool: Pool;
  let dataDir: string;
  const now = new Date('2026-09-24T03:30:00Z');

  const ctx = (over: Partial<CoreToolContext> = {}): CoreToolContext => ({
    db: pool,
    ownerId: 'owner',
    now: () => now,
    timezone: 'America/New_York',
    agentId: 'assistant',
    ...over,
  });

  async function hostOf(registry: ToolRegistry, tool: string, over: Partial<CoreToolContext> = {}): Promise<BuddiHost> {
    const result = await registry.invoke(tool, {}, ctx(over));
    if (!result.ok) throw new Error(result.message);
    return result.output as BuddiHost;
  }

  beforeAll(async () => {
    admin = createPool(urlForDatabase(databaseUrl as string, 'postgres'));
    await admin.query(`drop database if exists "${DB}"`);
    await admin.query(`create database "${DB}"`);
    pool = createPool(urlForDatabase(databaseUrl as string, DB));
    await migrateCore(pool);
    await pool.query('create schema if not exists weather');
    await pool.query('create table weather.readings (id serial primary key, at text)');
    dataDir = mkdtempSync(path.join(tmpdir(), 'buddi-host-'));
  }, 120_000);

  afterEach(() => resetPluginHost());

  afterAll(async () => {
    await pool?.end().catch(() => {});
    await admin?.query(`drop database if exists "${DB}"`).catch(() => {});
    await admin?.end().catch(() => {});
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it('gives a plugin with no uses only the always-present areas', async () => {
    const registry = new ToolRegistry();
    registry.register(plugin('weather'));
    const host = await hostOf(registry, 'weather.host');
    expect(host.version).toBe('1.36');
    expect(host.plugin).toBe('weather');
    for (const area of ['owner', 'clock', 'db', 'dir', 'approvals', 'pages'] as const) {
      expect(host[area], area).toBeDefined();
    }
    for (const area of ['http', 'accounts', 'files', 'memory', 'proposals', 'schedule', 'secrets', 'channels'] as const) {
      expect(host[area], area).toBeUndefined();
    }
    expect(host.owner.id).toBe('owner');
    expect(host.owner.notify).toBeUndefined();
    expect(host.clock.today()).toBe('2026-09-23');
  });

  it("answers the owner's language as a tag, and nothing for what is not one", async () => {
    const registry = new ToolRegistry();
    registry.register(plugin('weather'));
    const host = await hostOf(registry, 'weather.host');
    await setOwnerProfile(pool, { language: null });
    expect(await host.owner.language()).toBeUndefined();
    await setOwnerProfile(pool, { language: 'Français' });
    expect(await host.owner.language()).toBe('fr');
    await setOwnerProfile(pool, { language: 'pt_br' });
    expect(await host.owner.language()).toBe('pt-BR');
    await setOwnerProfile(pool, { language: 'whatever I write in' });
    expect(await host.owner.language()).toBeUndefined();
    await setOwnerProfile(pool, { language: null });
  });

  it('lets a plugin that declared owner:channel add a channel from its register hook, in its own namespace', async () => {
    clearChannels();
    try {
      let seen: RegisterHost | undefined;
      const handed: unknown[] = [];
      const registry = new ToolRegistry();
      registry.register(plugin('pager', {
        uses: ['owner:channel'],
        register(host) {
          seen = host;
          expect(() => host.channels!.register({ kind: 'telegram.chat' } as never)).toThrow(/own namespace/);
          expect(() => host.channels!.register({ kind: 'pager.' } as never)).toThrow(/own namespace/);
          host.channels!.register({
            kind: 'pager.beep',
            can: { offers: false, attachments: false, markdown: false },
            async describe(buddi) {
              const { rows } = await buddi.db.query<{ on: boolean }>('select true as on');
              return rows[0]?.on ? { label: 'Pager', where: buddi.plugin } : null;
            },
            async deliver(message, buddi) {
              handed.push(message);
              return message.title === 'no' ? { refused: 'The pager is off.' } : { id: `${buddi.plugin}:${message.id}` };
            },
          });
        },
      }));
      expect(seen?.channels).toBeDefined();
      // Without a pool from the composition root the channel is not there.
      expect(await listChannels()).toEqual([]);

      configurePluginHost({ db: pool, publicOrigin: 'https://buddi.example.test/' });
      expect(await listChannels()).toEqual([
        { kind: 'pager.beep', label: 'Pager', where: 'pager', can: { offers: false, attachments: false, markdown: false } },
      ]);
      const offer = { id: 'o1', label: 'Look', prompt: 'secret prompt' } as never;
      expect(await deliverTo('pager.beep', {
        id: 'n1', kind: 'approval', urgency: 'now', title: 'Hi', text: 'there',
        link: { route: '#/chat/a/b' }, offers: [offer], actionId: 'a1',
      })).toEqual({ ok: true, id: 'pager:n1' });
      expect(handed[0]).toEqual({
        id: 'n1', kind: 'approval', urgency: 'now', title: 'Hi', text: 'there',
        link: { route: '#/chat/a/b', url: 'https://buddi.example.test/#/chat/a/b' },
        offers: [{ label: 'Look' }],
      });
      expect(await deliverTo('pager.beep', { id: 'n2', kind: 'recap', urgency: 'now', title: 'no' }))
        .toEqual({ ok: false, error: 'The pager is off.' });

      // Undeclared: no area, at register or on a call.
      let undeclared: RegisterHost | undefined;
      registry.register(plugin('quiet', { register(host) { undeclared = host; } }));
      expect(undeclared?.channels).toBeUndefined();
      expect((await hostOf(registry, 'quiet.host')).channels).toBeUndefined();
      expect((await hostOf(registry, 'pager.host')).channels).toBeDefined();

      // Disabled while buddi runs: its channel goes with it.
      registry.unregister('pager');
      expect((await listChannels()).map((c) => c.kind)).not.toContain('pager.beep');
    } finally {
      clearChannels();
    }
  });

  it('lets a plugin that declared vision register a describer, in its own namespace, with the language, the signal and a host bound to who asked', async () => {
    clearVisionDescribers();
    try {
      const registry = new ToolRegistry();
      let handed: { opts: unknown; plugin: string } | undefined;
      let engine = 'TestVLM';
      registry.register(plugin('vlm', {
        uses: ['vision'],
        register(host) {
          const caption = async () => ({ text: 'x' });
          expect(() => host.vision!.registerDescriber({ kind: 'other.describe', engine: 'E', revision: '1', caption, ask: caption })).toThrow(/own namespace/);
          expect(() => host.vision!.registerDescriber({ kind: 'vlm.describe', engine: 'E', revision: '', caption, ask: caption })).toThrow(/engine and a revision/);
          host.vision!.registerDescriber({
            kind: 'vlm.describe', get engine() { return engine; }, revision: 'rev-1',
            async caption(_image, opts, buddi) {
              handed = { opts, plugin: (buddi as unknown as { plugin: string }).plugin };
              return opts.language === 'French' ? { text: 'Un reçu.' } : { pending: 'Asked the owner.' };
            },
            async ask(_image, opts) {
              return { text: `${opts.question}|${opts.ocrText}|${opts.prompt}` };
            },
          });
        },
      }));
      const describer = activeVisionDescriber()!;
      expect(describer).toMatchObject({ kind: 'vlm.describe', plugin: 'vlm', engine: 'TestVLM', revision: 'rev-1' });
      configurePluginHost({ db: pool });
      const bytes = new Uint8Array([1, 2, 3]);
      const signal = new AbortController().signal;
      expect(await describer.caption({ bytes, mime: 'image/png' }, { agentId: 'finance', language: 'French', signal })).toEqual({ text: 'Un reçu.' });
      expect(handed).toEqual({ opts: { language: 'French', signal }, plugin: 'vlm' });
      expect(await describer.caption({ bytes, mime: 'image/png' }, { language: 'English' })).toEqual({ pending: 'Asked the owner.' });
      expect(await describer.ask({ bytes, mime: 'image/png' }, { question: 'Q', ocrText: 'T', prompt: 'P' }, { language: 'English' })).toEqual({ text: 'Q|T|P' });
      engine = 'OtherVLM';
      expect(describer.engine).toBe('OtherVLM');
      registry.unregister('vlm');
      expect(activeVisionDescriber()).toBeUndefined();
    } finally {
      clearVisionDescribers();
    }
  });

  it('lets a plugin that declared vision register a reader, in its own namespace, called with a host bound to who asked', async () => {
    clearVisionReaders();
    try {
      const registry = new ToolRegistry();
      let handed: { image: unknown; conversationId?: string; agentId?: string; plugin: string } | undefined;
      let engine = 'TestOCR';
      registry.register(plugin('ocr', {
        uses: ['vision'],
        register(host) {
          expect(() => host.vision!.register({ kind: 'other.read', engine: 'E', revision: '1', read: async () => ({ text: '' }) })).toThrow(/own namespace/);
          expect(() => host.vision!.register({ kind: 'ocr.read', engine: '', revision: '1', read: async () => ({ text: '' }) })).toThrow(/engine and a revision/);
          host.vision!.register({
            kind: 'ocr.read', get engine() { return engine; }, revision: 'rev-1',
            async read(image, buddi) {
              const facts = buddi as unknown as { plugin: string };
              handed = { image, plugin: facts.plugin };
              return image.mime === 'image/heic' ? { text: '# Other', engine: 'Fallback' } : { text: '# Receipt' };
            },
          });
        },
      }));
      const reader = activeVisionReader()!;
      expect(reader).toMatchObject({ kind: 'ocr.read', plugin: 'ocr', engine: 'TestOCR', revision: 'rev-1' });
      configurePluginHost({ db: pool });
      const bytes = new Uint8Array([1, 2, 3]);
      expect(await reader.read({ bytes, mime: 'image/png', filename: 'r.png' }, { conversationId: undefined, agentId: 'finance' })).toEqual({ text: '# Receipt' });
      expect(handed).toEqual({ image: { bytes, mime: 'image/png', filename: 'r.png' }, plugin: 'ocr' });
      // The engine is read each time, and a read may say another engine did it.
      engine = 'OtherOCR';
      expect(reader.engine).toBe('OtherOCR');
      expect(await reader.read({ bytes, mime: 'image/heic' }, { agentId: 'finance' })).toEqual({ text: '# Other', engine: 'Fallback' });
      // Undeclared: no area.
      let undeclared: RegisterHost | undefined;
      registry.register(plugin('blind', { register(host) { undeclared = host; } }));
      expect(undeclared?.vision).toBeUndefined();
      // Disabled while buddi runs: its reader goes with it.
      registry.unregister('ocr');
      expect(activeVisionReader()).toBeUndefined();
    } finally {
      clearVisionReaders();
    }
  });

  it('lets a plugin that declared owner:notify tell the owner, as itself and never as core', async () => {
    const registry = new ToolRegistry();
    registry.register(plugin('weather', { uses: ['owner:notify'] }));
    const host = await hostOf(registry, 'weather.host');
    const { id } = await host.owner.notify!({
      urgency: 'digest',
      title: 'Rain tomorrow',
      dedupeKey: 'rain',
      ...({ kind: 'approval', offers: [{ id: 'x' }], actionId: '00000000-0000-4000-8000-000000000000' } as object),
    });
    const { rows } = await pool.query(
      'select kind, urgency, plugin_id, dedupe_key, action_id, offers from core.owner_notifications where id = $1',
      [id],
    );
    expect(rows[0]).toEqual({
      kind: 'plugin',
      urgency: 'digest',
      plugin_id: 'weather',
      dedupe_key: 'plugin:weather:rain',
      action_id: null,
      offers: [],
    });
  });

  it("lets a plugin's message carry an action, which then needs the owner (host API 1.24)", async () => {
    const registry = new ToolRegistry();
    registry.register(plugin('weather', { uses: ['owner:notify'] }));
    const host = await hostOf(registry, 'weather.host');
    const before = await countOpenAsks(pool);
    const asked = await host.owner.notify!({ urgency: 'today', title: 'Frost tonight', action: '  Bring the plants in?  ' });
    const plain = await host.owner.notify!({ urgency: 'today', title: 'Sunny all week', action: '   ' });
    const { rows } = await pool.query(
      'select id, kind, plugin_id, action from core.owner_notifications where id = any($1::uuid[]) order by title',
      [[asked.id, plain.id]],
    );
    expect(rows).toEqual([
      { id: asked.id, kind: 'plugin', plugin_id: 'weather', action: 'Bring the plants in?' },
      { id: plain.id, kind: 'plugin', plugin_id: 'weather', action: null },
    ]);
    // The one rule (core needsOwner): the ask counts in Needs you, the news does not.
    expect(await countOpenAsks(pool)).toBe(before + 1);
    await expect(host.owner.notify!({ urgency: 'now', title: 'Too long', action: 'y'.repeat(81) })).rejects.toThrow(/at most 80/);
  });

  it('builds each plugin its own host from one shared context', async () => {
    const registry = new ToolRegistry();
    registry.register(plugin('weather'));
    registry.register(plugin('garden', { uses: ['files', 'http'] }));
    const shared = ctx();
    const a = await registry.invoke('weather.host', {}, shared);
    const b = await registry.invoke('garden.host', {}, shared);
    if (!a.ok || !b.ok) throw new Error('invoke failed');
    expect((a.output as BuddiHost).plugin).toBe('weather');
    expect((b.output as BuddiHost).plugin).toBe('garden');
    expect((b.output as BuddiHost).files).toBeDefined();
    expect((b.output as BuddiHost).http).toBeDefined();
    // The caller's context is not written to.
    expect(shared.buddi).toBeUndefined();
  });

  it('refuses at register() an area this build does not have', () => {
    const registry = new ToolRegistry();
    expect(() => registry.register(plugin('weather', { uses: ['telepathy' as never] }))).toThrow(
      /plugin weather's manifest uses names "telepathy"/,
    );
    expect(registry.manifests()).toEqual([]);
  });

  it('runs a transaction with the plugin schema first on the search path', async () => {
    const host = createPluginHost(hostBindingOf(plugin('weather')), ctx());
    const count = await host.db.transaction(async (tx) => {
      await tx.query(`insert into readings (at) values ($1)`, ['dawn']);
      return (await tx.query<{ n: number }>('select count(*)::int as n from readings')).rows[0]?.n;
    });
    expect(count).toBe(1);
    await expect(
      host.db.transaction(async (tx) => {
        await tx.query(`insert into readings (at) values ('dusk')`);
        throw new Error('changed my mind');
      }),
    ).rejects.toThrow('changed my mind');
    expect((await host.db.query('select at from weather.readings')).rows).toEqual([{ at: 'dawn' }]);
  });

  it('says how many rows a statement touched, outside a transaction and in one', async () => {
    const host = createPluginHost(hostBindingOf(plugin('weather')), ctx());
    await host.db.query(`insert into weather.readings (at) values ('first'), ('second')`);
    const inside = await host.db.transaction((tx) => tx.query(`update readings set at = at || '!' where at in ('first', 'second')`));
    expect(inside.rowCount).toBe(2);
    expect((await host.db.query(`delete from weather.readings where at = 'dusk'`)).rowCount).toBe(0);
  });

  it('keeps a directory of the plugin its own', () => {
    configurePluginHost({ env: { BUDDI_DATA_DIR: dataDir } });
    const host = createPluginHost(hostBindingOf(plugin('weather')), ctx());
    expect(host.dir.path).toBe(path.join(dataDir, 'plugins-data', 'weather'));
  });

  it('scopes files to what the plugin saved and what its conversation was handed', async () => {
    configurePluginHost({ env: { BUDDI_DATA_DIR: dataDir } });
    const { rows } = await pool.query(`insert into core.conversations (agent_id) values ('assistant') returning id`);
    const conversationId = rows[0].id as string;
    const garden = createPluginHost(hostBindingOf(plugin('garden', { uses: ['files'] })), ctx());
    const saved = await garden.files!.save({ bytes: Buffer.from('seeds'), mime: 'text/plain', filename: 'seeds.txt' });
    expect(saved).not.toHaveProperty('storagePath');
    expect((await garden.files!.read(saved.id)).toString()).toBe('seeds');

    const other = createPluginHost(hostBindingOf(plugin('other', { uses: ['files'] })), ctx());
    expect(await other.files!.get(saved.id)).toBeNull();
    await expect(other.files!.read(saved.id)).rejects.toThrow(/no file/);

    // Handed into the conversation the other plugin's tool is running in.
    await pool.query(
      `insert into core.artifact_uses (artifact_id, conversation_id, kind) values ($1, $2, 'uploaded')`,
      [saved.id, conversationId],
    );
    const inConversation = createPluginHost(
      hostBindingOf(plugin('other', { uses: ['files'] })),
      ctx({ conversationId }),
    );
    expect((await inConversation.files!.get(saved.id))?.filename).toBe('seeds.txt');

    const library = createPluginHost(hostBindingOf(plugin('finance', { uses: ['files:library'] })), ctx());
    expect((await library.files!.list()).map((f) => f.id)).toContain(saved.id);
    expect((await other.files!.list()).map((f) => f.id)).not.toContain(saved.id);
  });

  it('keeps a caption, and names the conversation only when it exists', async () => {
    configurePluginHost({ env: { BUDDI_DATA_DIR: dataDir } });
    const { rows } = await pool.query(`insert into core.conversations (agent_id) values ('assistant') returning id::text as id`);
    const conversationId = rows[0].id as string;
    const inIt = createPluginHost(hostBindingOf(plugin('garden', { uses: ['files'] })), ctx({ conversationId }));
    const kept = await inIt.files!.save({ bytes: Buffer.from('bulbs'), mime: 'text/plain', caption: 'spring bulbs' });
    expect(kept).toMatchObject({ caption: 'spring bulbs', conversationId });
    expect((await inIt.files!.get(kept.id))?.conversationId).toBe(conversationId);
    const nowhere = createPluginHost(
      hostBindingOf(plugin('garden', { uses: ['files'] })),
      ctx({ conversationId: '00000000-0000-4000-8000-00000000abcd' }),
    );
    const loose = await nowhere.files!.save({ bytes: Buffer.from('loose'), mime: 'text/plain' });
    expect(loose.conversationId).toBeNull();
  });

  it('finds a file by its bytes and the surface that handed it in', async () => {
    configurePluginHost({ env: { BUDDI_DATA_DIR: dataDir } });
    const host = createPluginHost(hostBindingOf(plugin('mail', { uses: ['files:library'] })), ctx());
    const bytes = Buffer.from('an invoice');
    const kept = await host.files!.save({ bytes, mime: 'text/plain', source: { surface: 'email' } });
    const digest = kept.sha256;
    expect((await host.files!.list({ sha256: digest, surface: 'email' })).map((f) => f.id)).toEqual([kept.id]);
    expect(await host.files!.list({ sha256: digest, surface: 'telegram' })).toEqual([]);
  });

  it('resolves only an account the owner bound, and only the owner binds', async () => {
    await pool.query(
      `insert into core.provider_accounts (id, label, kind, auth, base_url, default_model)
       values ('work', 'Work', 'openai', 'api-key', 'https://api.openai.com/v1', 'gpt-image-1')`,
    );
    const resolved: string[] = [];
    const providerAccounts: ProviderAccountsAccess = {
      list: () => [{ id: 'work', label: 'Work', kind: 'openai', enabled: true, configured: true, defaultModel: 'x' }],
      resolve: async (id, model) => {
        resolved.push(id);
        return { kind: 'openai', baseUrl: 'https://api.openai.com/v1', credentialKind: 'api-key', secret: 'k', model };
      },
      withCodexProfile: async () => {
        throw new Error('not here');
      },
      generateCodexImage: async (id) => {
        resolved.push(`image:${id}`);
        return { bytes: Buffer.from('png'), mime: 'image/png' };
      },
    };
    const binding = hostBindingOf(plugin('image', { uses: ['accounts'] }));
    const asAgent = createPluginHost(binding, ctx({ providerAccounts }));
    await expect(asAgent.accounts!.resolve('work', 'gpt-image-1')).rejects.toThrow(/has not given image/);
    await expect(asAgent.accounts!.generateCodexImage('work', { prompt: 'a fox', references: [] })).rejects.toThrow(/has not given image/);
    await expect(asAgent.accounts!.bind('work')).rejects.toThrow(/Only the owner/);

    const asOwner = createPluginHost(binding, ctx({ providerAccounts, agentId: 'owner' }));
    await expect(asOwner.accounts!.bind('nope')).rejects.toThrow(/no model account/);
    await asOwner.accounts!.bind('work');
    await asAgent.accounts!.resolve('work', 'gpt-image-1');
    expect((await asAgent.accounts!.generateCodexImage('work', { prompt: 'a fox', references: [] })).mime).toBe('image/png');
    expect(resolved).toEqual(['work', 'image:work']);
    expect(asAgent.accounts!.list()[0]).not.toHaveProperty('secret');
  });

  it('logs a request to an undeclared host once, and sends it on the shared transport', async () => {
    const lines: string[] = [];
    const sent: string[] = [];
    configurePluginHost({
      log: (line) => lines.push(line),
      httpTransport: () => async (url) => {
        sent.push(url);
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: { get: () => null },
          text: async () => '',
          json: async () => ({}),
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      },
    });
    const binding = hostBindingOf(
      plugin('weather', { uses: ['http'], network: [{ host: '*.open-meteo.com', why: 'forecasts' }] }),
    );
    const host = createPluginHost(binding, ctx());
    await host.http!.request({ url: 'https://api.open-meteo.com/v1/forecast' });
    await host.http!.request({ url: 'https://example.com/a' });
    await host.http!.request({ url: 'https://example.com/b' });
    expect(sent).toHaveLength(3);
    expect(lines).toEqual(['[weather] a request to example.com, which its manifest does not declare under network']);
  });

  it('refuses a URL the address rules refuse, before anything is sent, and resolves through the guard', async () => {
    const lookups: unknown[] = [];
    configurePluginHost({
      httpTransport: ({ lookup }) => {
        lookups.push(lookup);
        return async () => {
          throw new Error('nothing should be sent');
        };
      },
    });
    const host = createPluginHost(hostBindingOf(plugin('weather', { uses: ['http'] })), ctx());
    await expect(host.http!.request({ url: 'http://127.0.0.1:4317/api/session' })).rejects.toBeInstanceOf(BlockedError);
    await expect(host.http!.request({ url: 'http://169.254.169.254/latest/meta-data' })).rejects.toBeInstanceOf(BlockedError);
    expect(lookups).toEqual([]);
    await expect(host.http!.request({ url: 'https://example.com/' })).rejects.toThrow('nothing should be sent');
    expect(lookups).toHaveLength(1);
    expect(typeof lookups[0]).toBe('function');
  });

  it('answers approvals for its own tools only', async () => {
    const host = createPluginHost(hostBindingOf(plugin('weather')), ctx({ conversationId: undefined }));
    await expect(host.approvals.standing('email.send')).rejects.toThrow(/not one of its own tools/);
    expect(await host.approvals.standing('weather.host')).toBeNull();
    await expect(host.approvals.approvedInConversation('email.send', '00000000-0000-0000-0000-000000000000')).rejects.toThrow(
      /not one of its own tools/,
    );
  });

  it('lists its own cards in a conversation, with the state and what the owner picked', async () => {
    const { rows } = await pool.query(`insert into core.conversations (agent_id) values ('assistant') returning id::text as id`);
    const conversationId = rows[0].id as string;
    const host = createPluginHost(hostBindingOf(plugin('weather')), ctx({ conversationId }));
    expect(await host.approvals.decisionsInConversation('weather.host', conversationId)).toEqual([]);
    const yes = await createAction(pool, { tool: 'weather.host', toolVersion: '1.0.0', agentId: 'assistant', conversationId, canonicalArgs: { a: 1 },
      envelope: { app: 'one' }, preview: 'one', choices: [{ key: 'remember', label: 'Allow', options: ['Once', 'Always'], default: 'Once' }], tier: 'gated', now });
    await createAction(pool, { tool: 'weather.host', toolVersion: '1.0.0', agentId: 'assistant', conversationId, canonicalArgs: { a: 2 },
      envelope: { app: 'two' }, preview: 'two', tier: 'gated', now: new Date(now.getTime() + 1000) });
    await pool.query(`update core.approvals set state = 'approved', owner_choices = '{"remember":"Always"}' where action_id = $1`, [yes.id]);
    expect(await host.approvals.decisionsInConversation('weather.host', conversationId)).toEqual([
      { envelope: { app: 'one' }, state: 'approved', choices: { remember: 'Always' } },
      { envelope: { app: 'two' }, state: 'pending' },
    ]);
    await expect(host.approvals.decisionsInConversation('email.send', conversationId)).rejects.toThrow(/not one of its own tools/);
  });

  it('counts only its own open proposals, and reads reminders by one context key', async () => {
    const host = createPluginHost(hostBindingOf(plugin('email', { uses: ['proposals', 'schedule'] })), ctx());
    expect(await host.proposals!.countOpen()).toBe(0);
    await pool.query(
      `insert into core.reminders (agent_id, due_at, text, context)
       values ('assistant', '2026-09-25T14:00:00Z', 'the dentist', '{"threadId":"t1"}')`,
    );
    expect(
      await host.schedule!.remindersFor({ contextKey: 'threadId', values: ['t1', 't2'] }, ['2026-09-25', '2026-09-26']),
    ).toEqual([{ value: 't1', day: '2026-09-25' }]);
  });

  it('keeps only its own open policy cards itself, and takes back only its own kept ones', async () => {
    await pool.query('truncate core.proposals');
    const mine = createPluginHost(hostBindingOf(plugin('email', { uses: ['proposals'] })), ctx());
    const theirs = createPluginHost(hostBindingOf(plugin('finance', { uses: ['proposals'] })), ctx());
    const input = { matcher: { sender: 'a@x.test' }, action: 'ignore', verdicts: [], why: 'w', sources: [], kind: 'quiet' };
    const created = await mine.proposals!.proposePolicy(null, input, undefined, { announce: false });
    if (!created.ok) throw new Error('not created');
    expect((await mine.proposals!.listOpen()).map((p) => p.id)).toEqual([created.proposal.id]);
    expect(await theirs.proposals!.listOpen()).toEqual([]);
    expect(await theirs.proposals!.keepItself(created.proposal.id)).toBeNull();
    const kept = await mine.proposals!.keepItself(created.proposal.id);
    expect(kept).toMatchObject({ state: 'kept', decidedBy: 'auto' });
    expect(await mine.proposals!.keepItself(created.proposal.id)).toBeNull();
    expect(await mine.proposals!.trackRecord('quiet')).toEqual({ kept: 0, discarded: 0, trusted: false });
    expect(await theirs.proposals!.takeBack(created.proposal.id)).toBeNull();
    expect(await mine.proposals!.takeBack(created.proposal.id, { reason: 'undone' })).toMatchObject({ state: 'discarded', decidedBy: 'owner', reason: 'undone' });
    expect(await mine.proposals!.trackRecord('quiet')).toMatchObject({ discarded: 1 });
  });

  it('lets a source, a watcher and a sentinel call an export they require, under the same rules', async () => {
    const answers: Record<string, unknown> = {};
    const call = async (where: string, buddi: BuddiHost | undefined): Promise<void> => {
      try {
        answers[where] = await buddi!.plugins!.call('weather', 'forecast', { place: where });
      } catch (err) {
        answers[where] = err instanceof Error ? err.message : String(err);
      }
    };
    const registry = new ToolRegistry();
    registry.register(plugin('weather', {
      version: '0.2.1',
      exports: { forecast: { params: z.object({ place: z.string() }), produce: async (p: { place: string }) => `sunny at ${p.place}` } },
    }));
    registry.register(plugin('commute', {
      requires: { weather: '^0.2.0' },
      sources: [{
        id: 'commute.poll', description: 'poll', every: 60,
        poll: async (c) => call('poll', c.buddi),
        watch: (c) => { void call('watch', c.buddi); return { stop: async () => {} }; },
      }],
      sentinels: [{ id: 'commute.rain', description: 'rain', every: 60, run: async (c) => { await call('sentinel', c.buddi); return []; } }],
    }));
    const bindingOf = (m: PluginManifest) => registry.hostBinding(m.name);
    const manifests = registry.manifests();
    await runSources(pool, manifests, { now, timezone: 'UTC', enqueueRun: async () => {}, bindingOf });
    const watches = createSourceWatches(pool);
    await watches.reconcile(manifests, { now: () => now, timezone: 'UTC', enqueueRun: async () => {}, bindingOf });
    await runSentinels(pool, manifests, now, 'UTC', undefined, undefined, bindingOf);
    await watches.stopAll();
    await new Promise((r) => setTimeout(r, 20));
    expect(answers).toEqual({ poll: 'sunny at poll', watch: 'sunny at watch', sentinel: 'sunny at sentinel' });
    await pool.query("delete from core.source_runs where source_id = 'commute.poll'");
    await pool.query("delete from core.sentinel_runs where sentinel_id = 'commute.rain'");
  });

  it('hands a source the host of the plugin that ships it', async () => {
    let seen: BuddiHost | undefined;
    const manifest = plugin('email', {
      uses: ['schedule'],
      sources: [{ id: 'email.poll', description: 'poll', every: 60, poll: async (c) => void (seen = c.buddi) }],
    });
    await runSources(pool, [manifest], { now, timezone: 'UTC', enqueueRun: async () => {} });
    expect(seen?.plugin).toBe('email');
    expect(seen?.schedule).toBeDefined();
  });
});
