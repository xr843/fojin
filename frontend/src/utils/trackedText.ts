/**
 * What a visitor typed may enter the analytics only when it is short — a search
 * term or a dictionary word. Anything longer may be a question or something
 * personal. The privacy page (content/privacyLocales) promises this.
 */
export const FREE_TEXT_MAX_CHARS = 20;

export function isShortText(text: string): boolean {
  return Array.from(text).length <= FREE_TEXT_MAX_CHARS;
}

/** Event properties for a typed text: the text itself when short, else only its length. */
export function trackedText(key: string, text: string): Record<string, string | number> {
  const value = text.trim();
  return isShortText(value) ? { [key]: value } : { chars: Array.from(value).length };
}
