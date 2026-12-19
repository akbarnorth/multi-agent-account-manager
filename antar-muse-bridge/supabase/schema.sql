-- Antar-Muse bridge v2 — Supabase schema.
-- Paste into Supabase Dashboard > SQL Editor > Run. Safe to re-run.
-- Security model: RLS on, NO public policies. Only the service_role key
-- (held by the Cloudflare Worker and the coordinator VM, never the PC
-- client and never in chat) can read/write. PC clients talk to the Worker
-- with a shared BRIDGE_TOKEN; they never see Supabase keys.

create extension if not exists pgcrypto;

create table if not exists public.jobs (
  id                   text primary key,
  niche                text not null,
  product              text not null,
  prompt               text not null,
  still_url            text not null,
  rules                jsonb not null default '["9:16","10s","no-voice"]'::jsonb,
  keep_audio           boolean not null default false,
  status               text not null default 'queued'
                       check (status in ('queued','claimed','generating','done','delivered','failed')),
  assignee             text,
  attempts             text[] not null default '{}',
  result_path          text,          -- storage object path in bucket "results"
  telegram_message_id  bigint,
  error                text,
  claimed_at           timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create table if not exists public.workers (
  id          text primary key,
  label       text,
  last_seen   timestamptz not null default now(),
  created_at  timestamptz not null default now()
);

create index if not exists jobs_status_created_idx on public.jobs (status, created_at);
create index if not exists jobs_assignee_status_idx on public.jobs (assignee, status);

alter table public.jobs enable row level security;
alter table public.workers enable row level security;
-- Intentionally no policies: anon/authenticated get nothing, service_role bypasses RLS.

create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

drop trigger if exists jobs_touch on public.jobs;
create trigger jobs_touch before update on public.jobs
  for each row execute function public.touch_updated_at();

-- Atomic claim: one winner only, coordinator excluded, max in-flight cap,
-- worker that already tried (limit/fail) never gets the same job again.
create or replace function public.claim_job(
  p_job_id text,
  p_worker_id text,
  p_coordinator_id text,
  p_max_in_flight int default 2
) returns public.jobs
language plpgsql as $$
declare
  v_job public.jobs;
  v_in_flight int;
begin
  if p_worker_id is null or p_worker_id = '' or p_worker_id = p_coordinator_id then
    return null;
  end if;
  select count(*) into v_in_flight from public.jobs
   where assignee = p_worker_id and status in ('claimed','generating');
  if v_in_flight >= p_max_in_flight then
    return null;
  end if;
  update public.jobs
     set status = 'claimed', assignee = p_worker_id, claimed_at = now(), error = null
   where id = p_job_id
     and status = 'queued'
     and not (attempts @> array[p_worker_id])
  returning * into v_job;
  if v_job.id is not null then
    insert into public.workers (id, last_seen) values (p_worker_id, now())
    on conflict (id) do update set last_seen = now();
  end if;
  return v_job;  -- null row when claim lost / not eligible
end $$;

-- Worker reports limit/fail: record attempt, requeue for another worker.
create or replace function public.report_failure(
  p_job_id text,
  p_worker_id text,
  p_kind text,          -- 'limit' | 'fail'
  p_why text default null
) returns public.jobs
language plpgsql as $$
declare v_job public.jobs;
begin
  update public.jobs
     set status = 'queued',
         assignee = null,
         claimed_at = null,
         attempts = case when attempts @> array[p_worker_id] then attempts
                         else attempts || p_worker_id end,
         error = coalesce(p_why, p_kind)
   where id = p_job_id and assignee = p_worker_id
     and status in ('claimed','generating')
  returning * into v_job;
  return v_job;
end $$;

-- Lease timeout: claimed/generating longer than p_minutes with no result
-- goes back to queued and the stale worker is recorded in attempts.
-- Call from the Worker on each new job / claim (cheap), not by polling.
create or replace function public.requeue_stale(p_minutes int default 15)
returns setof public.jobs
language sql as $$
  update public.jobs
     set status = 'queued',
         attempts = case when assignee is not null and not (attempts @> array[assignee])
                         then attempts || assignee else attempts end,
         assignee = null,
         claimed_at = null,
         error = 'lease timeout'
   where status in ('claimed','generating')
     and claimed_at < now() - make_interval(mins => p_minutes)
  returning *;
$$;

-- Private storage buckets: stills (coordinator uploads) + results (worker uploads via Worker).
insert into storage.buckets (id, name, public) values ('stills','stills',false)
  on conflict (id) do nothing;
insert into storage.buckets (id, name, public) values ('results','results',false)
  on conflict (id) do nothing;

-- Realtime: coordinator VM subscribes outbound (WebSocket) to jobs UPDATEs,
-- so a finished video is pushed to it. No polling, no inbound port needed.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'jobs'
  ) then
    alter publication supabase_realtime add table public.jobs;
  end if;
end $$;
