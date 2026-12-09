import { readFile } from "node:fs/promises";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { PARTIES } from "../itemize/config";

try {
  process.loadEnvFile(".env.local");
} catch {
  // env vars may come from the shell instead
}

const PARTY_SLUG = "new-west-progressives";
const POSITIONS = new Set(["for", "against", "absent"]);

type Cast = { councillor: string; position: string };
type VoteLink = { promise: string; relation?: string };
type CouncilVote = {
  meeting_date?: string | null;
  meeting_name?: string | null;
  motion_title: string;
  agenda_item?: string | null;
  outcome?: string | null;
  tally?: string | null;
  source_url?: string | null;
  source_label?: string | null;
  notes?: string | null;
  casts?: Cast[];
  promises?: VoteLink[];
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolvePromiseId(
  supabase: SupabaseClient,
  partySlug: string,
  promise: string,
): Promise<string | null> {
  const { data: party } = await supabase
    .from("parties")
    .select("id")
    .eq("slug", partySlug)
    .single();
  if (!party) return null;

  if (UUID_RE.test(promise)) {
    const { data } = await supabase
      .from("promises")
      .select("id")
      .eq("id", promise)
      .eq("party_id", party.id)
      .single();
    return data?.id ?? null;
  }

  const { data: exact } = await supabase
    .from("promises")
    .select("id, title")
    .eq("party_id", party.id)
    .ilike("title", promise);
  if (exact && exact.length === 1) return exact[0].id;
  if (exact && exact.length > 1) {
    console.warn(`  multiple exact matches for "${promise}"`);
    return null;
  }

  const { data: fuzzy } = await supabase
    .from("promises")
    .select("id, title")
    .eq("party_id", party.id)
    .ilike("title", `%${promise}%`);
  if (fuzzy && fuzzy.length === 1) return fuzzy[0].id;
  if (fuzzy && fuzzy.length > 1) {
    console.warn(`  ${fuzzy.length} matches for "${promise}"`);
    return null;
  }
  return null;
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing Supabase env vars");
  const supabase = createClient(url, key);

  const validParties = new Set(PARTIES.map((p) => p.slug));
  if (!validParties.has(PARTY_SLUG)) {
    throw new Error(`Party slug "${PARTY_SLUG}" not in scripts/itemize/config.ts`);
  }

  const votes = JSON.parse(
    await readFile("data/votes/council-votes.json", "utf8"),
  ) as CouncilVote[];

  if (votes.length === 0) {
    console.log("No votes in data/votes/council-votes.json");
    return;
  }

  let inserted = 0;
  let skipped = 0;
  let failed = 0;

  for (const v of votes) {
    const label = v.motion_title;

    // Dedupe on (meeting_date, motion_title) so re-runs are safe.
    const { data: existing } = await supabase
      .from("council_votes")
      .select("id")
      .eq("motion_title", v.motion_title);
    const dup = (existing ?? []).some((row) => {
      // meeting_date equality is checked via a second fetch only when needed
      return true;
    });
    if (dup && existing && existing.length > 0) {
      // Verify the date matches before skipping (same motion could recur).
      const { data: sameDate } = await supabase
        .from("council_votes")
        .select("id")
        .eq("motion_title", v.motion_title)
        .eq("meeting_date", v.meeting_date ?? null);
      if (sameDate && sameDate.length > 0) {
        skipped++;
        continue;
      }
    }

    const { data: voteRow, error } = await supabase
      .from("council_votes")
      .insert({
        meeting_date: v.meeting_date ?? null,
        meeting_name: v.meeting_name ?? null,
        motion_title: v.motion_title,
        agenda_item: v.agenda_item ?? null,
        outcome: v.outcome ?? null,
        tally: v.tally ?? null,
        source_url: v.source_url ?? null,
        source_label: v.source_label ?? null,
        notes: v.notes ?? null,
      })
      .select("id")
      .single();
    if (error || !voteRow) {
      console.warn(`ERROR "${label}": ${error?.message ?? "no row returned"}`);
      failed++;
      continue;
    }
    const voteId = voteRow.id;

    for (const c of v.casts ?? []) {
      if (!POSITIONS.has(c.position)) {
        console.warn(`  SKIP cast "${c.councillor}" invalid position "${c.position}"`);
        continue;
      }
      const { error: castErr } = await supabase.from("council_vote_cast").insert({
        vote_id: voteId,
        councillor: c.councillor,
        position: c.position,
      });
      if (castErr) console.warn(`  cast error (${c.councillor}): ${castErr.message}`);
    }

    for (const p of v.promises ?? []) {
      const pid = await resolvePromiseId(supabase, PARTY_SLUG, p.promise);
      if (!pid) {
        console.warn(`  SKIP promise not found: "${p.promise}"`);
        continue;
      }
      const { error: linkErr } = await supabase
        .from("council_vote_promises")
        .insert({
          vote_id: voteId,
          promise_id: pid,
          relation: p.relation ?? null,
        });
      if (linkErr) console.warn(`  link error ("${p.promise}"): ${linkErr.message}`);
    }

    inserted++;
  }

  console.log(`Done: ${inserted} inserted, ${skipped} skipped, ${failed} failed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
