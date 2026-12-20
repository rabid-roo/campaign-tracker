# Campaign Promise Tracker

Track election campaign promises and whether the elected government is delivering on them — with cited evidence (agendas, minutes, news) and a status timeline per promise.

## Recent changes — 2026-12-09

- **Council-source watcher** — a GitHub Actions cron (weekdays ~9am Pacific) detects new council meetings/agendas (eScribe), public notices, media releases, and NWP Facebook posts (Apify), flags agendas posted under 7 days' notice, and opens one `needs-triage` issue per sweep. See `docs/watch.md` + `.github/workflows/watch.yml`.
- **Council votes** — `council_votes` / `council_vote_cast` / `council_vote_promises` (migrations `0012`, `0013`) record how each councillor voted on prior motions, linked to promises. Promise pages show a "Council votes" panel; an explicit `flip` flag marks genuine "voted against, now implementing" cases (distinct from consistent opposition and reverse flips).
- **Facebook auto-pull** — the watcher scrapes the public NWP Facebook page (Apify `facebook-posts-scraper`, ~$0.75/mo) and surfaces new posts with their shared link/text in the triage issue.

## Trackers

- **New Westminster Progressives (2026)** — municipal council + school board platform (~121 promises)
- **BC NDP (2024)** — provincial "An Action Plan for You" platform (hidden on the site — no longer in power)
- **BC Conservatives (2026)** — provincial "Stronger BC" (hidden on the site)

## How it works

1. **Scrape** platform text → `data/raw/`
2. **Itemize** into promises → `data/items/<party>.promises.json`
3. **Import** to Supabase (`npm run import`)
4. **Research** delivery status from agendas, minutes and news → `status:merge` (the `status:import` step auto-runs via CI on push)
5. **Surface** on the site: status badges, plan tags (e.g. "100-Day Plan"), evidence timeline, references, goals, and an "accurate?" vote.

## Stack

- **Next.js 16** (App Router, Turbopack) + TypeScript + Tailwind CSS
- **Supabase** (Postgres) — public read-only (RLS); writes via service-role key
- **Deployed on Vercel** (`campaign-tracker-jet-zeta.vercel.app`), auto-deploying from the private GitHub repo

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
| `npx tsx scripts/tag/100-day-plan.ts` | Tag the NWP 100-day-plan promises |

## Automation

- **Code** — push to `master` → Vercel auto-deploys production.
- **Data** — push `data/status/**`, `data/references/**`, or `data/goals/**` → the `import-data` GitHub Action auto-runs the import scripts (idempotent). See `.github/workflows/import-data.yml`.
- **Watch** — the `watch` GitHub Action runs weekdays (~9am Pacific) and opens a `needs-triage` issue when new council meetings, agendas, notices, news, or NWP Facebook posts appear. See `.github/workflows/watch.yml` + `docs/watch.md`.
- **Migrations** — manual (SQL editor / `supabase db push`).

## Docs

- `docs/architecture.md` — the canonical data-flow / data-model / pipeline reference
- `PLAN.md` — project plan and roadmap
- `docs/status-research.md` — the repeatable status-research workflow
- `docs/watch.md` — the council-source watcher
- `CHANGELOG.md` — dated change log
- `AGENTS.md` — agent guide (scripts, gotchas)
