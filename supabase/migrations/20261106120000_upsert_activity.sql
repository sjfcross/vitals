-- Upsert for sync-extras that can never erase a stored metric.
--
-- A plain supabase-js upsert sends NULL for any key a row omits when another row in the
-- batch has that key. Google's active-minutes and heart-rate rollups only cover 14 days,
-- so every run blanked those columns on all older days. Here a missing or null value
-- keeps whatever is already stored.
--
-- Does not touch steps or the manual workout fields.

create or replace function public.upsert_activity(rows jsonb)
returns void
language sql
set search_path = public
as $$
  insert into public.activity as a (date, km, active_minutes, resting_hr_bpm, hrv_rmssd, spo2_pct)
  select (r->>'date')::date,
         (r->>'km')::numeric,
         (r->>'active_minutes')::integer,
         (r->>'resting_hr_bpm')::integer,
         (r->>'hrv_rmssd')::numeric,
         (r->>'spo2_pct')::numeric
  from jsonb_array_elements(rows) as r
  on conflict (date) do update set
    km             = coalesce(excluded.km,             a.km),
    active_minutes = coalesce(excluded.active_minutes, a.active_minutes),
    resting_hr_bpm = coalesce(excluded.resting_hr_bpm, a.resting_hr_bpm),
    hrv_rmssd      = coalesce(excluded.hrv_rmssd,      a.hrv_rmssd),
    spo2_pct       = coalesce(excluded.spo2_pct,       a.spo2_pct);
$$;

-- Only the edge function (service role) may call this; PostgREST exposes public functions.
revoke all on function public.upsert_activity(jsonb) from public, anon, authenticated;
grant execute on function public.upsert_activity(jsonb) to service_role;
