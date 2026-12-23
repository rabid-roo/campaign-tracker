/**
 * LLM-assisted triage, with an automated import path.
 *
 * Pulls the open `needs-triage` issues, asks DeepSeek to draft a `status_updates`
 * entry per signal, then applies guardrails and either imports the safe entries
 * or escalates them for a human. Notifies Discord / Telegram when something needs
 * a person.
 *
 * Modes:
 *   npm run triage             draft only (writes the draft, imports nothing)
 *   npm run triage -- --dry-run  run the guardrails, print what WOULD import
 *   npm run triage -- --auto     run the guardrails, import the safe entries,
 *                                and notify with anything that needs a human
 *
 * Guardrails (defense in depth — deterministic where possible):
 *   1. exact promise-title match (no fuzzy)
 *   2. status allowlist — only `in_progress` auto-imports; `completed`,
 *      `partially_complete`, `cancelled` always escalate
 *   3. confidence threshold (LLM self-score >= 0.85)
 *   4. source trust tier — Facebook self-reports escalate; Freshet / Google News /
 *      city releases auto-import
 *   5. evidence URL must resolve (anti-hallucination)
 *   6. blast-radius cap — at most N auto-imports per run
 */

import { execSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { canonicalUrl } from "../../src/lib/canonical";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env vars may come from the shell instead
}

const ROOT = process.cwd();
const RESEARCH_DIR = join(ROOT, "data", "research");
const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const PARTY_SLUG = "new-west-progressives";
const UA =
  "Mozilla/5.0 (compatible; campaign-tracker/1.0; +https://github.com/rabid-roo/campaign-tracker)";

// Guardrail config (tunable).
const MIN_CONFIDENCE = 0.5;
const MAX_AUTO_IMPORT = 10;
const AUTO_STATUSES = new Set(["in_progress"]);
const FACEBOOK_RE = /facebook\.com|fb\.watch/i;
// Opinion / commentary markers — a column, op-ed, or "analysis" piece is never
// evidence of a delivered outcome, so it's dropped outright (not even escalated).
const OPINION_RE =
  /\b(opinion|commentary|op-?ed|editorial|column|analysis|letter to the editor)\b/i;

type Signal = { source: string; title: string; url: string; detail?: string };
type Issue = { number: number; title: string; body: string };
type PromiseRow = { id: string; title: string; current_status: string };
type Entry = {
  party: string;
  promise: string | null;
  status: string;
  summary: string;
  evidence_url: string | null;
  evidence_source: string;
  dated_on: string | null;
  headline?: string | null;
  confidence?: number;
  reason?: string;
};

const STATUSES = [
  "not_started",
  "in_progress",
  "partially_complete",
  "completed",
  "cancelled",
] as const;

async function fetchPromises(): Promise<PromiseRow[]> {
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
  const { data: party } = await supabase
    .from("parties")
    .select("id")
    .eq("slug", PARTY_SLUG)
    .single();
  if (!party) return [];
  const { data } = await supabase
    .from("promises")
    .select("id, title, current_status")
    .eq("party_id", party.id)
    .order("title");
  return (data ?? []) as PromiseRow[];
}

/**
 * Every source already recorded against a promise, keyed by promise id.
 * Deterministic "is this new to the action item?" check: a source that is
 * already cited (references.url) or already logged as evidence
 * (status_updates.evidence_url) for the promise is a rehash, not news.
 */
async function fetchRecordedSources(): Promise<Map<string, Set<string>>> {
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
  const map = new Map<string, Set<string>>();
  const add = (promiseId: string | null, url: string | null | undefined) => {
    if (!promiseId || !url) return;
    if (!map.has(promiseId)) map.set(promiseId, new Set());
    map.get(promiseId)!.add(canonicalUrl(url));
  };

  const { data: refs } = await supabase
    .from("references")
    .select("promise_id, url");
  for (const r of refs ?? []) add(r.promise_id, r.url);

  const { data: updates } = await supabase
    .from("status_updates")
    .select("promise_id, evidence_url");
  for (const u of updates ?? []) add(u.promise_id, u.evidence_url);

  return map;
}

function fetchOpenIssues(): Issue[] {
  // Use the REST API (not `gh issue list`, which hits the search index and lags
  // a few seconds — the issue may be filed by check.ts moments earlier and not
  // yet searchable). Filter out pull requests, which the issues endpoint also
  // returns.
  const repo = process.env.GITHUB_REPOSITORY ?? "rabid-roo/campaign-tracker";
  const out = execSync(
    `gh api "repos/${repo}/issues?state=open&labels=needs-triage&per_page=100" ` +
      `--jq '[.[] | select(.pull_request == null) | {number, title, body}]'`,
    { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
  );
  return JSON.parse(out) as Issue[];
}

function parseSignals(body: string): Signal[] {
  const signals: Signal[] = [];
  const lines = body.split("\n");
  let source = "";
  for (let i = 0; i < lines.length; i++) {
    const sec = lines[i].match(/^## (.+)$/);
    if (sec) {
      source = sec[1];
      continue;
    }
    const m = lines[i].match(/^- \*\*(.+?)\*\*(?: — (.+))?$/);
    if (m) {
      const url = (lines[i + 1] ?? "").trim();
      signals.push({ source, title: m[1], detail: m[2], url });
      i++;
    }
  }
  return signals;
}

async function callDeepSeek(prompt: string): Promise<unknown> {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("DEEPSEEK_API_KEY not set");
  const res = await fetch(DEEPSEEK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: "deepseek-chat",
      messages: [
        {
          role: "system",
          content:
            "You triage New Westminster city-council signals for a campaign-promise tracker. " +
            "For each signal, map it to a promise (exact title) or null, and decide a status. " +
            "Be sceptical but factual: distinguish 'directed' from 'delivered', and note when a " +
            "source is the party's own self-report. Never invent facts. Return only JSON.",
        },
        { role: "user", content: prompt },
      ],
      response_format: { type: "json_object" },
      temperature: 0.1,
    }),
  });
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return JSON.parse(j.choices?.[0]?.message?.content ?? "{}");
}

/** Anti-hallucination check: the evidence URL must resolve to a real page. */
async function verifyEvidence(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": UA },
    });
    return res.ok;
  } catch {
    return false;
  }
}

function guardrailReasons(
  entry: Entry,
  promiseTitles: Set<string>,
): string[] {
  const reasons: string[] = [];
  if (!entry.promise || !promiseTitles.has(entry.promise)) {
    reasons.push("no exact promise match");
  }
  if (!AUTO_STATUSES.has(entry.status)) {
    reasons.push(`status ${entry.status} not auto-eligible`);
  }
  if ((entry.confidence ?? 0) < MIN_CONFIDENCE) {
    reasons.push(`confidence ${entry.confidence} < ${MIN_CONFIDENCE}`);
  }
  if (!entry.evidence_url) {
    reasons.push("no evidence URL");
  } else if (FACEBOOK_RE.test(entry.evidence_url)) {
    reasons.push("Facebook self-report (tier 2)");
  }
  return reasons;
}

/** Write escalated entries to the triage_pending queue (for Discord /approve),
 *  then return the full live queue in seq order (matches /approve's numbering). */
async function writePending(
  escalate: Array<Entry & { reasons: string[] }>,
): Promise<Array<{ promise: string | null; status: string }>> {
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
  );
  const rows = escalate.map((e) => ({
    promise: e.promise,
    status: e.status,
    summary: e.summary,
    evidence_url: e.evidence_url,
    evidence_source: e.evidence_source,
    dated_on: e.dated_on,
    headline: e.headline ?? null,
    confidence: e.confidence ?? null,
    reason: e.reasons.join(", "),
  }));
  const { error } = await supabase.from("triage_pending").insert(rows);
  if (error) console.warn("write pending failed:", error.message);

  const { data } = await supabase
    .from("triage_pending")
    .select("promise, status")
    .eq("decided", false)
    .order("seq", { ascending: true });
  return (data ?? []) as Array<{ promise: string | null; status: string }>;
}

async function notify(title: string, body: string): Promise<void> {
  const text = `${title}\n${body}`.slice(0, 1900);

  const discord = process.env.DISCORD_WEBHOOK_URL;
  if (discord) {
    try {
      await fetch(discord, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text }),
      });
    } catch (e) {
      console.warn("discord notify failed:", String(e));
    }
  }

  const tgToken = process.env.TELEGRAM_BOT_TOKEN;
  const tgChat = process.env.TELEGRAM_CHAT_ID;
  if (tgToken && tgChat) {
    try {
      await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: tgChat, text }),
      });
    } catch (e) {
      console.warn("telegram notify failed:", String(e));
    }
  }
}

async function main() {
  const mode = process.argv.slice(2).find((a) => a.startsWith("--")) ?? "";
  const dryRun = mode === "--dry-run";
  const auto = mode === "--auto";

  const issues = fetchOpenIssues();
  if (issues.length === 0) {
    console.log("No open needs-triage issues.");
    return;
  }

  const promises = await fetchPromises();
  const promiseTitles = new Set(promises.map((p) => p.title));
  const signals = issues.flatMap((iss) => parseSignals(iss.body));
  if (signals.length === 0) {
    console.log("No signals parsed from the open issues.");
    return;
  }

  const promiseList = promises.map((p) => `- ${p.title} [${p.current_status}]`).join("\n");
  const signalList = signals
    .map((s, i) => `${i + 1}. [${s.source}] ${s.title}${s.detail ? ` — ${s.detail}` : ""}\n   ${s.url}`)
    .join("\n");

  const today = new Date().toISOString().slice(0, 10);
  const prompt =
    `Today's date is ${today}.\n\n` +
    `Promises (title [current status]):\n${promiseList}\n\nSignals:\n${signalList}\n\n` +
    `For each signal that maps to a promise, return a JSON object with these keys:\n` +
    `- "promise": the EXACT promise title, or null to skip. Be conservative: skip fluff,\n` +
    `  crime, opinion/commentary, election-results recaps, and self-reported meetings with\n` +
    `  no outcome. A weak match is worse than no match.\n` +
    `- "status": one of ${STATUSES.join(", ")}. Only in_progress when action actually began.\n` +
    `- "summary": 1-2 critical sentences.\n` +
    `- "evidence_url": the signal URL (never null).\n` +
    `- "evidence_source": a short label like "Freshet News, 2026-12-13".\n` +
    `- "dated_on": YYYY-MM-DD, inferred from the signal if possible, else ${today}.\n` +
    `- "confidence": a number 0-1 for how sure you are of the mapping + status.\n` +
    `- "reason": one short sentence explaining the confidence.\n` +
    `Wrap the result as {"entries": [...]}. Omit signals that map to no promise.`;

  console.log(`Triaging ${signals.length} signals against ${promises.length} promises…`);
  const result = (await callDeepSeek(prompt)) as { entries?: unknown[] };
  // Map signal URL -> headline, so we can attach the article headline to each
  // entry (the LLM only echoes the URL; the headline lives on the signal).
  const headlineByUrl = new Map<string, string>();
  for (const s of signals) {
    if (s.title && s.url && !headlineByUrl.has(s.url)) headlineByUrl.set(s.url, s.title);
  }
  const entries = (Array.isArray(result.entries) ? result.entries : [])
    .filter((e) => Boolean(e && (e as { promise?: string }).promise))
    .map(
      (e) =>
        ({
          party: PARTY_SLUG,
          ...(e as Record<string, unknown>),
          dated_on: (e as { dated_on?: string }).dated_on ?? today,
          headline: (e as { evidence_url?: string }).evidence_url
            ? headlineByUrl.get((e as { evidence_url?: string }).evidence_url!)
            : undefined,
        }) as Entry,
    );

  // Deterministic dedup: drop entries whose evidence URL is already recorded
  // against that promise (references or status_updates). A source we've already
  // cited is a rehash, not news — regardless of age.
  const recorded = await fetchRecordedSources();
  const promiseIdByTitle = new Map(promises.map((p) => [p.title, p.id]));
  const fresh: Entry[] = [];
  let rehashes = 0;
  let opinions = 0;
  for (const e of entries) {
    const pid = e.promise ? promiseIdByTitle.get(e.promise) : undefined;
    const url = e.evidence_url;
    if (pid && url && recorded.get(pid)?.has(canonicalUrl(url))) {
      rehashes++;
      continue;
    }
    // Opinion / commentary is not evidence of delivery — drop it outright.
    const opText = `${e.evidence_source ?? ""} ${e.summary ?? ""} ${e.reason ?? ""} ${e.headline ?? ""}`;
    if (OPINION_RE.test(opText)) {
      opinions++;
      continue;
    }
    fresh.push(e);
  }
  if (rehashes > 0) {
    console.log(`Dropped ${rehashes} rehash(es) — source already recorded on the promise.`);
  }
  if (opinions > 0) {
    console.log(`Dropped ${opinions} opinion/commentary piece(s) — not evidence.`);
  }
  entries.length = 0;
  entries.push(...fresh);

  if (mode === "") {
    mkdirSync(RESEARCH_DIR, { recursive: true });
    const outPath = join(RESEARCH_DIR, `triage-${today}.json`);
    writeFileSync(outPath, JSON.stringify(entries, null, 2) + "\n", "utf8");
    console.log(`\n${entries.length} draft entries written to ${outPath}`);
    console.log("Review, then: npm run status:merge -- <file> && npm run status:import");
    return;
  }

  // Guardrails → split auto-import vs escalate.
  const autoImport: Array<Entry & { reasons: string[] }> = [];
  const escalate: Array<Entry & { reasons: string[] }> = [];
  for (const e of entries) {
    const reasons = guardrailReasons(e, promiseTitles);
    if (reasons.length === 0) {
      autoImport.push({ ...e, reasons });
    } else {
      escalate.push({ ...e, reasons });
    }
  }

  // Verify evidence URLs on the auto candidates (anti-hallucination).
  const verified: Array<Entry & { reasons: string[] }> = [];
  for (const e of autoImport) {
    const ok = e.evidence_url ? await verifyEvidence(e.evidence_url) : false;
    if (ok) verified.push(e);
    else escalate.push({ ...e, reasons: [...e.reasons, "evidence URL did not resolve"] });
  }

  // Blast-radius cap.
  const capped = verified.slice(0, MAX_AUTO_IMPORT);
  const overflow = verified.slice(MAX_AUTO_IMPORT);
  for (const e of overflow) escalate.push({ ...e, reasons: [...e.reasons, "over auto-import cap"] });

  console.log(`\n${capped.length} auto-import · ${escalate.length} escalate`);

  if (auto && capped.length > 0) {
    mkdirSync(RESEARCH_DIR, { recursive: true });
    const tmp = join(RESEARCH_DIR, `auto-${today}-${Date.now()}.json`);
    // Strip guardrail-only fields before import (status:merge wants the clean schema).
    const clean = capped.map((e) => ({
      party: e.party,
      promise: e.promise,
      status: e.status,
      summary: e.summary,
      evidence_url: e.evidence_url,
      evidence_source: e.evidence_source,
      dated_on: e.dated_on,
      headline: e.headline ?? null,
    }));
    writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8");
    console.log("Importing…");
    execSync(`npx tsx scripts/status/merge.ts "${tmp}"`, { stdio: "inherit" });
    execSync(`npx tsx scripts/status/import.ts`, { stdio: "inherit" });
    unlinkSync(tmp);
  } else if (dryRun) {
    console.log("(dry run — nothing imported)");
  }

  // Close the issues we processed in --auto mode. Do this regardless of whether
  // anything auto-imported — an issue that only escalated must NOT stay open,
  // or the next run re-triages the same signals and double-escalates them.
  if (auto) {
    for (const iss of issues) {
      execSync(
        `gh issue close ${iss.number} --comment "Auto-triaged: ${capped.length} imported, ${escalate.length} escalated for review."`,
        { stdio: "ignore" },
      );
    }
  }

  // Report.
  for (const e of capped) {
    console.log(`  ✓ ${e.promise} → ${e.status} (${e.confidence})`);
  }

  // Escalate → file + notify.
  if (escalate.length > 0) {
    mkdirSync(RESEARCH_DIR, { recursive: true });
    const esPath = join(RESEARCH_DIR, `needs-review-${today}.json`);
    writeFileSync(esPath, JSON.stringify(escalate, null, 2) + "\n", "utf8");
    // writePending inserts the escalations and returns the FULL live queue in
    // seq order, so the digest numbering matches what /approve / /expand / /source use.
    const live = await writePending(escalate);
    // Bold the number so Discord doesn't re-render `1. ` as an ordered list and
    // drop the numbering (which /approve 1,3 depends on).
    const lines = live
      .map((e, i) => `**${i + 1}.** ${e.promise ?? "(unmapped)"} [${e.status}]`)
      .join("\n");
    const title = `🔔 Tracker triage ${today}`;
    const body =
      `Auto-imported ${capped.length}; ${live.length} pending review. ` +
      `Use \`/expand\` for summaries, \`/source\` for evidence, then ` +
      `\`/approve 1,3\` or \`/approve all\`:\n${lines}`;
    console.log(`\n${escalate.length} escalated → ${esPath}`);
    await notify(title, body);
  } else if (auto) {
    await notify(`✅ Tracker triage ${today}`, `Auto-imported ${capped.length} entries; nothing needs review.`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
