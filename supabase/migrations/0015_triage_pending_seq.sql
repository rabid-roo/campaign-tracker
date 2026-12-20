-- Deterministic ordering for the triage_pending queue.
-- A single batch insert shares one now() timestamp, so created_at alone can't
-- order rows reliably for the /approve N numbering. seq is assigned in insert
-- order, so it matches the order the digest lists them.
alter table public.triage_pending
  add column seq bigint generated always as identity;

create index triage_pending_seq_idx on public.triage_pending (seq);
