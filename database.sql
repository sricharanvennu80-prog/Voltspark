-- Run this once in your Supabase project's SQL Editor.
create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  issue_type text not null check (char_length(issue_type) between 1 and 100),
  place text not null check (char_length(place) between 1 and 180),
  details text not null check (char_length(details) between 1 and 3000),
  created_at timestamptz not null default now()
);

create table if not exists public.reservation_requests (
  id uuid primary key default gen_random_uuid(),
  station_id integer not null,
  station_name text not null check (char_length(station_name) between 1 and 180),
  station_type text not null check (station_type in ('Parking', 'Charging')),
  created_at timestamptz not null default now()
);

alter table public.reports enable row level security;
alter table public.reservation_requests enable row level security;
revoke all on public.reports from anon, authenticated;
revoke all on public.reservation_requests from anon, authenticated;
grant insert on public.reports to service_role;
grant insert on public.reservation_requests to service_role;
grant select on public.reports to service_role;
grant select on public.reservation_requests to service_role;
