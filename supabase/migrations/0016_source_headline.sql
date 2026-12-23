-- 0016: store the article headline so cross-channel duplicates (the same story
-- via Freshet-direct vs a Google News wrapper) can be matched by normalized
-- headline when the opt-in HEADLINE_DEDUP flag is enabled in triage.ts.
alter table public.status_updates add column headline text;

alter table public.triage_pending add column headline text;
