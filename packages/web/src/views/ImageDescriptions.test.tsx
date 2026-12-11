/**
 * Settings → Model accounts, "Images for models that can't see" (BD-157):
 * the describer choice, what is in use, and the reader, read-only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api, type VisionSettingsView } from '../api';
import { ImageDescriptions, describerSetting, describerValue } from './ImageDescriptions';

vi.mock('../api', async (load) => ({
  ...(await load<typeof import('../api')>()),
  api: { vision: vi.fn(), setDescriber: vi.fn() },
}));

const view = (over: Partial<VisionSettingsView> = {}): VisionSettingsView => ({
  setting: { mode: 'auto' },
  inUse: { engine: 'gemma4:12b', where: 'Ollama, on this Mac', via: 'ollama' },
  options: { ollama: [{ accountId: 'ollama-local', label: 'Ollama Local', model: 'gemma4:12b' }], plugin: { kind: 'vision.describe', engine: 'Qwen3.5-2B' } },
  reader: { engine: 'PaddleOCR PP-OCRv6', kind: 'vision.ocr' },
  ...over,
});

beforeEach(() => { vi.clearAllMocks(); });

describe('image descriptions', () => {
  it('offers Automatic, each local Ollama vision model, Qwen3.5-2B (download) and Off, and shows the reader read-only', async () => {
    vi.mocked(api.vision).mockResolvedValue(view());
    render(<ImageDescriptions />);
    const select = await screen.findByLabelText('Describer');
    expect([...(select as HTMLSelectElement).options].map((o) => o.text)).toEqual(['Automatic', 'gemma4:12b (Ollama · Ollama Local)', 'Qwen3.5-2B (download)', 'Off']);
    expect(screen.getByText('gemma4:12b')).toBeInTheDocument();
    expect(screen.getByText('PaddleOCR PP-OCRv6')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Text reader' })).toBeNull();
  });

  it('picking Qwen pins the plugin describer, even with Ollama there', async () => {
    vi.mocked(api.vision).mockResolvedValue(view());
    vi.mocked(api.setDescriber).mockResolvedValue(view({ setting: { mode: 'plugin' }, inUse: { engine: 'Qwen3.5-2B', where: 'on this Mac', via: 'plugin' } }));
    render(<ImageDescriptions />);
    fireEvent.change(await screen.findByLabelText('Describer'), { target: { value: 'plugin' } });
    expect(api.setDescriber).toHaveBeenCalledWith({ mode: 'plugin' });
    await waitFor(() => expect(screen.getByText('Qwen3.5-2B')).toBeInTheDocument());
  });

  it('a pinned model that is not a local one (gone, or a cloud model) shows as not on this computer, and is not offered', async () => {
    vi.mocked(api.vision).mockResolvedValue(view({ setting: { mode: 'ollama', accountId: 'ollama-local', model: 'qwen3-vl:235b-cloud' } }));
    render(<ImageDescriptions />);
    const select = await screen.findByLabelText('Describer');
    const texts = [...(select as HTMLSelectElement).options].map((o) => o.text);
    expect(texts).toContain('qwen3-vl:235b-cloud (not on this computer: automatic is used)');
    expect((select as HTMLSelectElement).value).toBe('ollama:ollama-local:qwen3-vl:235b-cloud');
    expect(texts.filter((t) => t.includes('(Ollama ·'))).toEqual(['gemma4:12b (Ollama · Ollama Local)']);
  });

  it('round-trips an Ollama choice through the select value, model names with colons included', () => {
    const pinned = { mode: 'ollama' as const, accountId: 'ollama-local', model: 'gemma4:12b' };
    expect(describerSetting(describerValue(pinned))).toEqual(pinned);
    expect(describerSetting('off')).toEqual({ mode: 'off' });
    expect(describerSetting('auto')).toEqual({ mode: 'auto' });
  });
});
