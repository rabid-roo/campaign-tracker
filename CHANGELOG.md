# Changelog

All notable changes to this project, newest first. Entries are grouped by the date they
landed on `master`.

## 2026-12-22

### Added
- **Discord review bot** — a real bot (slash commands via a Vercel interactions endpoint)
  for reviewing escalated triage entries without leaving Discord:
  - `/pending` — numbered list of what's still waiting, with duplicate flags
  - `/expand [all|1,3]` — short summary of what each pending entry would import
  - `/source [all|1,3]` — the evidence source + URL behind each pending entry
  - `/approve [all|1,3]` — import the selected entries (marks them decided)
  - Escalations land in a new `triage_pending` table (migrations `0014`, `0015` — `seq`
    column for deterministic ordering matching the digest numbering); Discord signature
    verification via `tweetnacl`; responses deferred with `waitUntil` to avoid the 3s
    timeout. See `scripts/watch/register-commands.ts` + `src/app/api/discord/route.ts`.
- **Deterministic source dedup** — the "is this new to the action item?" rule replaced the
  date window. A source whose canonical URL is already recorded on the promise (in
  `references.url` or `status_updates.evidence_url`) is dropped as a rehash regardless of
  age; genuinely new sources are vetted regardless of age.
- **Canonicalization** (`src/lib/canonical.ts`) — `canonicalUrl` strips tracking / locale /
  cluster params (`utm_*`, `fbclid`, `gclid`, Google News `oc`/`hl`/`gl`/`ceid`, …), the
  fragment, `www.`, a trailing slash, and sorts params. `canonicalHeadline` normalizes
  headlines (lowercase, entity decode, strip diacritics/punctuation, collapse whitespace)
  for cross-channel lookalike detection.
- **Possible-duplicate flags** — `/expand` and `/source` mark entries that share a canonical
  URL or headline (`⚠ possible duplicate of #N`). Surfaced for human review, never
  auto-dropped — fuzzy headline matching is deliberately conservative.
- **Headline capture** — article headlines are stored on `status_updates` and
  `triage_pending` (migration `0016`) so cross-channel matching works going forward.

### Changed
- **Freshet News scraper** now uses the WordPress REST API (dated posts, real titles) with a
  fallback to the HTML search page; **Google News** uses `when:30d`. The 30-day window is a
  *fetch bound*, not a dedup rule — dedup is the deterministic canonical-URL check.
- Watcher seen-set no longer truncates (`slice(0, 30/40)` removed), so a source once seen
  is never re-filed.

### Fixed
- Triage read open issues via `gh issue list` (search API), which lagged a few seconds and
  could miss an issue `check.ts` had just filed — now uses the GitHub REST API.
- Triage only closed processed issues when something auto-imported; an issue that only
  escalated stayed open and was re-triaged next run (double-escalation). Now closed
  regardless.

## 2026-12-20

### Added
- **Freshet News scraper** — the watcher now pulls Freshet's `new westminster` search
  results and files new council/politics articles.
- **Google News scraper** — an RSS query for `"New Westminster"` surfaces stories from
  every outlet (CBC, CTV, CityNews, Vancouver Sun, Daily Hive, …), not just Freshet.
- **LLM auto-triage** — `npm run triage` drafts `status_updates` entries from the open
  triage issues via DeepSeek; `triage:auto` / `triage:dry-run` apply guardrails
  (exact match, `in_progress` allowlist, confidence floor, source tier, URL
  verification, cap) and either import the safe entries or escalate the rest, with
  Discord / Telegram notifications.

### Changed
- Facebook relevance is now a **weighted scorer** (`[strong]` / `[activity]` labels,
  ranked) instead of a binary keyword match.
- News headlines are relevance-filtered so crime/traffic/lifestyle noise is dropped.

## 2026-12-14

### Added
- **Automated Facebook triage** — the watcher filters NWP Facebook posts for relevance
  (off-Facebook link or council-business keywords) so photo-op / celebration posts don't
  clutter the triage issue.
- **Mayor's page** — the watcher now scrapes the "NW Mayor Daniel Fontaine" page
  (`facebook.com/100087730173616`) alongside the NWP page, since official mayor's-office
  updates moved there.
- **Daily schedule** — the watcher cron now runs every day (was weekdays), so weekend
  council/party activity isn't missed.

### Changed
- Facebook fetching now uses a date window (`onlyPostsNewerThan`) back to the last grab,
  instead of a fixed post count, so nothing is missed between sweeps.
- Facebook dedup switched from a single latest post id to a timestamp watermark, so every
  new post in a sweep is checked for relevance (not just the newest one).

## 2026-12-09

### Added
- **Council-source watcher** — a weekday GitHub Actions cron (`.github/workflows/watch.yml`,
  `scripts/watch/check.ts`, `docs/watch.md`) detects new council meetings/agendas (eScribe),
  public notices, media releases, and NWP Facebook posts (Apify); flags agendas posted under
  7 days' notice; and opens one `needs-triage` issue per sweep.
- **Council votes** — `council_votes` / `council_vote_cast` / `council_vote_promises`
  (migrations `0012`, `0013`) track how each councillor voted on prior motions, linked to
  promises. Promise pages show a "Council votes" panel; an explicit `flip` flag marks genuine
  "voted against, now implementing" cases (kept separate from consistent opposition and
  reverse flips).
- **Facebook auto-pull** — the watcher scrapes the public NWP Facebook page and surfaces new
  posts with their shared link/text in the triage issue.

### Fixed
- Watcher notices/news check compared raw HTML against a hash (always "changed"); now
  fingerprints `<main>` content only.
- Facebook scrape misconfigured (wrong actor slug / missing `resultsLimit` / numeric-ID
  requirement); corrected to `apify/facebook-posts-scraper` with `resultsLimit: 5`.
- False "voted against, now implementing" callout on consistent-opposition votes (e.g. Sue
  Big Oil); introduced the explicit `flip` flag.

### Changed
- BC NDP tracker hidden (`hidden: true`) — no longer in power; `config.ts`, README and
  `AGENTS.md` aligned.
- README: added a "Recent changes" section and documented the watcher + votes pipeline.

### Data
- Status-research pass: 5 promises → `in_progress` from the Dec 7 budget workshop (3.9%
  tax-cap motion, 20% consultant cut, CESO phase-in, heritage plan, Be Heard review) and the
  Nov 30 meeting (Queensborough meetings). "Latest examination" advanced to 2026-12-09.
