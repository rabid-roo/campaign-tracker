-- 0013: council_vote_promises.flip — an explicit "voted against, now implementing"
-- marker on the vote->promise link.
--
-- Defaults false. Set true ONLY where a member voted against funding/delivery of
-- something now promised in the platform (the "flip" pattern — e.g. the Dec 2025
-- capital budget). Mere "against joining / consistent opposition" (e.g. Sue Big
-- Oil) and "reverse flip" (supported a plan, then defunded it) stay false.
-- This is an editorial judgement recorded in the seed, not an inference from a
-- bare "against" vote.

alter table public.council_vote_promises
  add column if not exists flip boolean not null default false;
