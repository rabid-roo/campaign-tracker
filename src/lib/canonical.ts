/**
 * Canonicalization helpers for "have we already cited this source?" dedup.
 * Shared by the triage script (scripts/watch/triage.ts, run via tsx) and the
 * Discord bot route (src/app/api/discord/route.ts, bundled by Next.js).
 *
 * All functions are pure, side-effect-free, and never throw on bad input.
 */

/**
 * Tracking / locale / cluster params that don't identify the content. Stripped
 * so the same source reaching us with (e.g.) a different Google News `oc` or
 * `hl`/`gl`/`ceid` value still collides as the same source.
 */
const TRACKING_PARAMS =
  /^(utm_\w+|fbclid|gclid|dclid|msclkid|oc|hl|gl|ceid|ref|source|campaign|_ga|ga_\w+)$/i;

/**
 * Canonical form of a source URL.
 *
 *   - strips tracking / locale / cluster params
 *   - drops the fragment
 *   - lowercases the host and strips a leading `www.`
 *   - strips a trailing slash on the path
 *   - sorts remaining query params (order is not semantic)
 *
 * Google News RSS links cannot be resolved to the publisher via HTTP (they 302
 * to a JS interstitial), so we canonicalize the wrapper URL itself — its base
 * `news.google.com/rss/articles/<id>` id is stable per article.
 */
export function canonicalUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw.trim();
  }
  for (const k of [...u.searchParams.keys()]) {
    if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
  }
  u.searchParams.sort();
  u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  u.pathname = u.pathname.replace(/\/+$/, "") || "/";
  return u.toString();
}

/** Common HTML entities, decoded before headline normalization. */
const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&#39;": "'",
  "&quot;": '"',
  "&lt;": "<",
  "&gt;": ">",
  "&nbsp;": " ",
};

/**
 * Canonical form of an article headline, for fuzzy "is this the same story?"
 * matching across channels (Freshet-direct vs Google News wrapper). Aggressive
 * but deterministic: lowercase, decode common entities, strip diacritics and
 * punctuation, collapse whitespace. "New Westminster to scrap some bike lanes"
 * and "New westminster — to scrap (some) bike lanes!" collapse to the same key.
 */
export function canonicalHeadline(raw: string): string {
  let s = raw.toLowerCase();
  for (const [ent, ch] of Object.entries(HTML_ENTITIES)) {
    s = s.split(ent).join(ch);
  }
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip diacritics
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
