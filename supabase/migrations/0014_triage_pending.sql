-- 0014: triage_pending — the escalation queue for auto-triage.
-- The triage step writes entries that failed a guardrail here; a human approves
-- them via the Discord /approve command, which imports them and marks them decided.

create table public.triage_pending (
  id uuid primary key default gen_random_uuid(),
  promise text not null,           -- exact promise title
  status text not null,
  summary text,
  evidence_url text,
  evidence_source text,
  dated_on date,
  confidence numeric,
  reason text,
  created_at timestamptz not null default now(),
  decided boolean not null default false,
  approved boolean
);

create index triage_pending_decided_idx on public.triage_pending (decided, created_at);

alter table public.triage_pending enable row level security;
create policy "public read triage_pending" on public.triage_pending
  for select using (true);
