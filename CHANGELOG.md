# Changelog

All notable changes to this project, newest first. Entries are grouped by the date they
landed on `master`.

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
