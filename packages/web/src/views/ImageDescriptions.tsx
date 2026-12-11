/**
 * Settings → Model accounts, "Images for models that can't see" (BD-157).
 *
 * When an agent's model cannot see, the pictures the owner sends go to it as
 * words: a describer says what the picture shows, a reader reads its text.
 * The owner picks the describer here (Automatic: a local Ollama vision model,
 * else the vision plugin's; one Ollama model; the plugin's; or Off) and sees
 * which reader is in use. Picking the plugin's describer downloads nothing by
 * itself: its own card asks first, the next time an image needs it.
 */
import { useState } from 'react';
import { api, type DescriberSetting, type VisionSettingsView } from '../api';
import { ErrorBanner, Field, KV, Section, Stack, useAsync } from '../ui';

/** A choice as the select's value. */
export function describerValue(setting: DescriberSetting): string {
  if (setting.mode === 'ollama') return `ollama:${setting.accountId ?? ''}:${setting.model}`;
  return setting.mode;
}

/** The select's value back as a choice. */
export function describerSetting(value: string): DescriberSetting {
  if (value.startsWith('ollama:')) {
    const [, accountId, ...model] = value.split(':');
    return { mode: 'ollama', model: model.join(':'), ...(accountId ? { accountId } : {}) };
  }
  if (value === 'off' || value === 'plugin') return { mode: value };
  return { mode: 'auto' };
}

export function ImageDescriptions(): JSX.Element | null {
  const view = useAsync(() => api.vision(), []);
  const [saved, setSaved] = useState<VisionSettingsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const data = saved ?? view.data;
  if (!data) return null;
  const choose = (value: string): void => {
    setBusy(true);
    setFailed(null);
    void api.setDescriber(describerSetting(value))
      .then((next) => { setSaved(next); })
      .catch((error: Error) => { setFailed(error.message); })
      .finally(() => { setBusy(false); });
  };
  const { options, inUse, reader } = data;
  // A pinned Ollama model that is gone, or no longer on this computer (a cloud
  // model), still shows, so the select says what is kept; automatic answers meanwhile.
  const pinnedGone = data.setting.mode === 'ollama' && !options.ollama.some((m) => describerValue({ mode: 'ollama', accountId: m.accountId, model: m.model }) === describerValue(data.setting));
  return (
    <Section title="Images for models that can't see" panel>
      <Stack gap="sm">
        <ErrorBanner message={failed} />
        <Field
          label="Describer"
          hint="Says what a picture shows, in one line above the text read from it, and answers the agent's questions about it. It runs on this computer; nothing leaves it."
        >
          <select value={describerValue(data.setting)} disabled={busy} onChange={(event) => choose(event.target.value)}>
            <option value="auto">Automatic</option>
            {options.ollama.map((m) => (
              <option key={`${m.accountId}:${m.model}`} value={describerValue({ mode: 'ollama', accountId: m.accountId, model: m.model })}>
                {m.model} (Ollama · {m.label})
              </option>
            ))}
            {pinnedGone && data.setting.mode === 'ollama' ? (
              <option value={describerValue(data.setting)}>{data.setting.model} (not on this computer: automatic is used)</option>
            ) : null}
            {options.plugin ? <option value="plugin">{options.plugin.engine} (download)</option> : null}
            <option value="off">Off</option>
          </select>
        </Field>
        <KV
          items={[
            {
              label: 'In use',
              value: inUse
                ? <span>{inUse.engine} <span className="ui-card-meta">({inUse.where})</span></span>
                : <span className="ui-card-meta">{data.setting.mode === 'off' ? 'Off: no descriptions' : 'None: install a vision model in Ollama, or the vision plugin'}</span>,
            },
            {
              label: 'Text reader',
              value: reader ? reader.engine : <span className="ui-card-meta">None installed</span>,
            },
          ]}
        />
      </Stack>
    </Section>
  );
}
