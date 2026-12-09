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
 *  - NWP Facebook page            (Apify, best-effort; falls back to "check manually")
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
const FB_PAGE_URL = "https://www.facebook.com/nwprogress";
// apify/facebook-posts-scraper — the REST API wants the numeric id, not the slug.
const APIFY_ACTOR_ID = "KoJrdxJCTtpon81KY";

// NWP's own transparency commitment: agendas >= 7 calendar days before a meeting.
const AGENDA_NOTICE_DAYS = 7;
// How far ahead to look for upcoming meetings.
const LOOKAHEAD_DAYS = 42;

const UA =
  "Mozilla/5.0 (compatible; campaign-tracker-watcher/1.0; +https://github.com/rabid-roo/campaign-tracker)";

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
  fbLastPostId: string | null;
  checkedAt: string | null;
};

type Signal = {
  source:
    | "meeting"
    | "agenda"
    | "notice"
    | "news"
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
  fbLastPostId: null,
  checkedAt: null,
});

function loadState(): State {
  if (!existsSync(STATE_PATH)) return emptyState();
  try {
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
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
 * Best-effort Apify scrape of the NWP public Facebook page. Returns the latest
 * post (id + url + shared link + text) and any error. Any failure degrades to
 * "check manually".
 */
async function checkFacebook(token: string): Promise<{
  error: string | null;
  post: { id: string; url: string; link: string | null; text: string | null } | null;
}> {
  try {
    // Start a run.
    const startRes = await fetch(
      `https://api.apify.com/v2/acts/${APIFY_ACTOR_ID}/runs?token=${token}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          startUrls: [{ url: FB_PAGE_URL }],
          resultsLimit: 5,
        }),
      },
    );
    if (!startRes.ok) {
      return { error: `Apify start HTTP ${startRes.status}`, post: null };
    }
    const start = (await startRes.json()) as {
      data?: { id?: string; status?: string };
    };
    const runId = start.data?.id;
    if (!runId) {
      return { error: "Apify: no run id returned", post: null };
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
      return { error: `Apify run ended as ${status}`, post: null };
    }

    const itemsRes = await fetch(
      `https://api.apify.com/v2/actor-runs/${runId}/dataset/items?token=${token}&format=json`,
    );
    const items = (await itemsRes.json()) as Array<Record<string, unknown>>;
    // Posts are not returned in chronological order — take the newest by unix
    // timestamp. postId is the dedup key; link/text make the flag actionable.
    let latest: Record<string, unknown> | null = null;
    let latestTs = 0;
    for (const it of items) {
      const ts = Number(it.timestamp ?? 0);
      if (ts > latestTs) {
        latestTs = ts;
        latest = it;
      }
    }
    const id = latest ? String(latest.postId ?? "") : "";
    if (!latest || !id) return { error: "no post id in result", post: null };
    return {
      error: null,
      post: {
        id,
        url: (typeof latest.url === "string" && latest.url) || FB_PAGE_URL,
        link: typeof latest.link === "string" && latest.link ? latest.link : null,
        text: typeof latest.text === "string" && latest.text ? latest.text : null,
      },
    };
  } catch (e) {
    return { error: String(e), post: null };
  }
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

  // 4. Facebook (best-effort).
  // Accept either env name: GitHub secret uses APIFY_API_TOKEN, local .env.local
  // may use APIFY_API_KEY.
  const apifyToken =
    process.env.APIFY_API_TOKEN || process.env.APIFY_API_KEY || "";
  if (apifyToken) {
    const fb = await checkFacebook(apifyToken);
    if (fb.error) {
      // Best-effort source: a scrape failure (e.g. credit exhausted) is logged,
      // not filed as a daily issue. Fallback C means a human checks by hand.
      console.warn("Facebook check failed —", fb.error);
    } else if (fb.post) {
      if (state.fbLastPostId && fb.post.id !== state.fbLastPostId) {
        const text = fb.post.text?.trim();
        const detail = [
          text ? text.slice(0, 200) : null,
          fb.post.link ? `links to ${fb.post.link}` : null,
        ]
          .filter(Boolean)
          .join(" — ");
        signals.push({
          source: "facebook",
          title: "New NWP Facebook post",
          url: fb.post.url,
          detail: detail || undefined,
        });
      }
      state.fbLastPostId = fb.post.id;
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

  const title = `New council-source signals — ${todayIso()}`;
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
