import "server-only";

import { cache } from "react";
import { createClient } from "@/lib/supabase/client";

export type Party = {
  id: string;
  name: string;
  slug: string;
  election: string;
  year: number;
  description: string | null;
  hidden: boolean;
};

export type Category = {
  id: string;
  name: string;
  slug: string;
  sort_order: number;
};

export type PromiseRow = {
  id: string;
  party_id: string;
  category_id: string | null;
  title: string;
  description: string | null;
  original_quote: string | null;
  source_url: string | null;
  source_type: string;
  current_status: string;
  status_summary: string | null;
  metric: string | null;
  metric_source: string | null;
  tag: string | null;
  reviewed_on: string | null;
  champion: string | null;
};

export type StatusUpdate = {
  id: string;
  promise_id: string;
  status: string;
  summary: string | null;
  evidence_url: string | null;
  evidence_source: string | null;
  dated_on: string | null;
  created_at: string;
};

export const getParties = cache(async (): Promise<Party[]> => {
  const supabase = createClient();
  const { data, error } = await supabase
    .from("parties")
    .select("id, name, slug, election, year, description, hidden")
    .eq("hidden", false)
    .order("year", { ascending: true });
  if (error) throw error;
  return data as Party[];
});

export const getPartyBySlug = cache(
  async (slug: string): Promise<Party | null> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("parties")
      .select("id, name, slug, election, year, description, hidden")
      .eq("slug", slug)
      .eq("hidden", false)
      .single();
    if (error) return null;
    return data as Party;
  },
);

export const getCategories = cache(async (): Promise<Category[]> => {
  const supabase = createClient();
  const { data, error } = await supabase
    .from("categories")
    .select("id, name, slug, sort_order")
    .order("sort_order", { ascending: true });
  if (error) throw error;
  return data as Category[];
});

export const getPromisesByParty = cache(
  async (partyId: string): Promise<PromiseRow[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("promises")
      .select("*")
      .eq("party_id", partyId)
      .order("title", { ascending: true });
    if (error) throw error;
    return data as PromiseRow[];
  },
);

export const getStatusCountsByParty = cache(
  async (partyId: string): Promise<Record<string, number>> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("promises")
      .select("current_status")
      .eq("party_id", partyId);
    if (error) throw error;
    const counts: Record<string, number> = {};
    for (const row of data) {
      counts[row.current_status] = (counts[row.current_status] ?? 0) + 1;
    }
    return counts;
  },
);

export type TrackerSummary = {
  total: number;
  counts: Record<string, number>;
  examined: number;
  latestReviewedOn: string | null;
};

/** One pass over promises: status totals, examined count, latest review date. */
export const getTrackerSummaries = cache(
  async (): Promise<Record<string, TrackerSummary>> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("promises")
      .select("party_id, current_status, reviewed_on");
    if (error) throw error;
    const map: Record<string, TrackerSummary> = {};
    for (const row of data) {
      const summary = (map[row.party_id] ??= {
        total: 0,
        counts: {},
        examined: 0,
        latestReviewedOn: null,
      });
      summary.total += 1;
      // Only examined promises earn a status stamp; unexamined records must
      // never read as "not started" in the totals (see the Earned Verdict Rule).
      if (row.reviewed_on) {
        summary.examined += 1;
        summary.counts[row.current_status] =
          (summary.counts[row.current_status] ?? 0) + 1;
        if (
          !summary.latestReviewedOn ||
          row.reviewed_on > summary.latestReviewedOn
        ) {
          summary.latestReviewedOn = row.reviewed_on;
        }
      }
    }
    return map;
  },
);

export type PromiseDetail = {
  promise: PromiseRow;
  party: Party;
  category: Category | null;
  updates: StatusUpdate[];
};

export const getPromiseById = cache(
  async (id: string): Promise<PromiseDetail | null> => {
    const supabase = createClient();
    const { data: promise, error } = await supabase
      .from("promises")
      .select("*")
      .eq("id", id)
      .single();
    if (error || !promise) return null;

    const { data: party } = await supabase
      .from("parties")
      .select("id, name, slug, election, year, description, hidden")
      .eq("id", promise.party_id)
      .eq("hidden", false)
      .single();
    if (!party) return null;

    let category: Category | null = null;
    if (promise.category_id) {
      const { data: cat } = await supabase
        .from("categories")
        .select("id, name, slug, sort_order")
        .eq("id", promise.category_id)
        .single();
      category = (cat as Category) ?? null;
    }

    const { data: updates } = await supabase
      .from("status_updates")
      .select("*")
      .eq("promise_id", id)
      .order("dated_on", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false });

    return {
      promise: promise as PromiseRow,
      party: party as Party,
      category,
      updates: (updates as StatusUpdate[]) ?? [],
    };
  },
);

export const getVoteScore = cache(
  async (promiseId: string): Promise<number> => {
    const supabase = createClient();
    const { data, error } = await supabase.rpc("get_vote_score", {
      p_id: promiseId,
    });
    if (error) return 0;
    return typeof data === "number" ? data : 0;
  },
);

export type Reference = {
  id: string;
  promise_id: string;
  label: string;
  url: string | null;
  source_type: string;
  page: string | null;
  note: string | null;
  sort_order: number;
};

export const getReferences = cache(
  async (promiseId: string): Promise<Reference[]> => {
    const supabase = createClient();
    const { data, error } = await supabase
      .from("references")
      .select("*")
      .eq("promise_id", promiseId)
      .order("sort_order", { ascending: true });
    if (error) return [];
    return (data as Reference[]) ?? [];
  },
);

export type Goal = {
  id: string;
  promise_id: string;
  label: string;
  target: string | null;
  unit: string | null;
  target_value: number | null;
  current_value: number | null;
  status: string;
  source_url: string | null;
  sort_order: number;
};

export const getGoals = cache(async (promiseId: string): Promise<Goal[]> => {
  const supabase = createClient();
  const { data, error } = await supabase
    .from("goals")
    .select("*")
    .eq("promise_id", promiseId)
    .order("sort_order", { ascending: true });
  if (error) return [];
  return (data as Goal[]) ?? [];
});

export type CouncilVote = {
  id: string;
  meeting_date: string | null;
  meeting_name: string | null;
  motion_title: string;
  agenda_item: string | null;
  outcome: string | null;
  tally: string | null;
  source_url: string | null;
  source_label: string | null;
  notes: string | null;
  relation: string | null;
  flip: boolean;
  casts: { councillor: string; position: string }[];
};

export const getCouncilVotesForPromise = cache(
  async (promiseId: string): Promise<CouncilVote[]> => {
    const supabase = createClient();
    const { data: links, error } = await supabase
      .from("council_vote_promises")
      .select("vote_id, relation, flip")
      .eq("promise_id", promiseId);
    if (error || !links?.length) return [];

    const voteIds = links.map((l) => l.vote_id as string);
    const [votesRes, castsRes] = await Promise.all([
      supabase
        .from("council_votes")
        .select(
          "id, meeting_date, meeting_name, motion_title, agenda_item, outcome, tally, source_url, source_label, notes",
        )
        .in("id", voteIds),
      supabase
        .from("council_vote_cast")
        .select("vote_id, councillor, position")
        .in("vote_id", voteIds),
    ]);
    if (votesRes.error) return [];

    const votes = (votesRes.data ?? []) as Array<
      Omit<CouncilVote, "relation" | "flip" | "casts">
    >;
    const casts = (castsRes.data ?? []) as Array<{
      vote_id: string;
      councillor: string;
      position: string;
    }>;
    const linkByVote = new Map<
      string,
      { relation: string | null; flip: boolean }
    >(
      links.map((l) => [
        l.vote_id as string,
        { relation: (l.relation as string) ?? null, flip: Boolean(l.flip) },
      ]),
    );

    return votes
      .map((v) => ({
        ...v,
        relation: linkByVote.get(v.id)?.relation ?? null,
        flip: linkByVote.get(v.id)?.flip ?? false,
        casts: casts
          .filter((c) => c.vote_id === v.id)
          .map((c) => ({ councillor: c.councillor, position: c.position })),
      }))
      .sort((a, b) =>
        (b.meeting_date ?? "").localeCompare(a.meeting_date ?? ""),
      );
  },
);
