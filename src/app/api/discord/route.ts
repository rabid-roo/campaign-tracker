import { NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import nacl from "tweetnacl";
import { createServiceClient } from "@/lib/supabase/service";
import { canonicalUrl, canonicalHeadline } from "@/lib/canonical";

const PARTY_SLUG = "new-west-progressives";
const PUBLIC_KEY = process.env.DISCORD_PUBLIC_KEY ?? "";

function verifySignature(signature: string, timestamp: string, rawBody: string): boolean {
  if (!PUBLIC_KEY) return false;
  try {
    return nacl.sign.detached.verify(
      Buffer.from(timestamp + rawBody),
      Buffer.from(signature, "hex"),
      Buffer.from(PUBLIC_KEY, "hex"),
    );
  } catch {
    return false;
  }
}

type PendingRow = {
  id: string;
  promise: string;
  status: string;
  summary: string | null;
  evidence_url: string | null;
  evidence_source: string | null;
  dated_on: string | null;
  headline: string | null;
};

/** Live (undecided) queue, in the same order the digest lists it (seq). */
async function fetchPending(): Promise<PendingRow[]> {
  const supabase = createServiceClient();
  const { data } = await supabase
    .from("triage_pending")
    .select("*")
    .eq("decided", false)
    .order("seq", { ascending: true });
  return (data ?? []) as PendingRow[];
}

function pick(pending: PendingRow[], indices: number[] | "all"): PendingRow[] {
  if (indices === "all") return pending;
  return indices.map((i) => pending[i]).filter(Boolean);
}

/**
 * Flag possible duplicates among the live queue: two entries that share a
 * canonical URL or (for entries with a headline) a canonical headline are
 * probably the same source surfacing twice. Surfaced — not silently dropped —
 * so the human decides.
 */
function flagDuplicates(pending: PendingRow[]): Map<string, string[]> {
  const flags = new Map<string, string[]>();
  for (let i = 0; i < pending.length; i++) {
    const a = pending[i];
    for (let j = i + 1; j < pending.length; j++) {
      const b = pending[j];
      const sameUrl =
        a.evidence_url &&
        b.evidence_url &&
        canonicalUrl(a.evidence_url) === canonicalUrl(b.evidence_url);
      const sameHeadline =
        a.headline &&
        b.headline &&
        canonicalHeadline(a.headline) === canonicalHeadline(b.headline);
      if (sameUrl || sameHeadline) {
        const why = sameUrl ? "same source URL" : "same headline";
        if (!flags.has(a.id)) flags.set(a.id, []);
        if (!flags.has(b.id)) flags.set(b.id, []);
        flags.get(a.id)!.push(`possible duplicate of #${j + 1} (${why})`);
        flags.get(b.id)!.push(`possible duplicate of #${i + 1} (${why})`);
      }
    }
  }
  return flags;
}

/** Import approved entries into status_updates (the DB trigger syncs promises). */
async function approveEntries(indices: number[] | "all"): Promise<string> {
  const supabase = createServiceClient();
  const pending = await fetchPending();
  if (!pending.length) return "No pending entries to approve.";

  const selected = pick(pending, indices);

  const { data: party } = await supabase
    .from("parties")
    .select("id")
    .eq("slug", PARTY_SLUG)
    .single();
  if (!party) return "Party not found.";

  let imported = 0;
  let skipped = 0;
  for (const e of selected) {
    const { data: promise } = await supabase
      .from("promises")
      .select("id")
      .eq("party_id", party.id)
      .eq("title", e.promise)
      .maybeSingle();
    if (!promise) {
      skipped++;
      continue;
    }
    const { error } = await supabase.from("status_updates").insert({
      promise_id: promise.id,
      status: e.status,
      summary: e.summary,
      evidence_url: e.evidence_url,
      evidence_source: e.evidence_source,
      dated_on: e.dated_on,
      headline: e.headline,
    });
    if (error) {
      skipped++;
      continue;
    }
    imported++;
    await supabase.from("triage_pending").update({ decided: true, approved: true }).eq("id", e.id);
  }

  return `✅ Approved ${imported}${skipped ? ` (${skipped} skipped)` : ""} of ${selected.length} entries.`;
}

/** Dismiss entries without importing (rehash / opinion / not evidence). */
async function rejectEntries(indices: number[] | "all"): Promise<string> {
  const supabase = createServiceClient();
  const pending = await fetchPending();
  if (!pending.length) return "No pending entries to reject.";

  const selected = pick(pending, indices);
  let rejected = 0;
  for (const e of selected) {
    const { error } = await supabase
      .from("triage_pending")
      .update({ decided: true, approved: false })
      .eq("id", e.id);
    if (!error) rejected++;
  }

  return `🗑️ Rejected ${rejected} of ${selected.length} entries.`;
}

/** /expand — short summary of what each pending entry would import. */
async function expand(indices: number[] | "all"): Promise<string> {
  const pending = await fetchPending();
  if (!pending.length) return "No pending entries to approve.";
  const selected = pick(pending, indices);
  const flags = flagDuplicates(selected);
  const lines = selected.map((e, i) => {
    const dup = flags.get(e.id);
    const dupNote = dup?.length ? ` ⚠ ${dup.join("; ")}` : "";
    return `**${i + 1}.** **${e.promise}** [${e.status}]${dupNote}\n   ${e.summary ?? "(no summary)"}`;
  });
  return `📋 **${selected.length} pending** — summaries:\n\n${lines.join("\n")}`;
}

/** /source — the evidence backing each pending entry, to review before approving. */
async function source(indices: number[] | "all"): Promise<string> {
  const pending = await fetchPending();
  if (!pending.length) return "No pending entries to approve.";
  const selected = pick(pending, indices);
  const flags = flagDuplicates(selected);
  const lines = selected.map((e, i) => {
    const src = e.evidence_source ?? "unknown";
    const url = e.evidence_url ?? "(no URL)";
    const dup = flags.get(e.id);
    const dupNote = dup?.length ? ` ⚠ ${dup.join("; ")}` : "";
    return `**${i + 1}.** **${e.promise}**${dupNote}\n   ${src}\n   ${url}`;
  });
  return `🔗 **${selected.length} pending** — sources:\n\n${lines.join("\n")}`;
}

function parseIndices(value: string): number[] | "all" {
  const trimmed = value.trim();
  if (trimmed === "all") return "all";
  return trimmed
    .split(",")
    .map((s) => parseInt(s.trim(), 10) - 1)
    .filter((n) => !Number.isNaN(n) && n >= 0);
}

/** /pending — numbered list of what's still waiting, with duplicate flags. */
async function pending(): Promise<string> {
  const live = await fetchPending();
  if (!live.length) return "✅ Nothing pending — queue is empty.";
  const flags = flagDuplicates(live);
  const lines = live.map((e, i) => {
    const dup = flags.get(e.id);
    const dupNote = dup?.length ? ` ⚠ ${dup.join("; ")}` : "";
    return `**${i + 1}.** **${e.promise}** [${e.status}]${dupNote}`;
  });
  return (
    `📌 **${live.length} pending** — review with \`/expand\` (summaries), ` +
    `\`/source\` (evidence), then \`/approve all\` or \`/approve 1,3\`:\n\n${lines.join("\n")}`
  );
}

type CommandHandler = (value: string) => Promise<string>;

const HANDLERS: Record<string, CommandHandler> = {
  approve: (v) => approveEntries(parseIndices(v)),
  reject: (v) => rejectEntries(parseIndices(v)),
  expand: (v) => expand(parseIndices(v)),
  source: (v) => source(parseIndices(v)),
  pending: () => pending(),
};

export async function POST(req: Request) {
  if (!PUBLIC_KEY) {
    return NextResponse.json(
      { error: "DISCORD_PUBLIC_KEY not configured" },
      { status: 500 },
    );
  }

  const signature = req.headers.get("x-signature-ed25519") ?? "";
  const timestamp = req.headers.get("x-signature-timestamp") ?? "";
  const rawBody = await req.text();

  if (!verifySignature(signature, timestamp, rawBody)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  const interaction = JSON.parse(rawBody) as {
    type: number;
    application_id?: string;
    token?: string;
    data?: { name?: string; options?: Array<{ name: string; value?: string }> };
  };

  // PING handshake.
  if (interaction.type === 1) {
    return NextResponse.json({ type: 1 });
  }

  // Slash command — defer, do the work, then follow up (avoids Discord's 3s timeout).
  if (interaction.type === 2) {
    const name = interaction.data?.name ?? "";
    const handler = HANDLERS[name];
    const value =
      interaction.data?.options?.find((o) => o.name === "entries")?.value ?? "all";

    const applicationId = interaction.application_id;
    const token = interaction.token;

    waitUntil(
      (async () => {
        try {
          const message = handler
            ? await handler(value)
            : "Unknown command.";
          console.log(`${name} result:`, message.slice(0, 200));
          if (applicationId && token) {
            const res = await fetch(
              `https://discord.com/api/v10/webhooks/${applicationId}/${token}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ content: message.slice(0, 2000) }),
              },
            );
            console.log("follow-up status:", res.status, await res.text());
          } else {
            console.error("missing application_id/token:", applicationId, token);
          }
        } catch (e) {
          console.error(`${name} follow-up failed:`, e);
        }
      })(),
    );

    return NextResponse.json({ type: 5 }); // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
  }

  return NextResponse.json({ type: 1 });
}
