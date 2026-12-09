# Architecture & Data Flow

Canonical reference for how the Campaign Promise Tracker moves data from source to
site. Supplements the README (quickstart) and `PLAN.md` (plan/roadmap); the visual
system lives in `DESIGN.md`.

## Overview

A read-only Next.js site (App Router) backed by Supabase (Postgres). The public site
reads through the anon key; **every write** goes through scripts using the service-role
key (never in the browser, never committed). Four things move data:

1. **Platform ingestion** — a party's platform text → itemized promises.
2. **Status research** — council/news evidence → per-promise status + a dated timeline.
3. **Council votes** — prior council roll-calls, linked to promises (hypocrisy tracking).
4. **Source watching** — a cron detects new meetings/agendas/notices/news/Facebook posts
   and files them for triage, which feeds #2.

## Flow

```mermaid
flowchart LR
    subgraph Ingestion
        A[scrape raw text] --> B[itemize] --> C[import]
    end
    subgraph Research
        D[watch cron] --> E[needs-triage issue] --> F[research agent]
        F --> G["status:merge"] --> H[updates.json] --> I["status:import"]
    end
    subgraph Votes
        J[votes seed] --> K["votes:import"]
    end
    C --> S[(Supabase)]
    I --> S
    K --> S
    S --> W[Next.js site]
```

## Data model (Supabase)

| Table | Purpose | Key columns |
|---|---|---|
| `parties` | one tracker per party | `slug`, `election`, `year`, `hidden` |
| `categories` | shared taxonomy | `slug`, `sort_order` |
| `promises` | the itemized findings | `title`, `current_status`, `tag`, `champion`, `reviewed_on`, `source_type` |
| `status_updates` | evidence timeline (audit trail) | `status`, `summary`, `evidence_url`, `evidence_source`, `dated_on` |
| `references` | cited sources per promise | `label`, `url`, `source_type`, `page`, `note` |
| `goals` | measurable targets | `label`, `target_value`, `current_value`, `status` |
| `votes` | anonymous "accurate?" marks | `voter_id`, `vote` (±1) |
| `council_votes` | a council motion/vote | `motion_title`, `meeting_date`, `outcome`, `tally`, `source_url` |
| `council_vote_cast` | how each member voted | `councillor`, `position` (`for`/`against`/`absent`) |
| `council_vote_promises` | vote ↔ promise link | `relation`, `flip` |

Notable columns and their rules:

- **`promises.current_status`** mirrors the latest `status_updates` row. A DB trigger
  syncs it **on INSERT only** — editing an existing `status_updates` row does not
  re-sync, so update `current_status` manually in that case.
- **`promises.reviewed_on`** = the last examination date, stamped by the same trigger
  (`greatest(reviewed_on, created_at::date)`). Drives the home page's "latest
  examination" and the examined count.
- **`promises.tag`** = optional plan label (e.g. `100-Day Plan`); **`champion`** = the
  councillor(s) leading the promise (comma-separated).
- **`council_vote_promises.flip`** = an *explicit, auditable* "voted against, now
  implementing" marker. It distinguishes genuine flips (voted against funding X, now
  promises X) from consistent opposition (voted against joining X, now cancels X) and
  reverse flips (supported a plan, then defunded it). Set in the seed, not inferred
  from a bare "against" vote.
- **`votes` is write-locked to the service-role key** (migration `0008`); the anon key
  can only `select`. The `/api/vote` route applies a per-instance in-memory rate limit.
- RLS is **public read-only** everywhere; migrations are manual (SQL editor /
  `supabase db push`).

### Status enum

`not_started` · `in_progress` · `partially_complete` · `completed` · `cancelled`

`in_progress` = action actually began (motion passed / staff directed); `not_started`
= untouched.

## Pipelines

### 1. Platform ingestion

```
scrape → data/raw/<party>.txt → itemize → data/items/<party>.promises.json → npm run import
```

- `npm run itemize:newwest` (DeepSeek-assisted; always human-reviewed).
- `npm run import` is **destructive** — deletes + re-inserts a party's promises,
  cascading to `status_updates`, `votes`, `references`, `goals`, and (now)
  `council_vote_promises`. Never use it for one-off edits.

### 2. Status research

```
research agent → JSON → npm run status:merge -- <file> → data/status/updates.json
  → npm run status:import (or push → import-data CI)
```

- The agent has **no DB access**; it returns JSON in the status-research schema.
- `status:merge` dedupes by `party + promise + status + summary`.
- See `docs/status-research.md` and `.opencode/skills/status-research/`.

### 3. Council votes

```
data/votes/council-votes.json → npm run votes:import (idempotent upsert)
```

- `votes:import` find-or-creates each vote (by `meeting_date` + `motion_title`),
  upserts casts and promise links — so re-running reconciles `relation` and `flip`
  without deleting anything.
- Source research lives in `docs/nwp-prior-council-votes.md`.

### 4. Source watching

```
watch.yml cron (weekdays ~9am Pacific)
  → scripts/watch/check.ts
     → diff sources against data/watch/state.json
     → write data/watch/pending.json
     → open one needs-triage GitHub issue (if anything new)
     → commit state back
```

Sources: eScribe meetings/agendas (JSON API), public-notices + media-releases pages
(`<main>` fingerprint), NWP Facebook (Apify), plus a **transparency flag** for any
agenda first observed under 7 days before its meeting. Facebook failures log a warning
(fallback: human checks manually). See `docs/watch.md`.

## Automation

- **`import-data.yml`** — on push to `data/status/**`, `data/references/**`,
  `data/goals/**` → runs `status:import` + `refs:import` + `goals:import` (idempotent).
- **`watch.yml`** — weekday cron + `workflow_dispatch`; runs the watcher, commits
  `data/watch/` state back with the built-in `GITHUB_TOKEN`.
- **Code deploy** — push to `master` → Vercel auto-deploys production.

## Conventions & gotchas

- `references.source_type` is free text (scripts insert `archive`, `backup`, `other`);
  `promises.source_type` is a strict enum (`platform|pdf|web|news`).
- `data/status/updates.json` may carry a UTF-8 BOM — the merge/import scripts strip it.
- Hidden parties (`hidden = true`) are filtered from the public site and 404 on direct
  `/promise/<id>` URLs.
- Evidence discipline: only mark a status when there's a linkable source; keep
  `evidence_url` / `evidence_source` / `dated_on` populated.
- Party slugs: `new-west-progressives` (active), `bc-ndp` (hidden), `bc-conservatives`
  (hidden). Defined in `scripts/itemize/config.ts`.
