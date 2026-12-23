# Campaign Promise Tracker

Track election campaign promises and whether the elected government is delivering on them — with cited evidence (agendas, minutes, news) and a status timeline per promise.

## Recent changes — 2026-12-22

- **Fully-automated triage loop** — the daily watcher now feeds an LLM auto-triage step that maps signals to promises, auto-imports the safe ones, and escalates the uncertain ones for human review. See "Automation" below + `docs/watch.md`.
- **Discord review bot** — escalated entries are reviewed from Discord with slash commands: `/pending` (list the queue), `/expand` (summaries), `/source` (evidence), and `/approve all|1,3` (import). The bot flags **possible duplicates** (same source URL or headline) for manual review. See `docs/watch.md`.
- **Deterministic dedup** — a source is a "rehash" only if its canonical URL (tracking/locale params stripped) is already cited on that promise; genuinely new sources are vetted regardless of age. Cross-channel lookalikes (same story via Freshet vs Google News) are surfaced as `⚠` duplicate flags, not silently dropped.
- **More news sources** — the watcher pulls Freshet News (WordPress REST API) and Google News (`"New Westminster" when:30d`) alongside eScribe meetings/agendas, public notices, media releases, and NWP Facebook posts.

## Trackers

- **New Westminster Progressives (2026)** — municipal council + school board platform (~121 promises)
- **BC NDP (2024)** — provincial "An Action Plan for You" platform (hidden on the site — no longer in power)
- **BC Conservatives (2026)** — provincial "Stronger BC" (hidden on the site)

## How it works

1. **Scrape** platform text → `data/raw/`
2. **Itemize** into promises → `data/items/<party>.promises.json`
3. **Import** to Supabase (`npm run import`)
4. **Watch** — a daily GitHub Action scans council sources (meetings, agendas, notices, news, Facebook) and opens a `needs-triage` issue when anything is new
5. **Triage** — an LLM auto-triage step maps signals to promises, auto-imports the safe ones, and escalates the uncertain ones to a Discord review queue
6. **Surface** on the site: status badges, plan tags (e.g. "100-Day Plan"), evidence timeline, references, goals, council votes, and an "accurate?" vote.

## Stack

- **Next.js 16** (App Router, Turbopack) + TypeScript + Tailwind CSS
- **Supabase** (Postgres) — public read-only (RLS); writes via service-role key
- **Deployed on Vercel** (`campaign-tracker-jet-zeta.vercel.app`), auto-deploying from the GitHub repo

## Getting started

1. `npm install`
2. Copy `.env.local.example` → `.env.local` and fill in:
   - `NEXT_PUBLIC_SUPABASE_URL` + `NEXT_PUBLIC_SUPABASE_ANON_KEY` (public reads)
   - `SUPABASE_SERVICE_ROLE_KEY` (local writes/imports only — never commit)
3. `npm run dev`

## Data management

| Command | Purpose |
|---|---|
| `npm run itemize:newwest` | Itemize the NWP platform |
| `npm run import` | Import itemized promises to Supabase (**⚠️ destructive** — deletes + re-inserts a party's promises, cascading to `status_updates`, `votes`, `references`, and `goals`) |
| `npm run status:merge -- <file.json>` | Merge a research agent's JSON into `data/status/updates.json` |
| `npm run status:import` | Import status updates to Supabase (dedupes) |
| `npm run refs:import` | Import references from `data/references/manual.json` |
| `npm run goals:import` | Import goals |
| `npm run votes:import` | Import council votes (idempotent upsert) |
| `npm run triage` | Draft `status_updates` from open triage issues (LLM-assisted) |
| `npm run triage:dry-run` | Run triage guardrails without importing anything |
| `npm run triage:auto` | Auto-import safe entries + escalate the rest (runs in CI) |
| `npm run discord:register` | Register the Discord slash commands (`/pending`, `/expand`, `/source`, `/approve`) |
| `npx tsx scripts/tag/100-day-plan.ts` | Tag the NWP 100-day-plan promises |

## Automation

- **Code** — push to `master` → Vercel auto-deploys production.
- **Data** — push `data/status/**`, `data/references/**`, or `data/goals/**` → the `import-data` GitHub Action auto-runs the import scripts (idempotent). See `.github/workflows/import-data.yml`.
- **Watch + triage** — the `watch` GitHub Action runs daily (~9am Pacific): it scans council sources, opens a `needs-triage` issue when anything is new, then the auto-triage step maps signals to promises, imports the safe ones, escalates the uncertain ones to the Discord review queue, and commits `data/watch/` + `data/status/` back (as `campaign-tracker[bot]`). See `.github/workflows/watch.yml` + `docs/watch.md`.
- **Discord review** — escalated entries are approved from Discord with `/approve all|1,3`; `/pending` re-lists the queue, `/expand` shows summaries, `/source` shows evidence. Duplicate sources are flagged with `⚠`.
- **Migrations** — manual (SQL editor / `supabase db push`).

## Docs

- `docs/architecture.md` — the canonical data-flow / data-model / pipeline reference
- `PLAN.md` — project plan and roadmap
- `docs/status-research.md` — the repeatable status-research workflow
- `docs/watch.md` — the council-source watcher
- `CHANGELOG.md` — dated change log
- `AGENTS.md` — agent guide (scripts, gotchas)
