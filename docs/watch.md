# Council-source watcher

A scheduled GitHub Action that detects new signals from the City of New
Westminster's public sources and opens **one `needs-triage` issue** per sweep,
so the tracker stops missing meetings, agendas, notices, news, and NWP Facebook
posts.

## Loop

```
schedule (daily ~9am Pacific)
  -> scripts/watch/check.ts
     -> diff vs data/watch/state.json
     -> write data/watch/pending.json (machine-readable)
     -> open one `needs-triage` GitHub issue (if anything new)
     -> commit + push data/watch/state.json + pending.json
```

Triage the issue with `status-research` (match each signal to a promise, then
`status:merge` + `status:import`), exactly as before.

## Sources

| Source | How detected | Machine-readable |
|---|---|---|
| Council meetings | eScribe `GetCalendarMeetings` JSON (new `ID`) | yes |
| Agendas | `HasAgenda` flips true, or agenda `DocumentId`s change | yes |
| Short-notice agendas | agenda first observed < 7 calendar days before meeting | yes (date math) |
| Public notices | HTML fingerprint diff | partial |
| Media releases | HTML fingerprint diff | partial |
| Freshet News | WordPress search results (article links, relevance-filtered) | partial |
| Google News | RSS for `"New Westminster"` (all outlets, relevance-filtered) | yes |
| NWP + Mayor Facebook | Apify `facebook-page-posts-scraper` (both pages, weighted + deduped) | partial |

## Facebook relevance filter

Facebook posts are triaged only if they look like council business: a post is
filed when it links to an **off-Facebook** URL, or its text mentions an
unambiguous governance/action word (budget, tax, motion, vote, council, agenda,
bylaw, committee, transit, housing, etc.). Photo-ops and celebrations — choir
visits, holiday food drives, "follow our new page" posts — are skipped so the
triage issue isn't noise. The word list lives in `RELEVANT_POST_RE` in
`scripts/watch/check.ts`; tune it there.

Both the NWP page and the Mayor's page (`facebook.com/100087730173616`) are
scraped, and posts are fetched from the last grab forward — a date window
(`onlyPostsNewerThan`), not a fixed count — so nothing is missed between sweeps.

## Transparency flag

NWP's own platform promise is *"publish agendas at least 7 calendar days before
each meeting."* The watcher flags any agenda first observed with fewer than 7
days' notice. Precision is bounded by the once-daily schedule; the exact agenda
PDF `CreationDate` is captured at triage time (as with the existing Nov 6
"Already broken" finding).

## Config

- **`APIFY_API_TOKEN`** (repo secret, optional) — enables Facebook auto-pull via
  the Apify free tier. Without it, the sweep emits a "check manually" Facebook
  signal instead (fallback C).
- First run **baselines**: it records the current calendar + page hashes without
  flagging, so the first scheduled run after deploy is not noisy.

## State & the F6 -> A path

- `data/watch/state.json` — what we've already seen (committed; only advances on
  a successful sweep, so a failed run can't skip or duplicate a signal).
- `data/watch/pending.json` — the latest signal batch, machine-readable so a
  future **auto-ingest** step can consume it directly (flip F6 from "human
  approves" to "fully automatic") with no rework of the detector.

## Idempotency

- The issue title is dated; before filing, the script checks for an existing
  open `needs-triage` issue with the same title and skips if found.
- State is committed after detection, so a re-run that fails midway retries the
  same day without losing or duplicating signals.
- Pushing with the built-in `GITHUB_TOKEN` does not re-trigger workflows, so the
  state commit can't loop.

## Auto-triage

`npm run triage` pulls the open `needs-triage` issues, asks **DeepSeek** to draft
a `status_updates` entry for each signal that maps to a promise, and writes the
draft to `data/research/triage-<date>.json` (gitignored). Review the draft, then:

```
npm run status:merge -- data/research/triage-<date>.json
npm run status:import
```

The LLM does the matching and a critical summary, but a human reviews before
anything is imported (the "draft + approve" gate).
