-- Job Radar — Supabase schema
-- Run this in the Supabase SQL editor of a fresh project.

-- one row per matched job posting; doubles as the application tracker
create table public.jobs (
  id bigint generated always as identity primary key,
  firm text not null,
  job_id text not null,
  title text not null,
  location text not null default '',
  url text not null default '',
  first_seen timestamptz not null default now(),
  status text not null default 'new' check (status in ('new','applied','interview','offer','rejected','ignored')),
  notes text not null default '',
  unique (firm, job_id)
);
alter table public.jobs enable row level security;
create policy anon_read on public.jobs for select to anon using (true);
create policy anon_update on public.jobs for update to anon using (true) with check (true);

-- scraper configuration: firms + filters (same JSON schema as config.json) and your ntfy topic
create table public.radar_config (
  id int primary key,
  config jsonb not null,
  ntfy_topic text not null
);
alter table public.radar_config enable row level security;  -- no anon policies: config stays private

-- consecutive-failure counter per firm; also acts as "last run" timestamp
create table public.firm_failures (
  firm text primary key,
  streak int not null default 0,
  updated_at timestamptz not null default now()
);
alter table public.firm_failures enable row level security;
create policy anon_read on public.firm_failures for select to anon using (true);

-- load the config: paste the contents of config.json in place of the placeholder,
-- and choose your own SECRET ntfy topic (e.g. jobradar-<yourname>-<random hex>).
-- insert into public.radar_config (id, config, ntfy_topic)
-- values (1, $cfg$ <PASTE config.json CONTENTS HERE> $cfg$::jsonb, '<YOUR-SECRET-NTFY-TOPIC>');

-- schedule the scraper every 2 hours (run AFTER deploying the "scrape" edge function;
-- replace <PROJECT-REF> and <ANON-KEY> with your project's values).
-- create extension if not exists pg_cron;
-- create extension if not exists pg_net;
-- select cron.schedule('job-radar-scrape', '5 */2 * * *', $$
--   select net.http_post(
--     url := 'https://<PROJECT-REF>.supabase.co/functions/v1/scrape',
--     headers := '{"Authorization": "Bearer <ANON-KEY>", "Content-Type": "application/json"}'::jsonb,
--     body := '{}'::jsonb,
--     timeout_milliseconds := 150000
--   );
-- $$);
