-- Deployment 19: monthly Free minutes, reset dates, reminders, problem reports.
-- Apply AFTER 018. Safe to run more than once.
--
--  1. Free: 40 minutes every month, reset on the day of the month the account
--     was created (31st-of-month signups reset on the last day of short months).
--  2. minute_balance returns periodStart and resetsAt for both buckets.
--  3. Free minutes are tied to one account per Figma login (hashed by the
--     backend), so a second Gmail account on the same Figma login gets none.
--  4. Reminder claims for "your minutes reset in 3 days" (sent by the Worker).
--  5. Problem reports from the plugin, optionally tied to a build.
begin;

-- 1. Monthly Free period --------------------------------------------------------
alter table public.minute_wallets add column if not exists free_period_start timestamptz;

-- Start of the Free period containing p_at: the signup moment plus whole months.
create or replace function public.free_period_start(p_user uuid,p_at timestamptz default now())
returns timestamptz language sql stable security definer set search_path=public,pg_temp as $fps$
 with s as (select coalesce((select created_at from auth.users where id=p_user),p_at) as signup)
 select signup+make_interval(months=>greatest(0,
   (extract(year from age(p_at,signup))*12+extract(month from age(p_at,signup)))::int))
 from s
$fps$;

create or replace function public.free_period_end(p_user uuid,p_at timestamptz default now())
returns timestamptz language sql stable security definer set search_path=public,pg_temp as $fpe$
 with s as (select coalesce((select created_at from auth.users where id=p_user),p_at) as signup)
 select signup+make_interval(months=>greatest(0,
   (extract(year from age(p_at,signup))*12+extract(month from age(p_at,signup)))::int)+1)
 from s
$fpe$;

update public.plans set features=case slug
  when 'free' then '["40 build minutes every month"]'::jsonb
  when 'plus' then '["120 build minutes per 30 days"]'::jsonb
  when 'studio' then '["200 build minutes per 30 days"]'::jsonb
  else features end
where slug in ('free','plus','studio');

-- Same rules as before, plus the monthly Free reset and the reset dates.
create or replace function public.minute_balance(p_user uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $balance$
declare s public.user_subscriptions%rowtype;
  p public.plans%rowtype; w public.minute_wallets%rowtype;
  b text; v_used int; v_reserved int; v_quota int; v_carry int;
  v_free_start timestamptz:=public.free_period_start(p_user);
begin
 select * into s from public.user_subscriptions where user_id=p_user;
 if not found then
  insert into public.user_subscriptions(user_id,plan_id,plan_slug,status)
  select p_user,id,'free','active' from public.plans where slug='free'
  on conflict(user_id) do nothing;
  select * into s from public.user_subscriptions where user_id=p_user;
 end if;
 insert into public.minute_wallets(user_id,free_period_start) values(p_user,v_free_start) on conflict do nothing;
 -- A new Free month starts with a clean count. Builds still running carry on
 -- and are charged to the new month when they finish.
 update public.minute_wallets set free_used_seconds=0,free_period_start=v_free_start,updated_at=now()
  where user_id=p_user and free_period_start is distinct from v_free_start;
 select * into w from public.minute_wallets where user_id=p_user;
 if s.status='active' and s.plan_slug in ('plus','studio')
    and s.expires_at>now() then
   b:='paid';
 else b:='free'; end if;
 select * into p from public.plans where slug=case when b='paid' then s.plan_slug else 'free' end;
 v_carry=case when b='paid' then w.paid_carryover_seconds else 0 end;
 v_quota=coalesce(p.build_minutes,0)*60+v_carry;
 v_used=case when b='paid' then w.paid_used_seconds else w.free_used_seconds end;
 select coalesce(sum(reserved_seconds-billed_seconds),0)::int into v_reserved
  from public.minute_reservations where user_id=p_user and bucket=b and state<>'finished';
 return jsonb_build_object('plan',p.slug,'planName',p.name,'allowanceSeconds',v_quota,
   'planSeconds',coalesce(p.build_minutes,0)*60,'carryoverSeconds',v_carry,
   'usedSeconds',v_used,'remainingSeconds',greatest(0,v_quota-v_used),
   'availableSeconds',greatest(0,v_quota-v_used-v_reserved),
   'reservedSeconds',v_reserved,'priceInr',p.price_inr,
   'expiresAt',case when b='paid' then s.expires_at else null end,
   'periodStart',case when b='paid' then s.expires_at-interval '30 days' else v_free_start end,
   'resetsAt',case when b='paid' then s.expires_at else public.free_period_end(p_user) end);
end;
$balance$;

-- 3. One Free allowance per Figma login ----------------------------------------
create table if not exists public.free_figma_claims(
  figma_hash text primary key check (figma_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.free_figma_claims enable row level security;

drop function if exists public.create_metered_job(uuid,uuid,jsonb,text);
create or replace function public.create_metered_job(
 p_user uuid,p_project uuid,p_screens jsonb,p_encrypted_token text,p_figma_hash text default null)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $create$
declare s public.user_subscriptions%rowtype; b jsonb; v_bucket text;
 v_avail int; v_reserve int; v_job uuid; v_owner uuid;
begin
 insert into public.user_subscriptions(user_id,plan_id,plan_slug,status)
 select p_user,id,'free','active' from public.plans where slug='free'
 on conflict(user_id) do nothing;
 select * into s from public.user_subscriptions where user_id=p_user for update;
 if not exists(select 1 from public.projects where id=p_project and user_id=p_user) then
  raise exception 'PROJECT_NOT_OWNED';
 end if;
 if jsonb_typeof(p_screens)<>'array' or jsonb_array_length(p_screens)=0
    or length(coalesce(p_encrypted_token,''))<30 then
  raise exception 'INVALID_JOB';
 end if;
 if public.build_paused_until(p_user) is not null then raise exception 'BUILD_PAUSED'; end if;
 b=public.minute_balance(p_user);
 if (select count(*) from public.implementation_jobs where user_id=p_user and status in ('queued','running'))>=2 then raise exception 'BUILD_LIMIT'; end if;
 if exists(select 1 from public.implementation_jobs where project_id=p_project and status in ('queued','running')) then raise exception 'BUILD_LIMIT'; end if;
 if (select count(*) from public.implementation_jobs where user_id=p_user and created_at>now()-interval '1 day')>=20 then raise exception 'BUILD_LIMIT'; end if;
 v_avail=(b->>'availableSeconds')::int;
 if v_avail<60 then raise exception 'MINUTES_EXHAUSTED'; end if;
 if v_avail<public.build_min_start_seconds() then raise exception 'MINUTES_TOO_LOW'; end if;
 v_bucket=case when b->>'plan'='free' then 'free' else 'paid' end;
 if v_bucket='free' and p_figma_hash ~ '^[0-9a-f]{64}$' then
   insert into public.free_figma_claims(figma_hash,user_id) values(p_figma_hash,p_user)
   on conflict (figma_hash) do nothing;
   select user_id into v_owner from public.free_figma_claims where figma_hash=p_figma_hash;
   if v_owner<>p_user then raise exception 'FREE_ALREADY_USED'; end if;
 end if;
 v_reserve=least(900,v_avail);
 v_job=gen_random_uuid();
 insert into public.implementation_jobs(id,user_id,project_id,screens,encrypted_access_token,status)
 values(v_job,p_user,p_project,p_screens,p_encrypted_token,'queued');
 insert into public.minute_reservations(job_id,user_id,bucket,reserved_seconds)
 values(v_job,p_user,v_bucket,v_reserve);
 return v_job;
end $create$;

-- 4. Reset reminders ----------------------------------------------------------
create table if not exists public.minute_reminders(
  user_id uuid not null references auth.users(id) on delete cascade,
  period_end timestamptz not null,
  sent_at timestamptz not null default now(),
  primary key(user_id,period_end)
);
alter table public.minute_reminders enable row level security;

-- Claims (and records) reminders for minutes that reset within p_days. Only
-- people who built in the last 60 days and still have 10+ minutes left are
-- reminded, once per period.
create or replace function public.claim_minute_reminders(p_days int default 3,p_limit int default 200)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $claim$
declare out jsonb:='[]'::jsonb; r record; bal jsonb; v_end timestamptz;
begin
 for r in
   select distinct j.user_id,u.email from public.implementation_jobs j
   join auth.users u on u.id=j.user_id
   where j.created_at>now()-interval '60 days' and u.email is not null
   limit p_limit*4
 loop
   bal:=public.minute_balance(r.user_id);
   v_end:=(bal->>'resetsAt')::timestamptz;
   continue when v_end is null or v_end>now()+make_interval(days=>p_days) or v_end<now();
   continue when (bal->>'remainingSeconds')::int<600;
   insert into public.minute_reminders(user_id,period_end) values(r.user_id,v_end) on conflict do nothing;
   continue when not found;
   out:=out||jsonb_build_object('userId',r.user_id,'email',r.email,'plan',bal->>'plan',
     'planName',bal->>'planName','resetsAt',v_end,'remainingMinutes',((bal->>'remainingSeconds')::int)/60);
   exit when jsonb_array_length(out)>=p_limit;
 end loop;
 return out;
end $claim$;

-- 5. Problem reports ----------------------------------------------------------
create table if not exists public.problem_reports(
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  job_id uuid references public.implementation_jobs(id) on delete set null,
  message text not null check (length(btrim(message)) between 1 and 2000),
  plugin_version text check (plugin_version is null or length(plugin_version)<=40),
  status text not null default 'open' check (status in ('open','resolved')),
  created_at timestamptz not null default now()
);
create index if not exists problem_reports_open_idx on public.problem_reports(created_at desc) where status='open';
alter table public.problem_reports enable row level security;

-- Owner-checked insert, at most 5 reports per hour per account.
create or replace function public.submit_problem_report(p_user uuid,p_job uuid,p_message text,p_version text default null)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $report$
declare v_id uuid;
begin
 if p_job is not null and not exists(select 1 from public.implementation_jobs where id=p_job and user_id=p_user) then
   raise exception 'JOB_NOT_FOUND';
 end if;
 if (select count(*) from public.problem_reports where user_id=p_user and created_at>now()-interval '1 hour')>=5 then
   raise exception 'REPORT_LIMIT';
 end if;
 insert into public.problem_reports(user_id,job_id,message,plugin_version)
 values(p_user,p_job,left(btrim(p_message),2000),left(p_version,40)) returning id into v_id;
 return v_id;
end $report$;

revoke all on function public.free_period_start(uuid,timestamptz) from public,anon,authenticated;
revoke all on function public.free_period_end(uuid,timestamptz) from public,anon,authenticated;
revoke all on function public.minute_balance(uuid) from public,anon,authenticated;
revoke all on function public.create_metered_job(uuid,uuid,jsonb,text,text) from public,anon,authenticated;
revoke all on function public.claim_minute_reminders(int,int) from public,anon,authenticated;
revoke all on function public.submit_problem_report(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.free_period_start(uuid,timestamptz) to service_role;
grant execute on function public.free_period_end(uuid,timestamptz) to service_role;
grant execute on function public.minute_balance(uuid) to service_role;
grant execute on function public.create_metered_job(uuid,uuid,jsonb,text,text) to service_role;
grant execute on function public.claim_minute_reminders(int,int) to service_role;
grant execute on function public.submit_problem_report(uuid,uuid,text,text) to service_role;

-- 6. Admin statistics: also install and web-build times, and open reports ----
create or replace function public.build_stats(p_days int default 1)
returns jsonb language sql stable security definer set search_path=public,pg_temp as $stats$
 with j as (
  select j.*, r.billed_seconds from public.implementation_jobs j
  left join public.minute_reservations r on r.job_id=j.id
  where j.created_at>now()-make_interval(days=>p_days)
 ), fin as (select * from j where status in ('completed','failed','cancelled')),
 t as (select result->'fidelity'->'timings' tm from fin where result->'fidelity'->'timings' is not null)
 select jsonb_build_object(
  'days',p_days,
  'builds',(select count(*) from j),
  'completed',(select count(*) from fin where status='completed'),
  'failed',(select count(*) from fin where status='failed'),
  'cancelled',(select count(*) from fin where status='cancelled'),
  'running',(select count(*) from j where status in ('queued','running')),
  'successRate',(select case when count(*) filter (where status<>'cancelled')=0 then null
     else round(100.0*count(*) filter (where status='completed')/count(*) filter (where status<>'cancelled'),1) end from fin),
  'billedMinutes',(select round(coalesce(sum(billed_seconds),0)/60.0,1) from j),
  'avgBuildMinutes',(select round(avg(extract(epoch from finished_at-started_at))/60.0,1) from fin where started_at is not null),
  'timingsByFramework',coalesce((select jsonb_object_agg(fw,x) from (
     select tm->>'framework' fw,jsonb_build_object('builds',count(*),
       'avgInstallSeconds',round(avg((tm->>'installMs')::numeric)/1000,1),
       'avgWebBuildSeconds',round(avg((tm->>'buildMs')::numeric)/1000,1)) x
     from t where tm->>'framework' is not null group by 1) f),'{}'::jsonb),
  'openReports',(select count(*) from public.problem_reports where status='open'),
  'byAgent',coalesce((select jsonb_object_agg(agent,n) from (select coalesce(coding_agent,'unknown') agent,count(*) n from j group by 1) a),'{}'::jsonb),
  'failuresByCode',coalesce((select jsonb_object_agg(code,n) from (select coalesce(result->>'errorCode','NO_RESULT') code,count(*) n from fin where status='failed' group by 1) c),'{}'::jsonb),
  'topAccounts',coalesce((select jsonb_agg(jsonb_build_object('userId',user_id,'builds',n,'billedMinutes',m)) from
     (select user_id,count(*) n,round(coalesce(sum(billed_seconds),0)/60.0,1) m from j group by user_id order by m desc,n desc limit 10) t),'[]'::jsonb))
$stats$;
revoke all on function public.build_stats(int) from public,anon,authenticated;
grant execute on function public.build_stats(int) to service_role;

commit;
