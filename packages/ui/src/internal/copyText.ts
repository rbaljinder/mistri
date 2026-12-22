/**
 * Text put on the clipboard, answering whether it was: a browser refuses on an insecure origin or a permission denied,
 * and a button that said "Copied" regardless sent the person off to paste whatever was there before.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
