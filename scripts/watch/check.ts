/**
 * Council-source watcher.
 *
 * Detects new signals from the City of New Westminster's public sources and,
 * when anything is new, opens ONE `needs-triage` GitHub issue. Designed to run
 * on a schedule in GitHub Actions (see .github/workflows/watch.yml), but also
 * runnable locally: `npx tsx scripts/watch/check.ts` (no GITHUB_TOKEN -> skips
 * issue creation and only prints / updates state).
 *
 * Sources:
 *  - Council meetings + agendas   (eScribe JSON endpoint)
 *  - Public notices page          (HTML fingerprint)
 *  - Media releases page          (HTML fingerprint)
 *  - NWP + Mayor Facebook pages   (Apify, best-effort; falls back to "check manually")
 *
 * Transparency check: NWP's own platform promise is to publish agendas at least
 * 7 calendar days before a meeting. When an agenda is first observed fewer than
 * 7 days before its meeting, we emit a `transparency` signal. (We can only be as
 * precise as our once-daily polling; the exact PDF CreationDate is captured at
 * triage time, as with the existing Nov 6 "Already broken" finding.)
 *
 * State (what we've already seen) lives in data/watch/state.json; the latest
 * batch of new signals is mirrored to data/watch/pending.json so a future
 * auto-ingest step can consume it without a human in the loop (the F6->A path).
 *
 * First run baselines: it records the current calendar and page hashes without
 * flagging anything, so the first scheduled run after deploy is not noisy.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env vars may come from the shell instead
}

const ROOT = process.cwd();
const DATA_DIR = join(ROOT, "data", "watch");
const STATE_PATH = join(DATA_DIR, "state.json");
const PENDING_PATH = join(DATA_DIR, "pending.json");

const ESCRIBE_CALENDAR =
  "https://pub-newwestcity.escribemeetings.com/MeetingsCalendarView.aspx/GetCalendarMeetings";
const NOTICES_URL =
  "https://www.newwestcity.ca/city-hall/council-meetings-materials/public-notices";
const NEWS_URL = "https://www.newwestcity.ca/city-hall/news/media-releases";
const FRESHET_SEARCH = "https://www.freshetnews.ca/?s=new+westminster";
// Freshet also exposes the WordPress REST API, which returns clean dates + real
// titles (the search page returns relevance-sorted results with no dates).
const FRESHET_API =
  "https://www.freshetnews.ca/wp-json/wp/v2/posts?search=new+westminster";
// How far back (in days) to FETCH news candidates. This is a fetch bound, not a
// dedup rule: the deterministic "have we already cited this source?" check lives
// in triage.ts (against references + status_updates), and the watcher's own
// seen-set (state.freshetUrls / state.gnewsUrls) remembers every URL in this
// window so a rehash is never re-filed. Generous enough to span a few missed
// sweeps without resurrecting months-old stories.
const NEWS_WINDOW_DAYS = 30;
const GNEWS_RSS =
  `https://news.google.com/rss/search?q=%22New%20Westminster%22%20when%3A${NEWS_WINDOW_DAYS}d&hl=en-CA&gl=CA&ceid=CA:en`;
// Facebook pages the watcher scrapes. Official mayor's-office updates moved to a
// separate "Mayor of New Westminster" page in Dec 2026, so both are watched.
const FB_PAGE_URLS = [
  "https://www.facebook.com/nwprogress",
  // NW Mayor Daniel Fontaine — official mayor's-office page (updates moved here
  // from the NWP page in Dec 2026).
  "https://www.facebook.com/100087730173616",
];
// apify/facebook-posts-scraper — the REST API wants the numeric id, not the slug.
const APIFY_ACTOR_ID = "KoJrdxJCTtpon81KY";

// NWP's own transparency commitment: agendas >= 7 calendar days before a meeting.
const AGENDA_NOTICE_DAYS = 7;
// How far ahead to look for upcoming meetings.
const LOOKAHEAD_DAYS = 42;

const UA =
  "Mozilla/5.0 (compatible; campaign-tracker-watcher/1.0; +https://github.com/rabid-roo/campaign-tracker)";

// Weighted relevance scoring for Facebook posts. A post is filed when its score
// is positive; the score also ranks signals (higher = stronger council signal),
// surfaced as a [strong] / [activity] label in the triage issue.
const POST_WEIGHTS: Array<{ re: RegExp; w: number }> = [
  // Concrete decisions / actions.
  { re: /\b(approve|approved|pass|passed|adopt|adopted|motion|vote|voted|voting|unanimous|budget|bylaw|agenda|directed|funding|fund|allocat|levy|surtax|tax|freeze|hiring|hired|amendment|grant)\b/i, w: 8 },
  // Substantive topic words.
  { re: /\b(council|committee|task force|transit|housing|police|fire|zoning|development|develop|construction|road|safety|enforcement|parking|heritage|downtown|waterfront|pier|infrastructure|consultant|reserve|deficit|spending|scenario|recreation|sport|field|arena|library|school|childcare|public hearing|town hall|open house)\b/i, w: 4 },
  // Activity / engagement (weak evidence — meetings, announcements).
  { re: /\b(meeting|met|review|report|announce|announcement|update|appoint|workshop|collaborat)\b/i, w: 2 },
  // Fluff / photo-ops (negative).
  { re: /\b(christmas|holiday|celebrat|festive|food drive|donate|choir|sang|wonderful|nostalgia|look back|blast from the past|new page|follow|goodies|season|greetings)\b/i, w: -10 },
];

function scorePost(post: { text: string | null; link: string | null }): number {
  let score = 0;
  // An off-Facebook link usually points at a real source (budget, news, etc.).
  if (post.link && !/facebook\.com|fb\.com|fb\.watch/i.test(post.link)) score += 12;
  const text = post.text?.trim() ?? "";
  for (const { re, w } of POST_WEIGHTS) if (re.test(text)) score += w;
  return score;
}

function isRelevantPost(post: { text: string | null; link: string | null }): boolean {
  return scorePost(post) > 0;
}

// --- Facebook post dedup ----------------------------------------------------
// The Mayor's page reposts the NWP page's announcements (often with small wording
// tweaks like "Fontaine's … he" -> "my … I"), so near-identical posts collapse
// into one signal.

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "was", "were", "have", "has",
  "been", "from", "their", "they", "you", "your", "our", "out", "are", "but",
  "not", "all", "its", "his", "her", "about", "into", "over", "after", "before",
  "more", "most", "some", "such", "than", "then", "there", "these", "those",
  "what", "when", "where", "which", "who", "will", "would", "can", "could",
  "should", "may", "might", "also", "just", "very", "much", "now", "them",
  "being", "been", "did", "does", "doing", "my", "he", "she", "it", "we",
  "me", "him", "us", "a", "an", "to", "of", "in", "on",
]);

function normalizedPostText(text: string | null): string {
  return (text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function postWordSet(text: string): Set<string> {
  return new Set(text.split(" ").filter((w) => w.length > 2 && !STOPWORDS.has(w)));
}

/** Jaccard similarity of two posts' stopword-stripped word sets (0..1). */
function postSimilarity(a: string, b: string): number {
  const sa = postWordSet(a);
  const sb = postWordSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let common = 0;
  for (const w of sa) if (sb.has(w)) common++;
  return common / (sa.size + sb.size - common);
}

function isDuplicatePost(
  a: { text: string | null; link: string | null },
  b: { text: string | null; link: string | null },
): boolean {
  if (a.link && b.link && a.link === b.link) return true;
  const ta = normalizedPostText(a.text);
  const tb = normalizedPostText(b.text);
  return Boolean(ta && tb && postSimilarity(ta, tb) >= 0.6);
}

function dedupePosts<T extends { text: string | null; link: string | null }>(
  posts: T[],
): T[] {
  const kept: T[] = [];
  for (const p of posts) {
    if (kept.some((k) => isDuplicatePost(p, k))) continue;
    kept.push(p);
  }
  return kept;
}

type MeetingState = {
  name: string;
  date: string; // YYYY-MM-DD
  hasAgenda: boolean;
  agendaDocIds: number[];
  firstSeen: string; // YYYY-MM-DD
};

type State = {
  meetings: Record<string, MeetingState>;
  noticeHash: string;
  newsHash: string;
  freshetUrls: string[];
  gnewsUrls: string[];
  fbLastPostTime: number | null;
  checkedAt: string | null;
};

type Signal = {
  source:
    | "meeting"
    | "agenda"
    | "notice"
    | "news"
    | "freshet"
    | "gnews"
    | "facebook"
    | "transparency";
  title: string;
  url: string;
  detail?: string;
};

type EscribeMeeting = {
  id: string;
  name: string;
  date: string; // YYYY-MM-DD
  hasAgenda: boolean;
  agendaDocIds: number[];
};

const emptyState = (): State => ({
  meetings: {},
  noticeHash: "",
  newsHash: "",
  freshetUrls: [],
  gnewsUrls: [],
  fbLastPostTime: null,
  checkedAt: null,
});

function loadState(): State {
  if (!existsSync(STATE_PATH)) return emptyState();
  try {
    // Merge with defaults so a newly added state field doesn't break old files.
    return {
      ...emptyState(),
      ...(JSON.parse(readFileSync(STATE_PATH, "utf8")) as State),
    };
  } catch {
    return emptyState();
  }
}

function saveState(s: State): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2) + "\n", "utf8");
}

function savePending(signals: Signal[]): void {
  mkdirSync(DATA_DIR, { recursive: true });
  const payload = {
    sweepDate: todayIso(),
    signals,
  };
  writeFileSync(PENDING_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function toIso(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Parse eScribe's "YYYY/MM/DD HH:mm:ss" into "YYYY-MM-DD". */
function parseEscribeDate(s: string): string {
  const datePart = s.split(" ")[0];
  const [y, m, d] = datePart.split("/");
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

function hashText(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Whole days from today (midnight UTC) until the given ISO date. */
function daysUntil(iso: string): number {
  const today = new Date(todayIso() + "T00:00:00Z");
  const target = new Date(iso + "T00:00:00Z");
  return Math.round((target.getTime() - today.getTime()) / 86_400_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

/** Fingerprint only the page's <main> content. The shared site nav is stable,
 *  but the <head>/<footer>/<script> regions carry timestamps and tokens that
 *  would otherwise false-positive on every sweep. */
function pageFingerprint(html: string): string {
  const main = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] ?? html;
  return main
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchEscribeMeetings(): Promise<EscribeMeeting[]> {
  const start = todayIso();
  const endDate = new Date();
  endDate.setDate(endDate.getDate() + LOOKAHEAD_DAYS);
  const end = toIso(endDate);

  const res = await fetch(ESCRIBE_CALENDAR, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": UA,
    },
    body: JSON.stringify({
      calendarStartDate: start,
      calendarEndDate: end,
    }),
  });
  if (!res.ok) throw new Error(`eScribe -> HTTP ${res.status}`);
  const payload = (await res.json()) as { d: unknown };
  const list = payload.d;
  if (!Array.isArray(list)) throw new Error("eScribe: unexpected response shape");

  return list
    .filter(
      (m): m is Record<string, unknown> => m && typeof m === "object",
    )
    .map((m) => {
      const id = String(m.ID ?? "");
      const date = parseEscribeDate(String(m.StartDate ?? ""));
      const links = Array.isArray(m.MeetingDocumentLink)
        ? m.MeetingDocumentLink
        : [];
      const agendaDocIds = (links as Array<Record<string, unknown>>)
        .map((l) => {
          const u = String(l.Url ?? "");
          const match = u.match(/DocumentId=(\d+)/);
          return match ? Number(match[1]) : 0;
        })
        .filter((n) => n > 0)
        .sort((a, b) => a - b);
      return {
        id,
        name: String(m.MeetingName ?? "Council Meeting"),
        date,
        hasAgenda: Boolean(m.HasAgenda),
        agendaDocIds,
      };
    })
    .filter((m) => m.id && m.date);
}

/**
 * Best-effort Apify scrape of the NWP public Facebook page. Returns the recent
 * posts (id + url + shared link + text + timestamp) and any error. Any failure
 * degrades to "check manually".
 */
async function checkFacebook(
  token: string,
  since: string,
): Promise<{
  error: string | null;
  posts: Array<{
    id: string;
    url: string;
    link: string | null;
    text: string | null;
    timestamp: number;
  }>;
}> {
  try {
    // Start a run.
    const startRes = await fetch(
      `https://api.apify.com/v2/acts/${APIFY_ACTOR_ID}/runs?token=${token}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          startUrls: FB_PAGE_URLS.map((url) => ({ url })),
          onlyPostsNewerThan: since,
        }),
      },
    );
    if (!startRes.ok) {
      return { error: `Apify start HTTP ${startRes.status}`, posts: [] };
    }
    const start = (await startRes.json()) as {
      data?: { id?: string; status?: string };
    };
    const runId = start.data?.id;
    if (!runId) {
      return { error: "Apify: no run id returned", posts: [] };
    }

    // Poll for completion (bounded).
    let status = start.data?.status ?? "READY";
    for (let i = 0; i < 30; i++) {
      const pollRes = await fetch(
        `https://api.apify.com/v2/actor-runs/${runId}?token=${token}`,
      );
      const poll = (await pollRes.json()) as {
        data?: { status?: string };
      };
      status = poll.data?.status ?? status;
      if (status === "SUCCEEDED" || status === "FAILED" || status === "ABORTED") {
        break;
      }
      await sleep(5000);
    }
    if (status !== "SUCCEEDED") {
      return { error: `Apify run ended as ${status}`, posts: [] };
    }

    const itemsRes = await fetch(
      `https://api.apify.com/v2/actor-runs/${runId}/dataset/items?token=${token}&format=json`,
    );
    const items = (await itemsRes.json()) as Array<Record<string, unknown>>;
    const posts = items
      .map((it) => {
        const id = String(it.postId ?? "");
        const timestamp = Number(it.timestamp ?? 0);
        return {
          id,
          timestamp,
          url: (typeof it.url === "string" && it.url) || FB_PAGE_URLS[0],
          link: typeof it.link === "string" && it.link ? it.link : null,
          text: typeof it.text === "string" && it.text ? it.text : null,
        };
      })
      .filter((p) => p.id && p.timestamp > 0);
    return { error: null, posts };
  } catch (e) {
    return { error: String(e), posts: [] };
  }
}

/** Freshet News is the primary independent coverage of New West council. */
const FRESHET_NAV =
  /freshetnews\.ca\/(category|tag|author|page|about|contact|news|arts|sports|real-estate|election|opinion|photos|subscribe|support-us|print-edition|search|candidates|advertise)\//i;

// Council/politics relevance for news headlines (Freshet + Google News). Drops
// crime, traffic and lifestyle stories that don't touch a tracked promise.
const NEWS_RELEVANT_RE =
  /\b(council|budget|tax|levy|surtax|bylaw|transit|cycling|bike|pedestrian|housing|zoning|development|recreation|sport|heritage|waterfront|pier|motion|vote|approve|committee|infrastructure|school district|school board|classroom|childcare|land acknowledgement|caucus|mayor|city hall|consultation|engagement|policy|grant|funding|utility|rate|service change|platform|election|strategy|workshop|public hearing|town hall|proposal|amendment)\b/i;

function isRelevantNews(title: string): boolean {
  return NEWS_RELEVANT_RE.test(title);
}

function slugToTitle(url: string): string {
  const slug = url.split("/").filter(Boolean).pop() ?? "";
  const words = slug.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

async function fetchFreshetArticles(): Promise<
  Array<{ url: string; title: string; date: string }>
> {
  // Prefer the REST API: it returns a real `date` per post so we can cut off at
  // the window and drop stale matches. Fall back to the HTML search page if the
  // API is unavailable (then we can't date-filter, so we only take the newest).
  try {
    const after = new Date(
      Date.now() - NEWS_WINDOW_DAYS * 86_400_000,
    ).toISOString();
    const apiUrl = `${FRESHET_API}&after=${encodeURIComponent(after)}&per_page=30&_fields=link,date,title`;
    const res = await fetch(apiUrl, { headers: { "User-Agent": UA } });
    if (res.ok) {
      const posts = (await res.json()) as Array<{
        link?: string;
        date?: string;
        title?: { rendered?: string };
      }>;
      const articles: Array<{ url: string; title: string; date: string }> = [];
      for (const p of posts) {
        const url = (p.link ?? "").replace(/\/$/, "");
        if (!url || FRESHET_NAV.test(url)) continue;
        const title = p.title?.rendered ?? slugToTitle(url);
        articles.push({ url, title, date: p.date ?? "" });
      }
      if (articles.length) return articles;
    }
  } catch {
    // fall through to the HTML scraper
  }

  const html = await fetchText(FRESHET_SEARCH);
  const hrefs = [
    ...html.matchAll(
      /<a[^>]+href="(https:\/\/www\.freshetnews\.ca\/[^"?#]+)"[^>]*>/gi,
    ),
  ];
  const seen = new Set<string>();
  const articles: Array<{ url: string; title: string; date: string }> = [];
  for (const m of hrefs) {
    const url = m[1].replace(/\/$/, "");
    if (FRESHET_NAV.test(url) || seen.has(url)) continue;
    seen.add(url);
    const slug = url.split("/").filter(Boolean).pop() ?? "";
    if (slug.length < 20) continue; // skip short / nav slugs
    articles.push({ url, title: slugToTitle(url), date: "" });
  }
  return articles;
}

/** Google News RSS — broad coverage across every outlet (CBC, Global, CTV, …). */
async function fetchGoogleNews(): Promise<
  Array<{ title: string; url: string; source: string; date: string }>
> {
  const xml = await fetchText(GNEWS_RSS);
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
  const cutoff = Date.now() - NEWS_WINDOW_DAYS * 86_400_000;
  const articles: Array<{ title: string; url: string; source: string; date: string }> = [];
  for (const m of items) {
    const b = m[1];
    const raw = b.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "";
    const link = b.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? "";
    const source = b.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1] ?? "";
    const pubDate = b.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] ?? "";
    if (!raw || !link) continue;
    // Drop stories older than the window (Google's default RSS is relevance-sorted
    // and can return months-old items).
    const t = Date.parse(pubDate);
    if (pubDate && !Number.isNaN(t) && t < cutoff) continue;
    // Google News titles are "Headline - Source"; split off the trailing source.
    const idx = raw.lastIndexOf(" - ");
    const title = idx > 0 ? raw.slice(0, idx) : raw;
    articles.push({ title, url: link, source, date: pubDate });
  }
  return articles;
}

function buildIssueBody(signals: Signal[]): string {
  const bySource = new Map<Signal["source"], Signal[]>();
  for (const s of signals) {
    const arr = bySource.get(s.source) ?? [];
    arr.push(s);
    bySource.set(s.source, arr);
  }

  const lines: string[] = [];
  lines.push("# New council-source signals");
  lines.push("");
  lines.push(
    "Auto-detected by the council-source watcher. Triage with `status-research`:",
  );
  lines.push("match each signal to a promise, then run `status:merge` + `status:import`.",
  );
  lines.push("");

  const section = (heading: string, src: Signal["source"]) => {
    const items = bySource.get(src);
    if (!items?.length) return;
    lines.push(`## ${heading}`);
    lines.push("");
    for (const it of items) {
      lines.push(`- **${it.title}**${it.detail ? ` — ${it.detail}` : ""}`);
      lines.push(`  ${it.url}`);
    }
    lines.push("");
  };

  section("Meetings", "meeting");
  section("Agendas", "agenda");
  section("Transparency (short-notice agendas)", "transparency");
  section("Public notices", "notice");
  section("News releases", "news");
  section("Freshet News", "freshet");
  section("Google News", "gnews");
  section("Facebook (NWP)", "facebook");

  lines.push("---");
  lines.push(`_Sweep: ${todayIso()}_`);
  return lines.join("\n");
}

async function createIssue(
  title: string,
  body: string,
): Promise<boolean> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return false; // local run — skip

  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": "campaign-tracker-watcher",
  };

  // Dedupe: if an open needs-triage issue with this exact title already exists
  // (e.g. a previous run created it but state failed to commit), don't duplicate.
  const listRes = await fetch(
    `https://api.github.com/repos/${repo}/issues?state=open&labels=needs-triage&per_page=100`,
    { headers },
  );
  if (listRes.ok) {
    const issues = (await listRes.json()) as Array<{ title?: string }>;
    if (issues.some((i) => i.title === title)) return true; // already filed
  }

  const createRes = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title, body, labels: ["needs-triage"] }),
  });
  return createRes.ok;
}

async function main(): Promise<void> {
  const state = loadState();
  const isBaseline = Object.keys(state.meetings).length === 0;
  const signals: Signal[] = [];

  // 1. Meetings + agendas + transparency.
  const meetings = await fetchEscribeMeetings();
  const seenIds = new Set<string>();
  for (const m of meetings) {
    seenIds.add(m.id);
    const existing = state.meetings[m.id];

    if (!existing) {
      if (!isBaseline) {
        signals.push({
          source: "meeting",
          title: `${m.name} — ${m.date}`,
          url: `https://pub-newwestcity.escribemeetings.com/Meeting.aspx?Agenda=Agenda&Id=${m.id}&lang=English`,
          detail: m.hasAgenda ? "agenda already posted" : "no agenda yet",
        });
        if (m.hasAgenda && daysUntil(m.date) < AGENDA_NOTICE_DAYS) {
          signals.push({
            source: "transparency",
            title: `${m.name} — ${m.date}`,
            url: `https://pub-newwestcity.escribemeetings.com/Meeting.aspx?Agenda=Agenda&Id=${m.id}&lang=English`,
            detail: `agenda posted with < ${AGENDA_NOTICE_DAYS} calendar days' notice`,
          });
        }
      }
      state.meetings[m.id] = {
        name: m.name,
        date: m.date,
        hasAgenda: m.hasAgenda,
        agendaDocIds: m.agendaDocIds,
        firstSeen: todayIso(),
      };
      continue;
    }

    // Known meeting: agenda newly appeared?
    if (!existing.hasAgenda && m.hasAgenda) {
      signals.push({
        source: "agenda",
        title: `${m.name} — ${m.date}`,
        url: `https://pub-newwestcity.escribemeetings.com/Meeting.aspx?Agenda=Agenda&Id=${m.id}&lang=English`,
        detail: "agenda posted",
      });
      if (daysUntil(m.date) < AGENDA_NOTICE_DAYS) {
        signals.push({
          source: "transparency",
          title: `${m.name} — ${m.date}`,
          url: `https://pub-newwestcity.escribemeetings.com/Meeting.aspx?Agenda=Agenda&Id=${m.id}&lang=English`,
          detail: `agenda posted with < ${AGENDA_NOTICE_DAYS} calendar days' notice`,
        });
      }
    } else if (
      existing.hasAgenda &&
      m.hasAgenda &&
      JSON.stringify(existing.agendaDocIds) !== JSON.stringify(m.agendaDocIds)
    ) {
      signals.push({
        source: "agenda",
        title: `${m.name} — ${m.date}`,
        url: `https://pub-newwestcity.escribemeetings.com/Meeting.aspx?Agenda=Agenda&Id=${m.id}&lang=English`,
        detail: "agenda updated",
      });
    }

    existing.name = m.name;
    existing.date = m.date;
    existing.hasAgenda = m.hasAgenda;
    existing.agendaDocIds = m.agendaDocIds;
  }

  // Prune meetings no longer in the upcoming window (keeps state bounded).
  for (const id of Object.keys(state.meetings)) {
    if (!seenIds.has(id)) delete state.meetings[id];
  }

  // 2. Public notices.
  try {
    const html = await fetchText(NOTICES_URL);
    const newHash = hashText(pageFingerprint(html));
    if (state.noticeHash && newHash !== state.noticeHash) {
      signals.push({
        source: "notice",
        title: "Public notices page changed",
        url: NOTICES_URL,
      });
    }
    state.noticeHash = newHash;
  } catch (e) {
    console.warn("notices check failed:", String(e));
  }

  // 3. Media releases.
  try {
    const html = await fetchText(NEWS_URL);
    const newHash = hashText(pageFingerprint(html));
    if (state.newsHash && newHash !== state.newsHash) {
      signals.push({
        source: "news",
        title: "Media releases page changed",
        url: NEWS_URL,
      });
    }
    state.newsHash = newHash;
  } catch (e) {
    console.warn("news check failed:", String(e));
  }

  // 3b. Freshet News — independent council coverage.
  try {
    const articles = await fetchFreshetArticles();
    const seen = new Set(state.freshetUrls);
    for (const a of articles) {
      if (seen.has(a.url) || !isRelevantNews(a.title)) continue;
      signals.push({ source: "freshet", title: a.title, url: a.url });
    }
    state.freshetUrls = articles.map((a) => a.url);
  } catch (e) {
    console.warn("freshet check failed:", String(e));
  }

  // 3c. Google News — broad coverage across all outlets.
  try {
    const articles = await fetchGoogleNews();
    const seen = new Set(state.gnewsUrls);
    for (const a of articles) {
      if (seen.has(a.url) || !isRelevantNews(a.title)) continue;
      signals.push({
        source: "gnews",
        title: a.title,
        url: a.url,
        detail: a.source || undefined,
      });
    }
    state.gnewsUrls = articles.map((a) => a.url);
  } catch (e) {
    console.warn("google news check failed:", String(e));
  }

  // 4. Facebook (best-effort).
  // Accept either env name: GitHub secret uses APIFY_API_TOKEN, local .env.local
  // may use APIFY_API_KEY.
  const apifyToken =
    process.env.APIFY_API_TOKEN || process.env.APIFY_API_KEY || "";
  if (apifyToken) {
    // Fetch posts newer than the last grab, with a small overlap buffer so we
    // don't miss anything at the boundary (the `timestamp > lastSeen` check
    // below dedupes). First run grabs the last 7 days.
    const since = state.fbLastPostTime
      ? new Date((state.fbLastPostTime - 3600) * 1000).toISOString()
      : "7 days";
    const fb = await checkFacebook(apifyToken, since);
    if (fb.error) {
      // Best-effort source: a scrape failure (e.g. credit exhausted) is logged,
      // not filed as a daily issue. Fallback C means a human checks by hand.
      console.warn("Facebook check failed —", fb.error);
    } else {
      const lastSeen = state.fbLastPostTime ?? 0;
      const maxTime = fb.posts.reduce(
        (m, p) => Math.max(m, p.timestamp),
        lastSeen,
      );
      // Posts newer than the last sweep, newest first, filtered for relevance.
      const fresh = fb.posts
        .filter((p) => p.timestamp > lastSeen)
        .sort((a, b) => b.timestamp - a.timestamp);
      // Collapse near-identical posts (the Mayor's page reposts the NWP page's
      // announcements) before flagging.
      const relevant = dedupePosts(fresh.filter((p) => isRelevantPost(p))).sort(
        (a, b) => scorePost(b) - scorePost(a),
      );
      for (const p of relevant) {
        const text = p.text?.trim();
        const detail = [
          text ? text.slice(0, 200) : null,
          p.link ? `links to ${p.link}` : null,
        ]
          .filter(Boolean)
          .join(" — ");
        const label = scorePost(p) >= 15 ? "[strong] " : "[activity] ";
        signals.push({
          source: "facebook",
          title: "New NWP Facebook post",
          url: p.url,
          detail: (label + (detail ?? "")).trim() || undefined,
        });
      }
      state.fbLastPostTime = maxTime;
    }
  } else {
    // No token: skip Facebook rather than re-filing a "check manually" signal
    // every sweep. Fallback C means a human adds Facebook signals by hand.
    console.warn("Facebook not checked — APIFY_API_TOKEN not set");
  }

  state.checkedAt = todayIso();
  savePending(signals);
  saveState(state);

  if (signals.length === 0) {
    console.log("No new signals.");
    return;
  }

  // Include the time so two sweeps on the same day (e.g. a manual dispatch on
  // top of the scheduled run) don't collide on the issue title and drop one's
  // signals.
  const title = `New council-source signals — ${todayIso()} ${new Date()
    .toISOString()
    .slice(11, 16)}Z`;
  console.log(`\n${signals.length} new signal(s):\n`);
  for (const s of signals) {
    console.log(`  [${s.source}] ${s.title}`);
  }

  const filed = await createIssue(title, buildIssueBody(signals));
  console.log(filed ? `\nIssue filed: ${title}` : "\n(no issue filed — local run)");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
