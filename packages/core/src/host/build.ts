/**
 * Building `ctx.buddi` for one plugin (docs/plugin-host-api.md §3, §4).
 *
 * `register()` binds a plugin — its name, version, schema, tools, declared
 * hosts and declared areas — once (`hostBindingOf`). Every time core hands
 * that plugin a context (a tool call, a page query, a metric, a source's poll,
 * a sentinel's run) the context gets a `buddi` built from that binding and
 * from the fields the context already carries today: the pool, the clock, the
 * owner, the accounts. Nothing new is wired into the calls; the host is a view
 * over them, and the old fields stay beside it until every plugin has moved.
 *
 * The few things no context carries — how the HTTP transport is made, which
 * lives in `@buddi/runtime` and which core may not import, and the roster and queue a
 * tool never sees — are handed in once per process by the composition root
 * through `configurePluginHost`. A process that never does (a unit test) gets
 * areas that say so when called, not areas that are missing.
 */
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { assertApprovedEffect } from '../actions/effect.js';
import { findToolPermission } from '../actions/permissions.js';
import {
  readArtifactBytes,
  resolveDataDir,
  saveArtifactReporting,
  saveDocument,
  saveVersion,
  resolveFileId,
  recordFileRead,
  getFile,
  currentVersion,
  composeSourceOf,
  type ComposeSource,
  type ArtifactKind,
  type ArtifactRow,
  type EnvLike,
} from '../artifacts/store.js';
import { proposePolicy } from '../learning/policies.js';
import { getProposal, keepProposal, policyTrackRecord, revokeKeptProposal, toProposal } from '../learning/store.js';
import type { Proposal } from '../learning/types.js';
import { registerChannel } from '../notifications/channels.js';
import { registerVisionDescriber, registerVisionReader, type VisionDescription } from '../vision/readers.js';
import { notifyOwner } from '../notifications/notify.js';
import { AGENT_ACTION_MAX } from '../notifications/agent.js';
import type { DeliverableMessage } from '../notifications/types.js';
import { OWNER_ID } from '../owner.js';
import { officePackageProblem } from '../office-zip.js';
import { MADE_FROM, OFFICE_MIME, madeDocumentOf, officeKindOf, officeRebuildRefusal, rebuildNeed, type MadeDocument, type NewestVersionFacts, type OfficeKind } from '../office-files.js';
import { getOwnerProfile } from '../onboarding/store.js';
import { languageTag } from '../onboarding/language-tag.js';
import { OWNER_AGENT_ID } from '../pages.js';
import { HOST_API_VERSION } from '../plugin/version.js';
import { parsePluginUses, type PluginUse } from '../plugin/uses.js';
import { PluginCallRefusal, parsePluginRequires } from '../plugin/requires.js';
import { listOwnerPlaces } from '../places.js';
import { deletePluginAsset, listPluginAssets, putPluginAsset, type AssetImageCodec } from '../plugin-assets.js';
import { localDateString, ownerTimezone } from '../time.js';
import { modelsAreaOf, onnxAreaOf, sweepRuntimesOnce } from '../runtimes/area.js';
import type { ActionRecord } from '../actions/types.js';
import { configureRuntimes } from '../runtimes/config.js';
import {
  createHttpArea,
  isOwnBasicBinding,
  isOwnBearerBinding,
  isOwnUrlBinding,
  registerHttpBasicDestination,
  registerHttpBearerDestination,
  registerHttpHeaderDestination,
  registerHttpUrlDestination,
  type HttpTransportFactory,
} from './http.js';
import { registerSecretDestination } from '../secrets/destinations.js';
import { invalidateSecretScrubber, primeSecretScrubber, scrubText, setSecretScrubSource, loadScrubEntries } from '../secrets/scrub.js';
import { OAUTH_PROVIDERS, oauthHostCovered, type OAuthProvider, type OAuthSignInStatus } from '../plugin/sign-in.js';
import { ownerSecretVaultName, type Vault } from '../vault/types.js';
import {
  assertBindings,
  deleteOwnerSecret,
  assertOwnerSecretName,
  findSecret,
  listOwnerSecrets,
  putOwnerSecret,
  rebindOwnerSecret,
  renameOwnerSecret,
  secretBindings,
} from '../secrets/store.js';
import { useOwnerSecret } from '../secrets/use.js';
import type { CoreSourceContext, CoreToolContext, PluginManifest, ToolContext } from '../tools.js';
import type {
  AccountsArea,
  BuddiHost,
  ChannelsArea,
  PluginChannelMessage,
  VisionArea,
  RegisterHost,
  DbArea,
  DirArea,
  EnqueueRunInput,
  FileRow,
  FilesArea,
  ConfinementArea,
  NetworkArea,
  ProposalsArea,
  ScheduleArea,
  SecretsArea,
  PluginSignInService,
  ToolsArea,
} from './types.js';

/** What `register()` fixes about a plugin, once. */
export interface HostBinding {
  plugin: string;
  version: string;
  schema: string;
  uses: readonly PluginUse[];
  /**
   * This plugin's tool names: `approvals` answers for these and no others.
   * The registry adds and removes the ones `ctx.buddi.tools` registers.
   */
  tools: Set<string>;
  /** `ctx.buddi.tools`, wired by the registry that bound this plugin. */
  toolsArea?: ToolsArea;
  /**
   * Every host it declared: its manifest's `network`, then what
   * `ctx.buddi.network` added while buddi runs. One array, changed in place,
   * so the `http` area built over it sees a host the moment it is declared.
   */
  network: string[];
  /** The manifest's hosts, with their reasons. Fixed at register. */
  manifestNetwork: ReadonlyArray<{ host: string; why: string }>;
  /** The hosts `ctx.buddi.network.declare` added, and why. */
  runtimeNetwork: Map<string, string>;
  /** The plugins it requires, by name, with their ranges (1.18). */
  requires: Readonly<Record<string, string>>;
  /** The plugins it can use when they are there, by name, with their ranges (1.27). */
  optional: Readonly<Record<string, string>>;
  /**
   * Whether a plugin it names in `requires` or `optional` is loaded now, in
   * range: wired by the registry that bound this plugin (1.27).
   */
  hasPlugin?: (target: string) => boolean;
  /**
   * `ctx.buddi.plugins.call`, wired by the registry that bound this plugin:
   * it alone knows the other plugins and their exports.
   */
  callExport?: (target: string, name: string, args: unknown, facts: HostFacts) => Promise<unknown>;
  /**
   * What undoes this binding's registrations outside the registry (a channel
   * it registered), run when the plugin is unregistered while buddi runs.
   */
  release?: Array<() => void>;
}

/** Undo what a binding registered outside the registry: its channels. Never throws. */
export function releaseHostBinding(binding: HostBinding): void {
  for (const undo of binding.release?.splice(0) ?? []) {
    try {
      undo();
    } catch {
      // Removing a registration is best effort; the plugin is going either way.
    }
  }
}

/**
 * Bind a manifest. Throws, naming the plugin, when `uses` names an area this
 * build does not have — at `register()`, where a startup error can still say
 * which plugin it was.
 */
export function hostBindingOf(manifest: PluginManifest): HostBinding {
  const parsed = parsePluginUses(manifest.uses, `plugin ${manifest.name}'s manifest uses`);
  if (!parsed.ok) throw new Error(parsed.message);
  const requires = parsePluginRequires(manifest.requires, `plugin ${manifest.name}'s manifest requires`, manifest.name);
  if (!requires.ok) throw new Error(requires.message);
  const optional = parsePluginRequires(manifest.optional, `plugin ${manifest.name}'s manifest optional`, manifest.name);
  if (!optional.ok) throw new Error(optional.message);
  const both = Object.keys(optional.requires).find((name) => name in requires.requires);
  if (both !== undefined) throw new Error(`plugin ${manifest.name} names ${both} in both requires and optional`);
  return {
    requires: requires.requires,
    optional: optional.requires,
    plugin: manifest.name,
    version: manifest.version,
    schema: manifest.schema,
    uses: parsed.uses,
    tools: new Set(manifest.tools.map((tool) => tool.name)),
    network: (manifest.network ?? []).map((use) => use.host),
    manifestNetwork: (manifest.network ?? []).map((use) => ({ host: use.host, why: use.why })),
    runtimeNetwork: new Map(),
  };
}

/** What the composition root hands the host once per process. */
export interface PluginHostServices {
  /**
   * How the shared transport is made (`createHttpTransport`): the `http` area
   * makes one with the address guard as its resolver (`host/http.ts`).
   */
  httpTransport?: HttpTransportFactory;
  /** The live roster's answer for a role, for contexts that carry none. */
  agentForRole?: (role: string) => string | undefined;
  /** Whether the live roster holds an agent with this id. */
  hasAgent?: (id: string) => boolean;
  /** How a run is started, for contexts that carry none (a tool's). */
  enqueueRun?: (input: EnqueueRunInput) => Promise<void>;
  /** Where operational lines go when the context has no `log`. */
  log?: (line: string) => void;
  /** The environment the data directory is read from. `process.env` when absent. */
  env?: EnvLike;
  /**
   * The vault owner secrets are kept in (`owner-secret:<id>`), opened once by
   * the composition root. The `secrets` area reads it; no plugin is handed it.
   */
  vault?: Vault;
  /**
   * The pool a plugin's channel is handed its host over (`channels`): a
   * channel is called by core's routing, outside any context.
   */
  db?: Pool;
  /** The configured fallback zone for that host; the owner profile's zone wins (`ownerTimezone`). `BUDDI_TZ` when absent. */
  timezone?: string;
  /** The dashboard's public origin, when there is one: a channel's links become URLs on it. */
  publicOrigin?: string;
  /**
   * What decodes an image a plugin keeps as an asset and draws it again as
   * PNG (1.27): the gateway's pure-JavaScript codec. Without it, `assets.put`
   * is refused in a sentence.
   */
  images?: AssetImageCodec;
  /**
   * How a plugin's OAuth sign-in runs and its tokens stay fresh (1.28,
   * `secrets.signIn`, `auth: { as: 'bearer' }`): the gateway's, over the
   * runtime's OAuth pieces. Without it, both are refused in a sentence.
   */
  signIns?: PluginSignInService;
  /** The providers a sign-in may name. `OAUTH_PROVIDERS` unless a test points them at a fixture. */
  oauthProviders?: Readonly<Record<string, OAuthProvider>>;  /**
   * Tells the owner's channels (Telegram, push) that core raised an approval
   * card outside a run — a local-model download (`runtimes.download`) or an
   * owner secret's use (`secrets.use`) — once the action is written. Without
   * it the card shows only on the dashboard.
   */
  askApproval?: (action: ActionRecord) => Promise<void>;
}

let services: PluginHostServices = {};

/** Hand the host its process-wide services. Merges: each caller sets what it owns. */
export function configurePluginHost(more: PluginHostServices): void {
  services = { ...services, ...more };
  // The engine and the shared models live in the same data directory (1.32).
  if (more.env !== undefined) {
    configureRuntimes({ env: more.env });
    // What a download cut short by a restart left on disk, swept once at boot.
    void sweepRuntimesOnce();
  }
  // Core's own destination (owner-secrets §3): `http.header`, under core's
  // `http` area. Re-registering from the same name replaces, so every process
  // that configures the host carries it; a plugin cannot name it — `use`
  // refuses another plugin's kind — and the Settings page lists it as one of
  // the kinds a binding may take.
  registerHttpHeaderDestination();
  // And `http.url` (1.9): a secret that is a whole address, fetched only by
  // the plugin its binding names.
  registerHttpUrlDestination();
  // And `http.basic` (1.26): a sign-in's password, sent only by the plugin
  // its binding names, to the hosts it names.
  registerHttpBasicDestination();
  // And `http.bearer` (1.28): an OAuth sign-in core made for a plugin.
  registerHttpBearerDestination();
}

/** Forget them. Tests only. */
export function resetPluginHost(): void {
  services = {};
}

/**
 * The vault owner secrets are kept in, for core's own settings tools (the Keys
 * and secrets page, owner-secrets §6). `undefined` in a process that was never
 * given one; never handed to a plugin.
 */
export function pluginHostVault(): Vault | undefined {
  return services.vault;
}

/**
 * Hand the output scrubber (owner-secrets §5) its source — every owner secret
 * by name, buddi's own keys under theirs — and build the first automaton. The
 * composition root calls this once per process, at boot, before the first tool
 * result, event or log line goes anywhere. A later save, rename or delete
 * invalidates; the next async choke point rebuilds.
 */
export async function configureSecretScrubbing(
  pool: Pool,
  vault: Vault | undefined,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  setSecretScrubSource(() => loadScrubEntries(pool, vault, env));
  await primeSecretScrubber();
}

/**
 * The fields of whichever context a plugin is being handed: a `ToolContext`,
 * a `SourceContext`, a `SentinelContext`. The host reads what is there.
 */
export type HostFacts = Pick<CoreToolContext, 'db' | 'now' | 'timezone'> &
  Partial<Omit<CoreToolContext, 'db' | 'now' | 'timezone' | 'buddi'>> &
  Partial<Pick<CoreSourceContext, 'log' | 'enqueueRun'>> & {
    agentForRole?: (role: string) => string | undefined;
    hasAgent?: (id: string) => boolean;
  };

/**
 * A conversation and every conversation delegated from it, as `family`.
 *
 * A delegate's run lives in its own conversation, opened from the owner's:
 * the family is the root conversation and every conversation delegated from
 * it. `$1` is the conversation id. Moved from the image plugin.
 */
const CONVERSATION_FAMILY = `with root as (
             select coalesce(
               (select e.conversation_id from core.events e
                 where e.kind = 'delegation.started' and e.payload->>'conversationId' = $1::text
                 order by e.created_at limit 1),
               $1::uuid) as id
           ), family as (
             select id from root
             union
             select (e.payload->>'conversationId')::uuid from core.events e, root
              where e.kind = 'delegation.started' and e.conversation_id = root.id
           )`;

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const FILE_COLUMNS = `a.id, a.kind, a.mime, a.filename, a.size_bytes, a.sha256, a.caption, a.created_at, a.conversation_id, a.file_id, a.version, a.created_by`;

function toFileRow(row: Record<string, any>): FileRow {
  return {
    id: String(row.id),
    kind: row.kind as ArtifactKind,
    mime: row.mime,
    filename: row.filename ?? null,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    caption: row.caption ?? null,
    fileId: String(row.file_id),
    version: Number(row.version),
    createdBy: String(row.created_by),
    conversationId: row.conversation_id === null || row.conversation_id === undefined ? null : String(row.conversation_id),
    createdAt:
      row.created_at === null || row.created_at === undefined
        ? null
        : row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
  };
}

/** Build one plugin's host over one context's facts. */
export function createPluginHost(binding: HostBinding, facts: HostFacts): BuddiHost {
  const { plugin, schema } = binding;
  const declared = new Set<PluginUse>(binding.uses);
  // Read at each call, not once: the context is the caller's, and what it
  // carries when the call is made is what the call runs on.
  const pool = (): Pool => facts.db;
  const env = (): EnvLike => services.env ?? process.env;
  const log = (line: string): void => {
    const sink = facts.log ?? services.log ?? ((text: string) => console.error(text));
    // Choke point 4 of the scrub (owner-secrets §5): a log line is text
    // leaving core. Synchronous by necessity — it uses whatever automaton is
    // loaded, and the composition root primes it at boot.
    sink(`[${plugin}] ${scrubText(line)}`);
  };
  const ownTool = (tool: string): void => {
    if (!binding.tools.has(tool)) {
      throw new Error(`${plugin} asked about ${tool}, which is not one of its own tools`);
    }
  };

  const db: DbArea = {
    async query(sql, params) {
      const result = await pool().query(sql, params as unknown[] | undefined);
      return { rows: result.rows, rowCount: result.rowCount ?? null };
    },
    async transaction(fn) {
      const client: PoolClient = await pool().connect();
      let failure: Error | undefined;
      try {
        await client.query('begin');
        await client.query(`set local search_path to ${quoteIdent(schema)}, public`);
        const result = await fn({
          async query(sql, params) {
            const answer = await client.query(sql, params as unknown[] | undefined);
            return { rows: answer.rows, rowCount: answer.rowCount ?? null };
          },
        });
        await client.query('commit');
        return result;
      } catch (err) {
        try {
          await client.query('rollback');
        } catch (rollback) {
          failure = rollback instanceof Error ? rollback : new Error(String(rollback));
        }
        throw err;
      } finally {
        client.release(failure);
      }
    },
  };

  const host: BuddiHost = {
    version: HOST_API_VERSION,
    plugin,
    log,
    scrub: (text: string): string => scrubText(text),
    confinement: facts.confinement ?? NO_CONFINEMENT,
    owner: {
      id: facts.ownerId ?? OWNER_ID,
      timezone: facts.timezone,
      agentForRole: (role) => (facts.agentForRole ?? services.agentForRole)?.(role),
      hasAgent: (id) => (facts.hasAgent ?? services.hasAgent)?.(id) ?? true,
      protectedPaths: facts.protectedPaths ?? [],
      language: async () => {
        try {
          return languageTag((await getOwnerProfile(facts.db)).language);
        } catch {
          // No owner row (a fresh install, a test database): no answer, not an error.
          return undefined;
        }
      },
      formats: async () => {
        try {
          const profile = await getOwnerProfile(facts.db);
          return { time: profile.timeFormat, date: profile.dateFormat };
        } catch {
          return { time: null, date: null };
        }
      },
    },
    clock: {
      now: () => facts.now(),
      today: () => localDateString(facts.now(), facts.timezone),
    },
    db,
    dir: pluginDir(plugin),
    approvals: {
      async configuredForRun(tool) {
        ownTool(tool);
        const consent = facts.configuredConsent;
        if (!consent || (facts.delegationDepth ?? 0) !== 0 || facts.agentId !== consent.agentId || facts.conversationId !== consent.conversationId) return false;
        try { return await consent.allows(tool); } catch { return false; }
      },
      assert: (ctx, envelope) => assertApprovedEffect(ctx, envelope),
      async standing(tool) {
        ownTool(tool);
        const ctx = { ...facts, ownerId: facts.ownerId ?? OWNER_ID } as CoreToolContext;
        return (await findToolPermission(pool(), ctx, tool, binding.version)) ?? null;
      },
      async approvedInConversation(tool, conversationId) {
        ownTool(tool);
        const { rows } = await pool().query(
          `${CONVERSATION_FAMILY}
           select exists (
             select 1 from core.actions a join core.approvals p on p.action_id = a.id
              where a.tool = $2 and a.conversation_id in (select id from family)
                and p.state in ('approved', 'executing', 'succeeded', 'failed', 'unknown')
           ) as approved`,
          [conversationId, tool],
        );
        return (rows[0] as { approved?: boolean } | undefined)?.approved === true;
      },
      async decisionsInConversation(tool, conversationId) {
        ownTool(tool);
        const { rows } = await pool().query(
          `${CONVERSATION_FAMILY}
           select a.envelope, p.state, p.owner_choices
             from core.actions a join core.approvals p on p.action_id = a.id
            where a.tool = $2 and a.conversation_id in (select id from family)
            order by a.created_at`,
          [conversationId, tool],
        );
        return (rows as Array<{ envelope: unknown; state: string; owner_choices: Record<string, string> | null }>).map((row) => ({
          envelope: row.envelope,
          state: row.state,
          ...(row.owner_choices ? { choices: row.owner_choices } : {}),
        }));
      },
    },
    pages: {
      previewPort: () => facts.previewPort,
      previewUrl: (name) =>
        facts.previewPort === undefined
          ? undefined
          : `http://127.0.0.1:${facts.previewPort}/preview/${encodeURIComponent(plugin)}/${encodeURIComponent(name)}/`,
    },
    tools: toolsAreaOf(binding),
    network: networkAreaOf(binding),
  };

  if (declared.has('http')) {
    host.http = createHttpArea({
      plugin,
      network: binding.network,
      log,
      transport: services.httpTransport,
      // A secret reaches one header of one request (owner-secrets §3,
      // `http.header`): the area asks for the value itself, through
      // `useOwnerSecret`'s core-internal delivery, and inserts the header
      // after the address checks. Recorded as an ordinary use; the value
      // crosses only this boundary, in this closure, and is gone with the
      // request.
      secrets:
        services.vault === undefined
          ? undefined
          : {
              async deliverFor(name, requestHost, header) {
                let value: string | undefined;
                const result = await useOwnerSecret(
                  {
                    pool: facts.db,
                    vault: services.vault,
                    plugin: 'http',
                    buddi: host,
                    askApproval: services.askApproval,
                    agentId: facts.agentId,
                    conversationId: facts.conversationId,
                    now: () => facts.now(),
                    deliverInto: (delivered) => {
                      value = delivered;
                    },
                  },
                  { name, kind: 'http.header', target: { host: requestHost, header } },
                );
                if ('done' in result) {
                  if (value === undefined) {
                    return { refused: `The destination did not take "${name}".` };
                  }
                  return { ok: true, value };
                }
                if ('pending' in result) return { pending: result.pending };
                return { refused: result.refused };
              },
              // A whole address (`http.url`, 1.9). The plugin in the target
              // is this host's own, never the caller's claim.
              async deliverUrlFor(name, requestHost) {
                let value: string | undefined;
                const result = await useOwnerSecret(
                  {
                    pool: facts.db,
                    vault: services.vault,
                    plugin: 'http',
                    buddi: host,
                    askApproval: services.askApproval,
                    agentId: facts.agentId,
                    conversationId: facts.conversationId,
                    now: () => facts.now(),
                    deliverInto: (delivered) => {
                      value = delivered;
                    },
                  },
                  { name, kind: 'http.url', target: { plugin, host: requestHost } },
                );
                if ('done' in result) {
                  if (value === undefined) return { refused: `The destination did not take "${name}".` };
                  return { ok: true, value };
                }
                if ('pending' in result) return { pending: result.pending };
                return { refused: result.refused };
              },
              // A sign-in's password (`http.basic`, 1.26), likewise this host's plugin.
              async deliverBasicFor(name, requestHost) {
                let value: string | undefined;
                const result = await useOwnerSecret(
                  {
                    pool: facts.db,
                    vault: services.vault,
                    plugin: 'http',
                    buddi: host,
                    askApproval: services.askApproval,
                    agentId: facts.agentId,
                    conversationId: facts.conversationId,
                    now: () => facts.now(),
                    deliverInto: (delivered) => {
                      value = delivered;
                    },
                  },
                  { name, kind: 'http.basic', target: { plugin, host: requestHost } },
                );
                if ('done' in result) {
                  if (value === undefined) return { refused: `The destination did not take "${name}".` };
                  return { ok: true, value };
                }
                if ('pending' in result) return { pending: result.pending };
                return { refused: result.refused };
              },
              // An OAuth sign-in (`http.bearer`, 1.28): the use is recorded
              // like any other, then the envelope is refreshed in the vault
              // when it must be and only the access token goes on.
              async deliverBearerFor(name, requestHost, rejected) {
                const signIns = services.signIns;
                if (signIns === undefined) return { refused: 'This buddi cannot keep an OAuth sign-in fresh.' };
                let delivered = false;
                const result = await useOwnerSecret(
                  {
                    pool: facts.db,
                    vault: services.vault,
                    plugin: 'http',
                    buddi: host,
                    askApproval: services.askApproval,
                    agentId: facts.agentId,
                    conversationId: facts.conversationId,
                    now: () => facts.now(),
                    deliverInto: () => {
                      delivered = true;
                    },
                  },
                  { name, kind: 'http.bearer', target: { plugin, host: requestHost } },
                );
                if ('pending' in result) return { pending: result.pending };
                if ('refused' in result) return { refused: result.refused };
                const secret = await findSecret(facts.db, name);
                if (!delivered || secret === null || services.vault === undefined) {
                  return { refused: `The destination did not take "${name}".` };
                }
                const fresh = await signIns.fresh(services.vault, ownerSecretVaultName(secret.id), name, rejected === undefined ? {} : { rejected });
                if (fresh.refreshed) invalidateSecretScrubber();
                return { ok: true, value: fresh.accessToken };
              },
            },
    });
  }
  if (declared.has('accounts')) host.accounts = accountsArea(binding, facts);
  if (declared.has('files') || declared.has('files:library')) {
    host.files = filesArea(binding, facts, declared.has('files:library'), env);
  }
  if (declared.has('proposals')) host.proposals = proposalsArea(binding, facts);
  if (declared.has('schedule')) host.schedule = scheduleArea(facts);
  if (declared.has('secrets')) host.secrets = secretsArea(binding, facts, host);
  if (declared.has('owner:channel')) host.channels = channelsArea(binding);
  if (declared.has('vision')) host.vision = visionArea(binding);
  // The owner's places (1.18): read-only, every column the owner set, in
  // their order. A database without the table (an older one mid-upgrade)
  // answers none rather than failing the plugin.
  if (declared.has('owner:places')) {
    host.owner.places = async () => {
      try {
        return await listOwnerPlaces(facts.db);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === '42P01') return [];
        throw err;
      }
    };
  }
  if (Object.keys(binding.requires).length > 0 || Object.keys(binding.optional).length > 0) {
    host.plugins = {
      async call<T>(target: string, name: string, args?: unknown): Promise<T> {
        if (binding.callExport === undefined) throw new PluginCallRefusal('This process cannot call another plugin.');
        return (await binding.callExport(target, name, args ?? {}, facts)) as T;
      },
      // Only for a name the manifest declared: any other is simply not there.
      has: (target: string): boolean =>
        (target in binding.requires || target in binding.optional) && binding.hasPlugin?.(target) === true,
    };
  }
  if (declared.has('assets')) {
    // Core's directory, not the plugin's: only PNGs core drew are ever served.
    host.assets = {
      put: (key, bytes, mime) => putPluginAsset(plugin, key, bytes, mime, services.images, env()),
      delete: (key) => deletePluginAsset(plugin, key, env()),
      list: () => listPluginAssets(plugin, env()),
    };
  }
  if (declared.has('onnx')) {
    // The one engine and the shared models (1.32): core's folders, not the
    // plugin's `dir`; a download starts only from the owner's approved card.
    const runtimeFacts = {
      plugin,
      dir: () => host.dir.path,
      pool,
      agentId: facts.agentId,
      conversationId: facts.conversationId,
      now: () => facts.now(),
      askApproval: services.askApproval,
    };
    host.onnx = onnxAreaOf(runtimeFacts);
    host.models = modelsAreaOf(runtimeFacts);
  }
  if (declared.has('owner:notify')) {
    // The kind is always `plugin` and the plugin's name is on the row: a
    // plugin picks an urgency, never a channel (docs/notifications.md,
    // threats). Offers and approval cards are core's, bound to rows a plugin
    // cannot forge, so neither passes through. Keys are namespaced so one
    // plugin cannot collapse another's messages or core's.
    host.owner.notify = async (message) => {
      // The agent's rule for `action` (owner.notify): optional, trimmed, at
      // most AGENT_ACTION_MAX. A blank one is no action.
      const action = typeof message.action === 'string' ? message.action.trim() : '';
      if (message.action !== undefined && typeof message.action !== 'string') {
        throw new Error('owner.notify: action is a string');
      }
      if (action.length > AGENT_ACTION_MAX) {
        throw new Error(`owner.notify: action is at most ${AGENT_ACTION_MAX} characters`);
      }
      const result = await notifyOwner(
        facts.db,
        { now: () => facts.now(), timezone: facts.timezone, log },
        {
          kind: 'plugin',
          urgency: message.urgency,
          title: message.title,
          ...(message.text ? { text: message.text } : {}),
          ...(message.link ? { link: { route: message.link.route } } : {}),
          ...(message.dedupeKey ? { dedupeKey: `plugin:${plugin}:${message.dedupeKey}` } : {}),
          ...(message.agentId ? { agentId: message.agentId } : {}),
          ...(action ? { action } : {}),
          pluginId: plugin,
        },
      );
      return { id: result.id };
    };
  }
  // `memory` is a type only (docs/plugin-host-api.md §4.2): a plugin that declares it gets
  // nothing yet, and a call is `undefined`.
  return host;
}

/** `ctx.buddi.confinement` where the process was handed none (a test, a tool run outside the gateway): no OS sandbox. */
const NO_CONFINEMENT: ConfinementArea = {
  kind: null,
  argv() { throw new Error('This computer has no OS sandbox to confine a process in.'); },
};

/**
 * What a manifest's `register` hook is handed: the version, the name, the
 * directory, and `channels` when the plugin declares `owner:channel`.
 */
export function registerHostOf(binding: HostBinding): RegisterHost {
  return {
    version: HOST_API_VERSION,
    plugin: binding.plugin,
    dir: pluginDir(binding.plugin),
    tools: toolsAreaOf(binding),
    network: networkAreaOf(binding),
    ...(binding.uses.includes('owner:channel') ? { channels: channelsArea(binding) } : {}),
    ...(binding.uses.includes('vision') ? { vision: visionArea(binding) } : {}),
  };
}

/** A host as `network` takes it: a name or `*.name`, lower case, no scheme, port or path. */
const NETWORK_HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)*$/;

/**
 * `ctx.buddi.network` (since 1.7): hosts declared while buddi runs, kept on
 * the binding beside the manifest's, in the one array the `http` area reads.
 */
export function networkAreaOf(binding: HostBinding): NetworkArea {
  const rebuild = (): void => {
    const next = [...binding.manifestNetwork.map((use) => use.host)];
    for (const host of binding.runtimeNetwork.keys()) if (!next.includes(host)) next.push(host);
    binding.network.splice(0, binding.network.length, ...next);
  };
  return {
    declare(uses) {
      const checked = uses.map((use) => {
        const host = String(use?.host ?? '').trim().toLowerCase();
        const why = String(use?.why ?? '').trim();
        if (host.length > 253 || !NETWORK_HOST.test(host)) {
          throw new Error(`${binding.plugin} declared "${String(use?.host)}" under network, which is not a host name (write mcp.example.com or *.example.com)`);
        }
        if (why === '') throw new Error(`${binding.plugin} declared ${host} under network without saying why`);
        return { host, why: why.slice(0, 200) };
      });
      for (const use of checked) binding.runtimeNetwork.set(use.host, use.why);
      rebuild();
    },
    undeclare(hosts) {
      for (const host of hosts) binding.runtimeNetwork.delete(String(host).trim().toLowerCase());
      rebuild();
    },
    declared: () => [
      ...binding.manifestNetwork.map((use) => ({ ...use, runtime: false })),
      ...[...binding.runtimeNetwork]
        .filter(([host]) => !binding.manifestNetwork.some((use) => use.host.toLowerCase() === host))
        .map(([host, why]) => ({ host, why, runtime: true })),
    ],
  };
}

/** `ctx.buddi.tools`: the registry's, or one that says there is none. */
function toolsAreaOf(binding: HostBinding): ToolsArea {
  return binding.toolsArea ?? {
    register: () => { throw new Error(`${binding.plugin} is not bound to a tool registry; tools cannot be registered here`); },
    unregister: () => { throw new Error(`${binding.plugin} is not bound to a tool registry; tools cannot be removed here`); },
    registered: () => [],
  };
}

/**
 * `channels` (docs/notifications.md): a plugin's channel, registered with
 * core's registry under the plugin's own namespace and below core's own
 * channels in the default order. Core calls it outside any context, so each
 * call is handed a host built over the pool the composition root gave; in a
 * process that gave none, the channel is not there.
 *
 * What crosses is the stored message, minus what is core's: an approval's
 * action id and an offer's prompt stay here, so a plugin's channel can list
 * offers and never take one.
 */
function channelsArea(binding: HostBinding): ChannelsArea {
  const { plugin } = binding;
  const standalone = () => {
    const db = services.db;
    if (db === undefined) return undefined;
    const env = services.env ?? process.env;
    return createPluginHost(binding, {
      db,
      now: () => new Date(),
      timezone: ownerTimezone(services.timezone ?? (env as NodeJS.ProcessEnv)),
    });
  };
  return {
    register(channel) {
      if (!channel.kind.startsWith(`${plugin}.`) || channel.kind.length <= plugin.length + 1) {
        throw new Error(`${plugin} may register a channel only in its own namespace (${plugin}.<what>), not ${channel.kind}`);
      }
      const remove = registerChannel({
        kind: channel.kind,
        can: { ...channel.can },
        priority: 100,
        async describe() {
          const host = standalone();
          return host === undefined ? null : channel.describe(host);
        },
        async deliver(message) {
          const host = standalone();
          if (host === undefined) return { refused: 'This process has no database for plugins.' };
          const answer = await channel.deliver(toPluginChannelMessage(message), host);
          return 'id' in answer ? { id: String(answer.id) } : { refused: String(answer.refused) };
        },
      });
      (binding.release ??= []).push(remove);
      return remove;
    },
  };
}

/**
 * `vision` (1.36): a plugin's image reader and describer, registered with core's registries
 * under the plugin's own namespace. Core calls it from a run that is
 * hydrating an image, outside any tool context, so each call is handed a
 * host built over the pool the composition root gave, bound to the
 * conversation and agent that asked: a model card it raises lands there.
 */
function visionArea(binding: HostBinding): VisionArea {
  const { plugin } = binding;
  // Read each time they are asked for: a reader may switch engines (a model it was waiting on arrived).
  const engineOf = (value: unknown): string => String(value ?? '').trim().slice(0, 60);
  const revisionOf = (value: unknown): string => String(value ?? '').trim().slice(0, 200);
  const check = (what: 'reader' | 'describer', entry: { kind: string; engine: unknown; revision: unknown }): void => {
    if (!entry.kind.startsWith(`${plugin}.`) || entry.kind.length <= plugin.length + 1) {
      throw new Error(`${plugin} may register a ${what} only in its own namespace (${plugin}.<what>), not ${entry.kind}`);
    }
    if (engineOf(entry.engine) === '' || revisionOf(entry.revision) === '') {
      throw new Error(`${plugin}'s ${what} ${entry.kind} needs an engine and a revision`);
    }
  };
  /** The plugin's host bound to who asked, or the sentence saying there is none. */
  const hostFor = (asked: { conversationId?: string; agentId?: string }): BuddiHost | { refused: string } => {
    const db = services.db;
    if (db === undefined) return { refused: 'This process has no database for plugins.' };
    const env = services.env ?? process.env;
    return createPluginHost(binding, {
      db,
      now: () => new Date(),
      timezone: ownerTimezone(services.timezone ?? (env as NodeJS.ProcessEnv)),
      ...(asked.conversationId ? { conversationId: asked.conversationId } : {}),
      ...(asked.agentId ? { agentId: asked.agentId } : {}),
    });
  };
  /** A describer's answer, as core takes it: text, pending or refused, never anything else. */
  const description = (answer: unknown): VisionDescription => {
    const a = answer as { text?: unknown; pending?: unknown; refused?: unknown } | null | undefined;
    if (a && typeof a.text === 'string') return { text: a.text };
    if (a && typeof a.pending === 'string') return { pending: a.pending };
    return { refused: String(a?.refused ?? 'The describer gave no answer.') };
  };
  return {
    register(reader) {
      check('reader', reader);
      const remove = registerVisionReader({
        kind: reader.kind,
        plugin,
        get engine() {
          return engineOf(reader.engine) || 'a text reader';
        },
        get revision() {
          return revisionOf(reader.revision) || 'unknown';
        },
        async read(image, asked) {
          const host = hostFor(asked);
          if ('refused' in host) return host;
          const answer = await reader.read({ bytes: image.bytes, mime: image.mime, ...(image.filename ? { filename: image.filename } : {}) }, host);
          if (answer && typeof (answer as { text?: unknown }).text === 'string') {
            const engine = engineOf((answer as { engine?: unknown }).engine);
            return { text: (answer as { text: string }).text, ...(engine ? { engine } : {}) };
          }
          if (answer && typeof (answer as { pending?: unknown }).pending === 'string') return { pending: String((answer as { pending: string }).pending) };
          return { refused: String((answer as { refused?: unknown } | null)?.refused ?? 'The reader gave no answer.') };
        },
      });
      (binding.release ??= []).push(remove);
      return remove;
    },
    registerDescriber(describer) {
      check('describer', describer);
      const image = (i: { bytes: Uint8Array; mime: string; filename?: string }) => ({ bytes: i.bytes, mime: i.mime, ...(i.filename ? { filename: i.filename } : {}) });
      const remove = registerVisionDescriber({
        kind: describer.kind,
        plugin,
        get engine() {
          return engineOf(describer.engine) || 'an image describer';
        },
        get revision() {
          return revisionOf(describer.revision) || 'unknown';
        },
        async caption(picture, facts) {
          const host = hostFor(facts);
          if ('refused' in host) return host;
          const signal = facts.signal ?? new AbortController().signal;
          return description(await describer.caption(image(picture), { language: facts.language, signal }, host));
        },
        async ask(picture, question, facts) {
          const host = hostFor(facts);
          if ('refused' in host) return host;
          const signal = facts.signal ?? new AbortController().signal;
          return description(await describer.ask(image(picture), { ...question, language: facts.language, signal }, host));
        },
      });
      (binding.release ??= []).push(remove);
      return remove;
    },
  };
}

function toPluginChannelMessage(message: DeliverableMessage): PluginChannelMessage {
  const origin = services.publicOrigin?.replace(/\/$/, '');
  return {
    id: message.id,
    kind: message.kind,
    urgency: message.urgency,
    title: message.title,
    ...(message.text ? { text: message.text } : {}),
    ...(message.link
      ? { link: { route: message.link.route, ...(origin ? { url: `${origin}/${message.link.route.replace(/^\//, '')}` } : {}) } }
      : {}),
    ...(message.offers && message.offers.length > 0 ? { offers: message.offers.map((o) => ({ label: o.label })) } : {}),
  };
}

/**
 * A plugin's `dir` area, the same one its `ctx.buddi.dir` is: what `register()`
 * hands the manifest's `register` hook, and what the composition root hands a
 * built-in's factory, before any context exists. Created on first read of
 * `path`; the data directory is read then, from `env` or the host's.
 */
export function pluginDir(plugin: string, env?: EnvLike): DirArea {
  const dataDir = (): string => resolveDataDir(env ?? services.env ?? process.env);
  let made: string | undefined;
  return {
    get path(): string {
      if (made === undefined) {
        const dir = path.join(dataDir(), 'plugins-data', plugin);
        mkdirSync(dir, { recursive: true });
        made = dir;
      }
      return made;
    },
    get legacyPath(): string | undefined {
      return LEGACY_DIRS.has(plugin) ? path.join(dataDir(), plugin) : undefined;
    },
  };
}

/**
 * The built-ins whose owner data was under `<data>/<plugin>` before
 * `plugins-data` existed: the host plugin's workspaces and the browser's
 * profile. Moving them would move the owner's work, so `dir.legacyPath` names
 * the old place for these and for no other plugin — a plugin named after one
 * of the data directory's own folders must not be handed it.
 */
const LEGACY_DIRS: ReadonlySet<string> = new Set(['browser', 'host']);

function secretsArea(binding: HostBinding, facts: HostFacts, host: BuddiHost): SecretsArea {
  const { plugin } = binding;
  const own = (kind: string): boolean => kind.startsWith(`${plugin}.`);
  const vault = (): Vault => {
    if (services.vault === undefined) throw new Error('This installation has nowhere safe to keep secrets.');
    return services.vault;
  };
  const asOwner = (what: string): void => {
    // The owner's own call: the act route invokes an `ownerOnly` tool as the
    // owner, and nothing else is the owner.
    if (facts.agentId !== OWNER_AGENT_ID) throw new Error(`Only the owner ${what}, from ${plugin}'s own page.`);
  };
  /*
   * A plugin's own kinds, and two of core's: `http.url` naming this plugin
   * (1.9) and `http.basic` naming it (1.26), so a plugin that declares `http` can keep the private link the
   * owner typed on its page as a secret it fetches without reading.
   */
  const ownBinding = (b: { kind: string; target?: unknown }): boolean =>
    own(b.kind) ||
    (binding.uses.includes('http') &&
      (isOwnUrlBinding({ kind: b.kind, target: b.target }, plugin) || isOwnBasicBinding({ kind: b.kind, target: b.target }, plugin)));
  /*
   * A sign-in's tokens (`http.bearer`, 1.28) are core's to write — only
   * `signIn` stores them — but the plugin that asked for the sign-in may
   * rename or delete it like any secret of its own (Sign out).
   */
  const ownedBinding = (b: { kind: string; target?: unknown }): boolean =>
    ownBinding(b) || (binding.uses.includes('http') && isOwnBearerBinding({ kind: b.kind, target: b.target }, plugin));
  const ownKinds = (bindings: readonly { kind: string; target?: unknown }[]): void => {
    const foreign = bindings.find((b) => !ownBinding(b));
    if (foreign !== undefined) throw new Error(`${plugin} may bind a secret only to its own destinations, not ${foreign.kind}.`);
  };
  /*
   * A secret this plugin may change: one bound to its kinds and nothing else.
   * One the owner also bound elsewhere, or bound nowhere, is theirs to change
   * in Settings, not a plugin's.
   */
  const ownedSecret = async (name: string): Promise<boolean> => {
    const secret = await findSecret(facts.db, name);
    if (secret === null) return false;
    const bindings = await secretBindings(facts.db, secret.id);
    if (bindings.length === 0 || bindings.some((b) => !ownedBinding(b))) {
      throw new Error(`"${name}" is not ${plugin}'s alone to change; the owner changes it in Settings.`);
    }
    return true;
  };
  return {
    registerDestination: (destination) => registerSecretDestination(plugin, destination),
    use: (name, kind, target) =>
      useOwnerSecret(
        {
          pool: facts.db,
          vault: services.vault,
          plugin,
          buddi: host,
          askApproval: services.askApproval,
          agentId: facts.agentId,
          conversationId: facts.conversationId,
          now: () => facts.now(),
        },
        { name, kind, target },
      ),
    list: () => listOwnerSecrets(facts.db, { kindPrefix: `${plugin}.` }),
    async put(name, value, bindings) {
      asOwner('stores a secret');
      ownKinds(assertBindings(bindings));
      await ownedSecret(name);
      await putOwnerSecret(facts.db, vault(), { name, value, bindings });
    },
    ...(binding.uses.includes('http') ? signInMethods(plugin, facts, asOwner, ownedSecret, vault) : {}),
    async rename(name, to) {
      asOwner('renames a secret');
      if (!(await ownedSecret(name))) return false;
      return renameOwnerSecret(facts.db, name, to);
    },
    async rebind(name, bindings) {
      asOwner('rebinds a secret');
      ownKinds(assertBindings(bindings));
      if (!(await ownedSecret(name))) return false;
      return rebindOwnerSecret(facts.db, name, bindings);
    },
    async delete(name) {
      asOwner('deletes a secret');
      if (!(await ownedSecret(name))) return false;
      return deleteOwnerSecret(facts.db, vault(), name);
    },
  };
}

/** A sign-in's id is the service's; a stale or foreign one is just gone. */
const SIGN_IN_GONE: OAuthSignInStatus = { state: 'expired', problem: 'That sign-in is over; start again.' };

/**
 * `secrets.signIn` and its three companions (1.28): an OAuth sign-in to one
 * of core's providers, the tokens written by core as the owner secret the
 * plugin names, bound to `http.bearer` for this plugin and one of the
 * provider's API hosts, pre-approved — the owner's own sign-in is the
 * approval. Every call is scoped to this plugin.
 */
function signInMethods(
  plugin: string,
  facts: HostFacts,
  asOwner: (what: string) => void,
  ownedSecret: (name: string) => Promise<boolean>,
  vault: () => Vault,
): Pick<SecretsArea, 'signIn' | 'signInStatus' | 'signInFinish' | 'signInCancel'> {
  const service = (): PluginSignInService => {
    if (services.signIns === undefined) throw new Error('This buddi cannot run a sign-in.');
    return services.signIns;
  };
  return {
    async signIn(req) {
      asOwner('signs in');
      const provider = (services.oauthProviders ?? OAUTH_PROVIDERS)[req.provider];
      if (provider === undefined) throw new Error(`buddi does not sign in to "${req.provider}".`);
      if (typeof req.clientId !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(req.clientId)) throw new Error('That is not an OAuth client id.');
      if (req.clientSecret !== undefined && (typeof req.clientSecret !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(req.clientSecret))) {
        throw new Error('That is not an OAuth client secret.');
      }
      if (!Array.isArray(req.scopes) || req.scopes.length === 0 || req.scopes.length > 20 || req.scopes.some((x) => typeof x !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(x))) {
        throw new Error('A sign-in names the scopes it needs.');
      }
      const host = typeof req.host === 'string' ? req.host.toLowerCase() : '';
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || !provider.apiHosts.some((p) => oauthHostCovered(p, host))) {
        throw new Error(`${provider.label}'s sign-in is sent only to ${provider.apiHosts.join(', ')}.`);
      }
      const name = assertOwnerSecretName(req.secret);
      await ownedSecret(name); // One the owner also bound elsewhere is not the plugin's to fill.
      const store = vault();
      const started = await service().begin({
        plugin,
        provider,
        clientId: req.clientId,
        ...(req.clientSecret ? { clientSecret: req.clientSecret } : {}),
        scopes: req.scopes,
        save: async (envelope) => {
          await putOwnerSecret(facts.db, store, {
            name,
            value: envelope,
            bindings: [{ kind: 'http.bearer', target: { plugin, host }, rule: 'pre-approved' }],
          });
        },
      });
      return { id: started.id, authorizeUrl: started.authorizeUrl, redirectUri: started.redirectUri, expiresAt: new Date(started.expiresAt).toISOString() };
    },
    async signInStatus(id) {
      return services.signIns?.status(plugin, String(id)) ?? SIGN_IN_GONE;
    },
    async signInFinish(id, pasted) {
      asOwner('signs in');
      if (typeof pasted !== 'string' || pasted.trim() === '') throw new Error('Paste the address the browser ended on.');
      return service().finish(plugin, String(id), pasted);
    },
    async signInCancel(id) {
      asOwner('cancels a sign-in');
      services.signIns?.cancel(plugin, String(id));
    },
  };
}

function accountsArea(binding: HostBinding, facts: HostFacts): AccountsArea {
  const access = (): NonNullable<CoreToolContext['providerAccounts']> => {
    if (facts.providerAccounts === undefined) {
      throw new Error('Model accounts are not available in this process.');
    }
    return facts.providerAccounts;
  };
  const assertBound = async (accountId: string): Promise<void> => {
    const { rows } = await facts.db.query(
      `select 1 from core.plugin_account_bindings where plugin = $1 and account_id = $2`,
      [binding.plugin, accountId],
    );
    if (rows.length === 0) {
      throw new Error(
        `The owner has not given ${binding.plugin} that model account; pick one on its settings page.`,
      );
    }
  };
  return {
    list: () => access().list(),
    async resolve(accountId, model, signal) {
      await assertBound(accountId);
      return access().resolve(accountId, model, signal);
    },
    async withCodexProfile(accountId, use, signal) {
      await assertBound(accountId);
      return access().withCodexProfile(accountId, use, signal);
    },
    async generateCodexImage(accountId, options) {
      await assertBound(accountId);
      return access().generateCodexImage(accountId, options);
    },
    async bind(accountId) {
      // The binding is the owner's choice, made on the plugin's own page: the
      // act route invokes an `ownerOnly` tool as the owner, and nothing else
      // is the owner.
      if (facts.agentId !== OWNER_AGENT_ID) {
        throw new Error('Only the owner binds a model account to a plugin, from its settings page.');
      }
      if (!access().list().some((account) => account.id === accountId)) {
        throw new Error(`There is no model account "${accountId}".`);
      }
      await facts.db.query(
        `insert into core.plugin_account_bindings (plugin, account_id) values ($1, $2)
         on conflict do nothing`,
        [binding.plugin, accountId],
      );
    },
  };
}

function filesArea(
  binding: HostBinding,
  facts: HostFacts,
  library: boolean,
  env: () => EnvLike,
): FilesArea {
  const pool = (): Pool => facts.db;
  /*
   * In scope: every file with `files:library`; otherwise the files this plugin
   * saved, and the files used in the conversation its tool is running in.
   */
  const scope = (first: number): { sql: string; params: unknown[] } => {
    if (library) return { sql: 'true', params: [] };
    return {
      sql: `(exists (select 1 from core.plugin_files f where f.plugin = $${first} and f.artifact_id = a.id)
             or ($${first + 1}::uuid is not null and (a.conversation_id = $${first + 1}::uuid
               or exists (select 1 from core.artifact_uses u
                           where u.artifact_id = a.id and u.conversation_id = $${first + 1}::uuid))))`,
      params: [binding.plugin, facts.conversationId ?? null],
    };
  };
  /** Some live version of the file is in scope. */
  const fileInScope = async (fileId: string): Promise<boolean> => {
    const where = scope(2);
    const { rows } = await pool().query(
      `select 1 from core.artifacts a where a.file_id = $1 and a.deleted_at is null and ${where.sql} limit 1`,
      [fileId, ...where.params],
    );
    return rows.length > 0;
  };
  const get = async (id: string): Promise<(FileRow & { storagePath: string }) | null> => {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const where = scope(2);
    // A version by its id, or (since 1.35) a file by its own: its newest live version.
    const { rows } = await pool().query(
      `select ${FILE_COLUMNS}, a.storage_path from core.artifacts a
        where a.deleted_at is null and ${where.sql}
          and (a.id = $1 or a.id = (select v.id from core.artifacts v where v.file_id = $1::uuid and v.deleted_at is null order by v.version desc limit 1))
        order by (a.id = $1) desc limit 1`,
      [id, ...where.params],
    );
    const row = rows[0];
    return row === undefined ? null : { ...toFileRow(row), storagePath: row.storage_path };
  };
  /**
   * A made document's bytes — a Word document or a PDF from Markdown, a
   * workbook from a CSV — by buddi's own exporter (`MADE_FROM`). Refused
   * when the text sent is not what that kind is made from.
   */
  const madeBytes = async (to: MadeDocument, name: string | null, mime: string, bytes: Buffer): Promise<Buffer> => {
    const sent = mime.toLowerCase().split(';')[0]!.trim();
    const wants = MADE_FROM[to].from;
    if (sent !== wants) {
      throw new Error(`${name ?? 'This file'} is ${to === 'xlsx' ? 'a spreadsheet: write it as a table (csv or json)' : `a ${to === 'docx' ? 'Word document' : 'PDF'}: write it as Markdown`}.`);
    }
    if (!facts.convertDocument) throw new Error('buddi cannot make Word, Excel or PDF files in this process.');
    const base = (name ?? 'Document').replace(/\.[a-z0-9]{1,8}$/i, '');
    return facts.convertDocument({ bytes, mime: wants, filename: `${base}.${wants === 'text/csv' ? 'csv' : 'md'}` }, to);
  };
  /**
   * Who may write the next version of this file — from text, or by a
   * program (`composing`): the rebuild rule, with the owner's id and the
   * file's newest version. Asked under the file's lock by the store.
   */
  const approvedFor = (file: { id?: string }, newest: NewestVersionFacts | null): boolean => {
    if (facts.actionId === undefined) return false;
    const envelope = facts.approvedEffect?.envelope as { fileId?: unknown; replaces?: unknown } | null | undefined;
    if (envelope === null || typeof envelope !== 'object') return false;
    return envelope.fileId === (file.id ?? null) && envelope.replaces === (newest?.version ?? null);
  };
  const mayRebuild = (confirmedRebuild: boolean, composed?: ComposeSource) =>
    (file: { id?: string; name: string | null; mime: string; createdBy: string }, newest: NewestVersionFacts | null): void => {
      if (composed && officeKindOf(file.mime, file.name) !== composed.kind) {
        throw new Error(`${file.name ?? 'This file'} is not a .${composed.kind}; a write never changes a file's format. Compose a new file (a title, no fileId) instead.`);
      }
      const refusal = officeRebuildRefusal(file, {
        // Approved: this call runs as an action the owner said yes to — set by the executor, never by the model —
        // and that card named this file and this newest version (`rebuild.ts`'s envelope), asked again under the lock.
        confirmedRebuild, approved: approvedFor(file, newest), newest,
        ...(composed ? { composing: true } : {}), ...(facts.ownerId ? { ownerId: facts.ownerId } : {}),
      });
      if (refusal) throw new Error(refusal);
    };
  /** The file's newest version as the rule reads it, before anything is made (the store asks again under the lock). */
  const newestFacts = async (fileId: string): Promise<NewestVersionFacts | null> => {
    const newest = await currentVersion(pool(), fileId);
    if (!newest) return null;
    return { id: newest.id, version: newest.version, createdBy: newest.createdBy, composed: (await composeSourceOf(pool(), newest.id)) !== null };
  };
  /** The live file a save by `version` would write: by id, else the conversation's file of that name. */
  const targetOf = async (version: { base: string; ext: string; of?: string }): Promise<string | null> => {
    if (version.of !== undefined) {
      const fileId = await resolveFileId(pool(), version.of);
      return fileId !== null && (await fileInScope(fileId)) ? fileId : null;
    }
    if (facts.conversationId === undefined || !/^[0-9a-f-]{36}$/i.test(facts.conversationId)) return null;
    const { rows } = await pool().query(
      `select f.id from core.files f
        where f.conversation_id = $1 and lower(f.name) = lower($2) and f.deleted_at is null
          and exists (select 1 from core.artifacts a where a.file_id = f.id and a.deleted_at is null)`,
      [facts.conversationId, `${version.base}.${version.ext}`],
    );
    return rows.length === 1 ? String(rows[0].id) : null;
  };
  return {
    async rebuildCheck(input) {
      const fileId = await targetOf(input.version);
      const file = fileId === null ? null : await getFile(pool(), fileId);
      if (!file || file.deletedAt !== null) return null;
      const newest = await newestFacts(file.id);
      const rule = rebuildNeed(file, { newest, ...(input.composing ? { composing: true } : {}), ...(facts.ownerId ? { ownerId: facts.ownerId } : {}) });
      return rule === null ? null : { ...rule, fileId: file.id, name: file.name, version: newest?.version ?? null };
    },
    async save(input) {
      if (input.composed) {
        // A program's output is stored as it is: a whole package of its kind, never rebuilt from text.
        if (input.version === undefined) throw new Error('files.save: composed bytes are saved as a document (version)');
        if (input.mime !== OFFICE_MIME[input.composed.kind as OfficeKind]) throw new Error(`files.save: a composed ${input.composed.kind} is saved as ${OFFICE_MIME[input.composed.kind as OfficeKind]}`);
        const problem = officePackageProblem(input.bytes, input.composed.kind as OfficeKind);
        if (problem) throw new Error(`The program's output is not a whole .${input.composed.kind}: ${problem}.`);
      }
      // The file belongs to the conversation the call runs in only when that
      // conversation exists: a mission's or a test's id is not a row, and the
      // library's reference to it would not hold.
      let conversationId: string | null = null;
      if (facts.conversationId !== undefined && /^[0-9a-f-]{36}$/i.test(facts.conversationId)) {
        const { rows } = await pool().query(`select 1 from core.conversations where id = $1`, [facts.conversationId]);
        if (rows.length > 0) conversationId = facts.conversationId;
      }
      // Where the bytes were read from, kept only inside this plugin's own data folder.
      let originPath: string | undefined;
      if (input.workspacePath !== undefined) {
        // Compared as real paths: a data dir under a symlink (macOS's /var) is the same folder.
        const real = (p: string): string => { try { return realpathSync(p); } catch { return path.resolve(p); } };
        const data = real(resolveDataDir(env()));
        const roots = [path.join(data, 'plugins-data', binding.plugin), ...(LEGACY_DIRS.has(binding.plugin) ? [path.join(data, binding.plugin)] : [])];
        const absolute = real(input.workspacePath);
        const within = roots.some((root) => { const rel = path.relative(root, absolute); return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel); });
        if (!within) throw new Error(`files.save: workspacePath must be inside ${binding.plugin}'s own data folder`);
        originPath = path.relative(data, absolute).split(path.sep).join('/');
      }
      const fields = {
        bytes: input.bytes,
        mime: input.mime,
        ...(originPath === undefined ? {} : { originPath }),
        ...(input.source === undefined ? {} : { source: input.source }),
        ...(input.caption === undefined ? {} : { caption: input.caption }),
        createdBy: facts.agentId ?? binding.plugin,
      };
      let result: { row: ArtifactRow; existed: boolean };
      let rebuilt = false;
      const readVersion = input.version?.readVersion;
      if (input.version?.of !== undefined) {
        // The next version of a file named by id (its own, or any version's).
        const of = input.version.of;
        const fileId = await resolveFileId(pool(), of);
        if (fileId === null || !(await fileInScope(fileId))) throw new Error(`There is no file ${of} that ${binding.plugin} can read.`);
        // A made document stays one: text written onto it is rebuilt into its format (docs/files.md, "Office documents").
        const file = await getFile(pool(), fileId);
        const guard = mayRebuild(input.version.confirmedRebuild === true, input.composed);
        let bytes = input.bytes;
        if (file) {
          // Refused before anything is made; asked again under the file's lock.
          guard(file, await newestFacts(fileId));
          const made = input.composed ? null : madeDocumentOf(file.mime, file.name);
          if (made) { bytes = await madeBytes(made, file.name, input.mime, input.bytes); rebuilt = true; }
        }
        result = await saveVersion(pool(), {
          id: fileId, bytes, createdBy: fields.createdBy, guard,
          ...(input.composed ? { composed: input.composed } : {}),
          ...(input.caption === undefined ? {} : { caption: input.caption }),
          ...(readVersion === undefined ? {} : { readVersion }),
        }, env());
      } else if (input.version !== undefined) {
        // A document by title: the next version of that name in this conversation, else a new file.
        // Asked for as a Word, Excel or PDF file, the text is made into one: that is what is stored.
        const ext = input.version.ext.toLowerCase();
        const made = input.composed ? null : ext === 'docx' || ext === 'xlsx' || ext === 'pdf' ? ext : null;
        const name = `${input.version.base}.${input.version.ext}`;
        result = await saveDocument(pool(), {
          conversationId, name, createdBy: fields.createdBy,
          mime: made ? MADE_FROM[made].mime : input.mime,
          bytes: made ? await madeBytes(made, name, input.mime, input.bytes) : input.bytes,
          guard: mayRebuild(input.version.confirmedRebuild === true, input.composed),
          ...(input.composed ? { composed: input.composed } : {}),
          ...(input.caption === undefined ? {} : { caption: input.caption }),
          ...(readVersion === undefined ? {} : { readVersion }),
        }, env());
      } else {
        result = await saveArtifactReporting(pool(), { ...fields, ...(input.filename === undefined ? {} : { filename: input.filename }), conversationId }, env());
      }
      if (input.version !== undefined && input.version.of === undefined && input.composed === undefined && result.row.version > 1 && !result.existed) {
        rebuilt = madeDocumentOf(result.row.mime, result.row.filename) !== null;
      }
      const saved = result.row;
      await pool().query(
        `insert into core.plugin_files (plugin, artifact_id) values ($1, $2) on conflict do nothing`,
        [binding.plugin, saved.id],
      );
      const { storagePath: _hidden, ...row } = saved;
      return {
        ...row,
        conversationId,
        ...(result.existed ? { existed: true } : {}),
        ...(rebuilt ? { rebuilt: true as const } : {}),
      };
    },
    async get(id) {
      const row = await get(id);
      if (row === null) return null;
      const { storagePath: _hidden, ...visible } = row;
      return visible;
    },
    async source(id) {
      const found = await composeSourceOf(pool(), id);
      if (found === null || (await get(found.artifactId)) === null) return null;
      return found;
    },
    async read(id) {
      const row = await get(id);
      if (row === null) throw new Error(`There is no file ${id} that ${binding.plugin} can read.`);
      const bytes = await readArtifactBytes(env(), row);
      // The agent has read this version: the turn's note about the owner's newest stops once it has read that one.
      if (facts.agentId) await recordFileRead(pool(), { fileId: row.fileId, agentId: facts.agentId, version: row.version }).catch(() => {});
      return bytes;
    },
    async list(opts = {}) {
      const params: unknown[] = [];
      const where = ['a.deleted_at is null'];
      if (opts.since !== undefined) {
        params.push(opts.since.toISOString());
        where.push(`a.created_at >= $${params.length}`);
      }
      if (opts.before !== undefined) {
        params.push(opts.before.toISOString());
        where.push(`a.created_at < $${params.length}`);
      }
      if (opts.kind !== undefined) {
        params.push(opts.kind);
        where.push(`a.kind = $${params.length}`);
      }
      if (opts.sha256 !== undefined) {
        params.push(opts.sha256);
        where.push(`a.sha256 = $${params.length}`);
      }
      if (opts.surface !== undefined) {
        params.push(opts.surface);
        where.push(`a.source_surface = $${params.length}`);
      }
      if (opts.latest === true) {
        // Each file once: its current version.
        where.push(`a.version = (select max(v.version) from core.artifacts v where v.file_id = a.file_id and v.deleted_at is null)`);
      }
      const scoped = scope(params.length + 1);
      params.push(...scoped.params);
      where.push(scoped.sql);
      params.push(Math.min(Math.max(1, Math.trunc(opts.limit ?? 20)), 100));
      const { rows } = await pool().query(
        `select ${FILE_COLUMNS} from core.artifacts a
          where ${where.join(' and ')}
          order by a.created_at desc, a.id desc
          limit $${params.length}`,
        params,
      );
      return rows.map(toFileRow);
    },
  };
}

function proposalsArea(binding: HostBinding, facts: HostFacts): ProposalsArea {
  const ownPolicy = async (db: Parameters<typeof getProposal>[0], id: string): Promise<Proposal | null> => {
    const proposal = await getProposal(db, id);
    return proposal && proposal.kind === 'policy' && proposal.payload.plugin === binding.plugin ? proposal : null;
  };
  return {
    proposePolicy: (ctx, input, within, opts) =>
      proposePolicy(within ?? facts.db, ctx, { ...input, plugin: binding.plugin }, facts.now(), opts ?? {}),
    async listOpen() {
      const { rows } = await facts.db.query(
        `select * from core.proposals
          where kind = 'policy' and state = 'open' and payload->>'plugin' = $1
          order by created_at asc, id asc`,
        [binding.plugin],
      );
      return rows.map((row: Record<string, unknown>) => toProposal(row));
    },
    async keepItself(id, within) {
      const db = within ?? facts.db;
      // Only this plugin's own policy cards: a plugin keeps nothing it did not propose.
      const mine = await ownPolicy(db, id);
      if (!mine || mine.state !== 'open') return null;
      return keepProposal(db, { id: mine.id, now: facts.now(), decidedBy: 'auto' });
    },
    trackRecord: (kind) => policyTrackRecord(facts.db, { plugin: binding.plugin, kind }),
    async takeBack(id, opts) {
      const db = opts?.within ?? facts.db;
      const mine = await ownPolicy(db, id);
      if (!mine || mine.state !== 'kept') return null;
      return revokeKeptProposal(db, { id: mine.id, now: facts.now(), ...(opts?.reason ? { reason: opts.reason } : {}) });
    },
    async countOpen() {
      const { rows } = await facts.db.query(
        `select count(*)::int as n from core.proposals
          where kind = 'policy' and state = 'open' and payload->>'plugin' = $1`,
        [binding.plugin],
      );
      return Number(rows[0]?.n ?? 0);
    },
  };
}

function scheduleArea(facts: HostFacts): ScheduleArea {
  return {
    enqueueRun(input) {
      const enqueue = facts.enqueueRun ?? services.enqueueRun;
      if (enqueue === undefined) return Promise.reject(new Error('This process starts no agent runs.'));
      return enqueue(input);
    },
    async remindersFor(key, days) {
      if (key.values.length === 0 || days.length === 0) return [];
      const { rows } = await facts.db.query(
        `select r.context->>$1 as value,
                to_char((r.due_at at time zone $4)::date, 'YYYY-MM-DD') as day
           from core.reminders r
          where r.state = 'pending'
            and r.context->>$1 = any($2::text[])
            and (r.due_at at time zone $4)::date = any($3::date[])`,
        [key.contextKey, key.values, days, facts.timezone],
      );
      return rows.map((row: Record<string, unknown>) => ({ value: String(row.value), day: String(row.day) }));
    },
  };
}

/* ------------------------------------------------------------------ *
 * Handing a context over
 * ------------------------------------------------------------------ */

/** One host per plugin per context object, so a run's calls share it. */
const built = new WeakMap<object, Map<string, BuddiHost>>();

/**
 * The context, with this plugin's `buddi` on it.
 *
 * A copy: one run's context is handed to many plugins' tools, and each must
 * see its own host. A `buddi` already there — another plugin's, or this one's
 * from an outer call — is replaced, never trusted.
 */
export function withPluginHost<C extends HostFacts & { buddi?: BuddiHost }>(binding: HostBinding, ctx: C): C {
  let perPlugin = built.get(ctx);
  if (perPlugin === undefined) {
    perPlugin = new Map();
    built.set(ctx, perPlugin);
  }
  let host = perPlugin.get(binding.plugin);
  if (host === undefined) {
    host = createPluginHost(binding, ctx);
    perPlugin.set(binding.plugin, host);
  }
  return { ...ctx, buddi: host };
}

/**
 * The host an export runs with (`ctx.buddi.plugins.call`): a whitelist of the
 * parts that only read. Another plugin is asking, so the target's own
 * write-capable services — a scheduled run, a notice to the owner, a tool, a
 * declared host, a file, a secret, a proposal, a channel — are not the
 * caller's to reach through it. What is not copied here is absent or throws;
 * an area added to the host later is absent until it is listed.
 *
 * The pool is already read-only (`metricContext`); `http` keeps GET and HEAD.
 */
export function readOnlyHostOf(host: BuddiHost, what: string): BuddiHost {
  const refused = (area: string): never => {
    throw new PluginCallRefusal(`${what} is a read-only call: ctx.buddi.${area} is not open to it.`);
  };
  /** An area of which only `keep` is passed through; every other member throws when called. */
  const only = <T extends object>(area: string, source: T, keep: readonly string[]): T =>
    new Proxy(Object.create(null) as T, {
      get(_target, prop) {
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        if (keep.includes(prop)) {
          const value = (source as Record<string, unknown>)[prop];
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(source) : value;
        }
        return (..._args: unknown[]) => refused(`${area}.${prop}`);
      },
    });
  const owner: BuddiHost['owner'] = {
    id: host.owner.id,
    timezone: host.owner.timezone,
    agentForRole: (role) => host.owner.agentForRole(role),
    hasAgent: (id) => host.owner.hasAgent(id),
    protectedPaths: host.owner.protectedPaths,
    language: () => host.owner.language(),
    ...(host.owner.formats ? { formats: () => host.owner.formats!() } : {}),
    ...(host.owner.places ? { places: () => host.owner.places!() } : {}),
    ...(host.owner.notify ? { notify: async () => refused('owner.notify') } : {}),
  };
  const view: BuddiHost = {
    version: host.version,
    plugin: host.plugin,
    log: host.log,
    scrub: host.scrub,
    owner,
    clock: host.clock,
    db: host.db,
    dir: host.dir,
    approvals: host.approvals,
    pages: host.pages,
    tools: only('tools', host.tools, ['registered']),
    network: only('network', host.network, ['declared']),
    // Whether there is a sandbox is a read; starting a confined process is not.
    confinement: only('confinement', host.confinement, ['kind']),
  };
  if (host.http) {
    const http = host.http;
    view.http = {
      request: async (req) => {
        const method = (req.method ?? 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') refused(`http.request with ${method}`);
        return http.request(req);
      },
    };
  }
  if (host.files) view.files = only('files', host.files, ['get', 'read', 'list']);
  if (host.accounts) view.accounts = only('accounts', host.accounts, ['list']);
  if (host.memory) view.memory = only('memory', host.memory, ['recall']);
  if (host.secrets) view.secrets = only('secrets', host.secrets, ['list']);
  if (host.proposals) view.proposals = only('proposals', host.proposals, []);
  if (host.schedule) view.schedule = only('schedule', host.schedule, []);
  if (host.channels) view.channels = only('channels', host.channels, []);
  if (host.vision) view.vision = only('vision', host.vision, []);
  // An export reads its own assets; it never writes them for its caller.
  if (host.assets) view.assets = only('assets', host.assets, ['list']);
  // An export may say where the engine and a model stand; it never asks for a download or runs one.
  if (host.onnx) view.onnx = only('onnx', host.onnx, ['state']);
  if (host.models) view.models = only('models', host.models, ['state']);
  // Another export, under the same rules: it is read-only in its turn.
  if (host.plugins) view.plugins = host.plugins;
  return view;
}
