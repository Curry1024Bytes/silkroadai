/**
 * Copy text with a legacy fallback for browsers that do not expose the
 * Clipboard API or deny it (for example, in a non-secure context).
 */
export async function copyText(text: string): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to execCommand for browsers that deny clipboard access.
        }
    }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '0';
        ta.style.left = '0';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
    } catch {
        return false;
    }
}

/**
 * Start Clipboard API writing synchronously in the user-click handler, then
 * resolve its promised Blob after an async value (such as a fetched API key)
 * arrives. This preserves transient user activation in Safari and similar
 * browsers. Older APIs fall back to copyText after the value is available.
 */
export async function copyTextWithAsyncValue(
    loadText: () => Promise<string | null>,
): Promise<{ text: string | null; copied: boolean }> {
    let resolveClipboardBlob: ((blob: Blob) => void) | undefined;
    let rejectClipboardBlob: ((reason?: unknown) => void) | undefined;
    const clipboardBlob = new Promise<Blob>((resolve, reject) => {
        resolveClipboardBlob = resolve;
        rejectClipboardBlob = reject;
    });

    let clipboardWrite: Promise<void> | undefined;
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
            const item = new ClipboardItem({ 'text/plain': clipboardBlob });
            clipboardWrite = navigator.clipboard.write([item]);
            // Prevent a fast permission rejection from becoming unhandled while
            // the async value is still being fetched.
            void clipboardWrite.catch(() => undefined);
        }
    } catch {
        // ClipboardItem promise support varies; use copyText once the value loads.
    }

    let text: string | null;
    try {
        text = await loadText();
    } catch (error) {
        rejectClipboardBlob?.(error);
        await clipboardWrite?.catch(() => undefined);
        throw error;
    }

    if (text === null) {
        rejectClipboardBlob?.(new Error('No text available to copy'));
        await clipboardWrite?.catch(() => undefined);
        return { text: null, copied: false };
    }

    if (clipboardWrite && resolveClipboardBlob) {
        resolveClipboardBlob(new Blob([text], { type: 'text/plain' }));
        try {
            await clipboardWrite;
            return { text, copied: true };
        } catch {
            // Fall back below when Clipboard API is unavailable or denied.
        }
    }

    return { text, copied: await copyText(text) };
}
