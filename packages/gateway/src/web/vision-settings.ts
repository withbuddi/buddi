/**
 * Settings → Model accounts, "Images for models that can't see" (BD-157):
 * which describer says what a picture shows, and which reader reads its
 * text (read-only: there is one at a time). The choice is the setting
 * `vision.describer`; `ImageDescriber.choice` applies it, by the order in
 * `pickDescriber`. Nothing here downloads: picking the plugin's describer
 * only makes it the one asked, and its own card asks the owner first.
 */
import { activeVisionReader } from '@buddi/core';
import { parseDescriberSetting, type DescriberSetting, type ImageDescriber } from '../describer.js';

export interface VisionSettingsView {
  /** The owner's choice. */
  setting: DescriberSetting;
  /** The describer that would answer now, and where it runs; null when none (or off). */
  inUse: { engine: string; where: string; via: 'ollama' | 'plugin' } | null;
  /** The local Ollama models that can see, and the plugin describer when one is installed. */
  options: {
    ollama: Array<{ accountId: string; label: string; model: string }>;
    plugin: { kind: string; engine: string } | null;
  };
  /** The text reader in use, or null when none is installed. */
  reader: { engine: string; kind: string } | null;
}

export type VisionSettingsReply = { status: number; body: unknown };

export async function visionSettingsRoute(
  describer: ImageDescriber | undefined,
  method: 'GET' | 'PUT',
  body?: Record<string, unknown>,
): Promise<VisionSettingsReply> {
  if (!describer) return { status: 503, body: { error: 'Image descriptions are unavailable in this process.' } };
  if (method === 'PUT') {
    const raw = body?.describer as { mode?: unknown } | undefined;
    if (!raw || typeof raw !== 'object' || !['auto', 'off', 'ollama', 'plugin'].includes(String(raw.mode))) {
      return { status: 400, body: { error: '`describer.mode` must be "auto", "ollama", "plugin" or "off".' } };
    }
    const setting = parseDescriberSetting(raw);
    if (setting.mode !== raw.mode) return { status: 400, body: { error: 'An Ollama choice needs its `model`.' } };
    if (setting.mode === 'ollama' && !describer.options().ollama.some((m) => m.model === setting.model && (!setting.accountId || m.accountId === setting.accountId))) {
      return { status: 400, body: { error: `${setting.model} is not a local Ollama model that can see images.` } };
    }
    await describer.setSetting(setting);
  }
  const options = describer.options();
  const reader = activeVisionReader();
  const view: VisionSettingsView = {
    setting: await describer.setting(),
    inUse: await describer.inUse(),
    options: {
      ollama: options.ollama.map(({ accountId, label, model }) => ({ accountId, label, model })),
      plugin: options.plugin,
    },
    reader: reader ? { engine: reader.engine, kind: reader.kind } : null,
  };
  return { status: 200, body: view };
}
