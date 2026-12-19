import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyTextWithAsyncValue } from '../copy-text';

class TestClipboardItem {
    constructor(readonly data: Record<string, Blob | Promise<Blob>>) {}
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('copyTextWithAsyncValue', () => {
    it('starts clipboard writing before awaiting the asynchronous secret', async () => {
        const order: string[] = [];
        let copiedText = '';
        const write = vi.fn(async (items: TestClipboardItem[]) => {
            order.push('write-started');
            const clipboardValue = items[0].data['text/plain'];
            const blob = clipboardValue instanceof Blob ? clipboardValue : await clipboardValue;
            copiedText = await blob.text();
            order.push('written');
        });
        vi.stubGlobal('ClipboardItem', TestClipboardItem);
        vi.stubGlobal('navigator', { clipboard: { write } });

        const result = await copyTextWithAsyncValue(async () => {
            order.push('loaded');
            return 'sk-private-value';
        });

        expect(order.slice(0, 2)).toEqual(['write-started', 'loaded']);
        expect(write).toHaveBeenCalledOnce();
        expect(copiedText).toBe('sk-private-value');
        expect(result).toEqual({ text: 'sk-private-value', copied: true });
    });

    it('falls back to execCommand when Clipboard API rejects the write', async () => {
        const execCommand = vi.fn(() => true);
        vi.stubGlobal('ClipboardItem', TestClipboardItem);
        vi.stubGlobal('navigator', {
            clipboard: {
                write: vi.fn(async () => {
                    throw new Error('permission denied');
                }),
                writeText: vi.fn(async () => {
                    throw new Error('permission denied');
                }),
            },
        });
        vi.stubGlobal('document', {
            createElement: () => ({
                value: '',
                setAttribute: () => {},
                style: {} as Record<string, string>,
                select: () => {},
                setSelectionRange: () => {},
            }),
            body: { appendChild: () => {}, removeChild: () => {} },
            execCommand,
        });

        const result = await copyTextWithAsyncValue(async () => 'sk-private-value');

        expect(result).toEqual({ text: 'sk-private-value', copied: true });
        expect(execCommand).toHaveBeenCalledWith('copy');
    });
});
