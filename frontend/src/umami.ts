// Self-hosters opt in by setting both VITE_UMAMI_URL and VITE_UMAMI_WEBSITE_ID
// at build time. Missing either one means no script is injected — no phone-home.
import { isShortText } from "./utils/trackedText";

const url = import.meta.env.VITE_UMAMI_URL;
const websiteId = import.meta.env.VITE_UMAMI_WEBSITE_ID;

// Nothing a visitor typed may land in the analytics database beyond a short
// search term; the privacy page promises it. Umami records the whole URL, and
// questions, pasted passages and quotes travel in it under many names (q, context,
// try, quote, …), so the rule is by length, not by name: any value longer than a
// search term is dropped. On /chat the text is a question however short, so only
// the params listed here stay. The fragment always goes: it can hold a
// password-reset token.
const CHAT_PARAMS_KEPT = new Set(["master", "s", "send", "lang"]);

function keepParam(isChat: boolean, name: string, value: string): boolean {
  if (name.startsWith("utm_")) return true;
  if (name === "token") return false;
  return isChat ? CHAT_PARAMS_KEPT.has(name) : isShortText(value);
}

// Only these hosts report. A copy of the built bundle carries the website id, and
// lobster-ai.net ran one (2026-04/05) that sent 142 events into fojin's stats;
// local dev (localhost) added more. Umami's data-domains stops both at the source.
export const TRACKED_DOMAINS = "fojin.app,www.fojin.app";

/** Umami sends absolute URLs today; a path must be scrubbed all the same. */
const RELATIVE_BASE = "https://fojin.app";

export function scrubTrackedUrl(raw: string): string {
  if (!raw) return raw;
  let u: URL;
  try {
    u = new URL(raw, RELATIVE_BASE);
  } catch {
    return raw;
  }
  const isChat = u.pathname.replace(/\/+$/, "") === "/chat";
  const all = [...u.searchParams];
  const kept = all.filter(([name, value]) => keepParam(isChat, name, value));
  if (kept.length === all.length && !u.hash) return raw;
  if (kept.length !== all.length) u.search = new URLSearchParams(kept).toString();
  u.hash = "";
  return raw.startsWith("/") ? u.pathname + u.search : u.toString();
}

type UmamiPayload = { url?: string; referrer?: string; [key: string]: unknown };

/** Umami's data-before-send hook (called by name on window). */
export function beforeSend(_type: string, payload: UmamiPayload): UmamiPayload {
  // Titles repeat the search query or a shared question, and on a page change the
  // old title can go out with the new URL, so the URL cannot tell which are safe.
  if (typeof payload.title === "string") payload.title = "";
  if (typeof payload.url === "string") payload.url = scrubTrackedUrl(payload.url);
  if (typeof payload.referrer === "string") payload.referrer = scrubTrackedUrl(payload.referrer);
  return payload;
}

if (url && websiteId) {
  (window as unknown as Record<string, unknown>).fojinUmamiBeforeSend = beforeSend;
  const script = document.createElement("script");
  script.defer = true;
  script.src = url;
  script.dataset.websiteId = websiteId;
  script.dataset.beforeSend = "fojinUmamiBeforeSend";
  script.dataset.domains = TRACKED_DOMAINS;
  document.head.appendChild(script);
}
