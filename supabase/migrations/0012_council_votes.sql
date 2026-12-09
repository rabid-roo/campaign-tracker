-- 0012: council votes — prior Council motions and how each member cast.
--
-- "Hypocrisy" is a QUERY (a member voted against something that is now in the
-- platform and being implemented), never a stored label. We store the raw
-- roll-call and let views join it; nothing here asserts an interpretation.
--
-- Tallies are free text ('5-2', 'unanimous') and may be NULL when the count was
-- not verifiable from accessible sources — do not invent one.

create table public.council_votes (
  id uuid primary key default gen_random_uuid(),
  meeting_date date,
  meeting_name text,
  motion_title text not null,
  agenda_item text,
  outcome text,               -- 'carried' | 'defeated' | null (unknown)
  tally text,                 -- e.g. '5-2', 'unanimous', null when unknown
  source_url text,
  source_label text,
  notes text,
  created_at timestamptz not null default now()
);

create table public.council_vote_cast (
  id uuid primary key default gen_random_uuid(),
  vote_id uuid not null references public.council_votes(id) on delete cascade,
  councillor text not null,
  position text not null check (position in ('for', 'against', 'absent')),
  unique (vote_id, councillor)
);

create table public.council_vote_promises (
  vote_id uuid not null references public.council_votes(id) on delete cascade,
  promise_id uuid not null references public.promises(id) on delete cascade,
  relation text,              -- short factual annotation, e.g. 'line item in the budget voted against'
  primary key (vote_id, promise_id)
);

create index council_votes_meeting_date_idx on public.council_votes (meeting_date);
create index council_vote_cast_vote_id_idx on public.council_vote_cast (vote_id);
create index council_vote_cast_councillor_idx on public.council_vote_cast (councillor);
create index council_vote_promises_promise_id_idx on public.council_vote_promises (promise_id);

alter table public.council_votes enable row level security;
alter table public.council_vote_cast enable row level security;
alter table public.council_vote_promises enable row level security;

create policy "public read council_votes" on public.council_votes
  for select using (true);
create policy "public read council_vote_cast" on public.council_vote_cast
  for select using (true);
create policy "public read council_vote_promises" on public.council_vote_promises
  for select using (true);
