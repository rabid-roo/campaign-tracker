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
| Freshet News | WordPress REST API (30-day window, dated) | partial |
| Google News | RSS for `"New Westminster" when:30d` (all outlets, relevance-filtered) | yes |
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

`scripts/watch/triage.ts` pulls the open `needs-triage` issues, asks **DeepSeek**
to draft a `status_updates` entry per signal, then applies guardrails and either
imports the safe entries or escalates them.

```
npm run triage           draft only — writes data/research/triage-<date>.json
npm run triage:dry-run   run the guardrails, print what WOULD import (imports nothing)
npm run triage:auto      import the safe entries + notify with anything that needs review
```

**Guardrails** (in `scripts/watch/triage.ts`, all tunable constants):

1. exact promise-title match (no fuzzy)
2. status allowlist — only `in_progress` auto-imports; `completed` /
   `partially_complete` / `cancelled` always escalate
3. confidence ≥ `MIN_CONFIDENCE` (0.5) — the LLM self-scores each mapping
4. source trust tier — Facebook self-reports escalate; Freshet / Google News /
   city releases auto-import
5. the `evidence_url` must resolve (anti-hallucination)
6. blast-radius cap (`MAX_AUTO_IMPORT`, 10)

**Deterministic dedup** — the "is this new to the action item?" rule, not a
date window. An entry is dropped as a rehash when its canonical `evidence_url` is
already recorded against that promise in `references.url` or
`status_updates.evidence_url`. A source we've already cited is a rehash no
matter how old the article is; a genuinely new source is vetted no matter its
age. This runs in triage before the import/escalate split, so rehashes never
reach the notification channel.

URL comparison uses `canonicalUrl()` (`src/lib/canonical.ts`), which strips
tracking / locale / cluster params, the fragment, `www.`, a trailing slash, and
sorts remaining params. Note: Google News RSS links can't be resolved to the
publisher over HTTP (they 302 to a JS interstitial), so cross-channel duplicates
(Freshet-direct vs the same story via Google News) are **not** merged by URL —
they're flagged as a possible duplicate in the Discord bot via `canonicalHeadline`
(see above), and left for a human to confirm.

Escalated entries land in `data/research/needs-review-<date>.json`, are written to
the `triage_pending` Supabase table, and are sent to the configured notification
channel.

**Notifications** — set one (or both) in `.env.local`:

- **Discord** — create a webhook (Server Settings → Integrations → Webhooks) and
  set `DISCORD_WEBHOOK_URL=<url>`.
- **Telegram** — create a bot via `@BotFather`, then set `TELEGRAM_BOT_TOKEN` and
  `TELEGRAM_CHAT_ID` (your chat id).

When `triage:auto` runs and anything needs review, it posts the auto-imported +
escalated summary to those channels. Reversibility: every import is a
`status_updates` row with source + date, and the import is idempotent, so a wrong
entry is one manual delete.

### Discord slash-command review

The escalations are also reviewable in Discord through the bot (see
`src/app/api/discord/route.ts`). Register once with `npm run discord:register`,
then use:

- `/expand [all|1,3]` — short summary of what each pending entry would import
- `/source [all|1,3]` — the evidence source + URL behind each pending entry
- `/pending` — numbered list of what's still waiting, with duplicate flags
- `/approve [all|1,3]` — import the selected entries (marks them decided)
- `/reject [all|1,3]` — dismiss entries without importing (rehash / opinion / not evidence)

The digest numbers entries 1..N in `seq` order, matching these commands exactly.
`/approve` defaults to `all`; review with `/expand`/`/source` first.

**Possible-duplicate flags** — `/expand` and `/source` mark entries that look
like the same source surfacing twice (`⚠ possible duplicate of #N`), by canonical
URL or canonical headline. These are surfaced, never auto-dropped, so a human
decides. Headlines are stored on `status_updates` / `triage_pending` (migration
`0016`) so the comparison works across channels going forward.

### Duplicate detection

The "is this new?" rule compares **canonical** forms (`src/lib/canonical.ts`):

- `canonicalUrl` — strips tracking / locale params (`utm_*`, Google News
  `oc`/`hl`/`gl`/`ceid`, …), fragment, `www.`, trailing slash; sorts params.
- `canonicalHeadline` — lowercase, decode entities, strip diacritics/punctuation,
  collapse whitespace, for cross-channel (Freshet vs Google News) matching.

Triage **drops** an entry whose canonical URL is already recorded on the promise
(a rehash), and **drops opinion/commentary pieces outright** (`OPINION_RE` in
`triage.ts` — a column, op-ed, or analysis piece is never evidence of a delivered
outcome). Headline matching is **surfaced** as a `⚠` flag in the Discord bot,
not auto-dropped — it's fuzzy and a false-positive skip would undermine site
accuracy.
