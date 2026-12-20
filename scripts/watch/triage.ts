/**
 * LLM-assisted triage.
 *
 * Pulls the open `needs-triage` issues (filed by the watcher), parses their
 * signals, and asks DeepSeek to draft a `status_updates` entry for each signal
 * that maps to a promise. Writes the draft to data/research/triage-<date>.json
 * for a human to review before `status:merge` + `status:import`.
 *
 * Usage: npm run triage
 *
 * The LLM does the matching + a critical summary; it does NOT write to the DB.
 * A human reviews the draft and ships it (the F6 "draft + approve" gate).
 */

import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env vars may come from the shell instead
}

const ROOT = process.cwd();
const RESEARCH_DIR = join(ROOT, "data", "research");
const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const PARTY_SLUG = "new-west-progressives";

type Signal = { source: string; title: string; url: string; detail?: string };
type Issue = { number: number; title: string; body: string };
type PromiseRow = { title: string; current_status: string };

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
    .select("title, current_status")
    .eq("party_id", party.id)
    .order("title");
  return (data ?? []) as PromiseRow[];
}

function fetchOpenIssues(): Issue[] {
  const out = execSync(
    "gh issue list --state open --label needs-triage --json number,title,body",
    { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
  );
  const list = JSON.parse(out) as Array<{ number: number; title: string; body: string }>;
  return list;
}

/** Parse `- **Title** — detail\n  url` lines out of an issue body. */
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
      i++; // skip the URL line
    }
  }
  return signals;
}

async function callDeepSeek(prompt: string): Promise<unknown> {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("DEEPSEEK_API_KEY not set");
  const res = await fetch(DEEPSEEK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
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
  if (!res.ok) {
    throw new Error(`DeepSeek HTTP ${res.status}: ${await res.text()}`);
  }
  const j = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = j.choices?.[0]?.message?.content ?? "";
  return JSON.parse(content);
}

async function main() {
  const issues = fetchOpenIssues();
  if (issues.length === 0) {
    console.log("No open needs-triage issues.");
    return;
  }

  const promises = await fetchPromises();
  const signals = issues.flatMap((iss) => parseSignals(iss.body));
  if (signals.length === 0) {
    console.log("No signals parsed from the open issues.");
    return;
  }

  const promiseList = promises
    .map((p) => `- ${p.title} [${p.current_status}]`)
    .join("\n");
  const signalList = signals
    .map(
      (s, i) =>
        `${i + 1}. [${s.source}] ${s.title}${s.detail ? ` — ${s.detail}` : ""}\n   ${s.url}`,
    )
    .join("\n");

  const today = new Date().toISOString().slice(0, 10);
  const prompt = `Today's date is ${today}.\n\n` +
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
    `Wrap the result as {"entries": [...]}. Omit signals that map to no promise.`;

  console.log(
    `Triaging ${signals.length} signals against ${promises.length} promises…`,
  );
  const result = (await callDeepSeek(prompt)) as { entries?: unknown[] };
  const entries = (Array.isArray(result.entries) ? result.entries : [])
    .filter((e) => Boolean(e && (e as { promise?: string }).promise))
    .map((e) => ({
      ...(e as Record<string, unknown>),
      dated_on: (e as { dated_on?: string }).dated_on ?? today,
    }));

  mkdirSync(RESEARCH_DIR, { recursive: true });
  const outPath = join(RESEARCH_DIR, `triage-${today}.json`);
  writeFileSync(outPath, JSON.stringify(entries, null, 2) + "\n", "utf8");

  console.log(`\n${entries.length} draft entries written to ${outPath}`);
  console.log("Review, then: npm run status:merge -- <file> && npm run status:import");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
