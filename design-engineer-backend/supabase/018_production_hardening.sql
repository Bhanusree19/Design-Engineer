-- Deployment 18: production hardening. Apply AFTER 017. Safe to run more than once.
-- Drain queued and running builds first (set BUILD_DISPATCH_PAUSED=1), then
-- apply, then deploy the matching Worker, backend and plugin together.
--
--  1. Cancelled builds: new final status, charged run time + 10 s if started.
--  2. A build needs at least 10 minutes available to start.
--  3. Five user-side failures in 24 hours pause new builds for 3 hours.
--  4. OAuth sign-in state lives in the database, not in container memory.
--  5. Figma reference images are stored as object paths, not base64 rows.
--  6. Admin build statistics and image clean-up helpers.
begin;

-- 1. Cancelled builds -------------------------------------------------------
alter table public.implementation_jobs drop constraint if exists implementation_jobs_status_check;
alter table public.implementation_jobs add constraint implementation_jobs_status_check
  check (status in ('queued','running','completed','failed','cancelled'));

create or replace function public.finish_metered_job(p_job uuid,p_status text,p_result jsonb default null,p_error text default null)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $finish$
declare j public.implementation_jobs%rowtype; r public.minute_reservations%rowtype; charge int:=0; uid uuid;
begin
 if p_status not in ('completed','failed','cancelled') then raise exception 'INVALID_FINAL_STATUS'; end if;
 select user_id into uid from public.implementation_jobs where id=p_job;
 if not found then return false; end if;
 perform 1 from public.user_subscriptions where user_id=uid for update;
 select * into j from public.implementation_jobs where id=p_job for update;
 if not found or j.status not in ('queued','running') then return false; end if;
 select * into r from public.minute_reservations where job_id=p_job for update;
 if found and r.state<>'finished' then
   perform public.meter_job_seconds(p_job);
   select * into r from public.minute_reservations where job_id=p_job;
   -- Charged: a pull request was opened, minutes ran out, or the user cancelled
   -- a build that had started. Every other failure is free.
   if r.started_at is not null and (p_status in ('completed','cancelled')
      or p_result->>'errorCode'='OUT_OF_MINUTES') then
     charge:=least(r.reserved_seconds,r.elapsed_seconds+public.build_start_buffer_seconds());
   end if;
   insert into public.minute_wallets(user_id) values(uid) on conflict do nothing;
   if r.bucket='paid' then
     update public.minute_wallets set paid_used_seconds=paid_used_seconds+charge,updated_at=now() where user_id=uid;
   else
     update public.minute_wallets set free_used_seconds=free_used_seconds+charge,updated_at=now() where user_id=uid;
   end if;
   update public.minute_reservations set billed_seconds=charge,state='finished',finished_at=now() where job_id=p_job;
 end if;
 update public.implementation_jobs set status=p_status,result=p_result,error=left(p_error,500),
 encrypted_access_token=null,finished_at=now(),updated_at=now() where id=p_job;
 return true;
end $finish$;

-- Owner-scoped cancel. Returns 'cancelled', 'not_found' or 'already_finished'.
create or replace function public.cancel_metered_job(p_job uuid,p_user uuid)
returns text language plpgsql security definer set search_path=public,pg_temp as $cancel$
declare s text;
begin
 select status into s from public.implementation_jobs where id=p_job and user_id=p_user;
 if not found then return 'not_found'; end if;
 if s not in ('queued','running') then return 'already_finished'; end if;
 if public.finish_metered_job(p_job,'cancelled',jsonb_build_object('errorCode','CANCELLED'),'Cancelled by you.') then
   return 'cancelled';
 end if;
 return 'already_finished';
end $cancel$;

-- 2 and 3. Start rules --------------------------------------------------------
create or replace function public.build_min_start_seconds() returns integer
language sql immutable as $$ select 600 $$;

-- Failures caused by the user's model, repository or design count; our own
-- outages (metering, stale clean-up with no result) and running out of
-- minutes do not.
create or replace function public.build_paused_until(p_user uuid) returns timestamptz
language sql stable security definer set search_path=public,pg_temp as $paused$
 with f as (
  select finished_at from public.implementation_jobs
  where user_id=p_user and status='failed' and finished_at>now()-interval '24 hours'
    and result->>'errorCode' is not null
    and result->>'errorCode' not in ('OUT_OF_MINUTES','METERING_UNAVAILABLE','CANCELLED')
 )
 select case when (select count(*) from f)>=5
   and (select max(finished_at) from f)+interval '3 hours'>now()
   then (select max(finished_at) from f)+interval '3 hours' end
$paused$;

create or replace function public.create_metered_job(
 p_user uuid,p_project uuid,p_screens jsonb,p_encrypted_token text)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $create$
declare s public.user_subscriptions%rowtype; b jsonb; v_bucket text;
 v_avail int; v_reserve int; v_job uuid;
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
 v_reserve=least(900,v_avail);
 v_job=gen_random_uuid();
 insert into public.implementation_jobs(id,user_id,project_id,screens,encrypted_access_token,status)
 values(v_job,p_user,p_project,p_screens,p_encrypted_token,'queued');
 insert into public.minute_reservations(job_id,user_id,bucket,reserved_seconds)
 values(v_job,p_user,v_bucket,v_reserve);
 return v_job;
end $create$;

-- 4. OAuth state ------------------------------------------------------------
create table if not exists public.oauth_states(
  state_hash text primary key,
  kind text not null check (kind in ('github','google')),
  user_id uuid references auth.users(id) on delete cascade,
  payload jsonb not null default '{}'::jsonb,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists oauth_states_expires_idx on public.oauth_states(expires_at);
alter table public.oauth_states enable row level security;
-- No policies: only the service role reads or writes sign-in state.

-- Single use: returns the row and deletes it, or nothing if absent or expired.
create or replace function public.take_oauth_state(p_hash text,p_kind text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $take$
declare r public.oauth_states%rowtype;
begin
 delete from public.oauth_states where expires_at<now();
 delete from public.oauth_states where state_hash=p_hash and kind=p_kind returning * into r;
 if not found then return null; end if;
 return jsonb_build_object('userId',r.user_id,'payload',r.payload,'createdAt',r.created_at);
end $take$;

-- 5. Images outside the database rows -----------------------------------------
alter table public.design_contexts add column if not exists reference_path text;

do $bucket$ begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets(id,name,public)
    values('design-engineer-images','design-engineer-images',false)
    on conflict (id) do nothing;
  end if;
end $bucket$;

-- Reference images older than p_ref_days, and build images older than
-- p_preview_days except the newest successful build of each project.
create or replace function public.image_cleanup_candidates(p_ref_days int default 7,p_preview_days int default 30,p_limit int default 200)
returns jsonb language sql stable security definer set search_path=public,pg_temp as $cand$
 select jsonb_build_object(
  'references',coalesce((select jsonb_agg(jsonb_build_object('projectId',project_id,'screen',screen_name,'path',reference_path))
     from (select project_id,screen_name,reference_path from public.design_contexts
           where reference_path is not null and updated_at<now()-make_interval(days=>p_ref_days)
           order by updated_at limit p_limit) x),'[]'::jsonb),
  'jobs',coalesce((select jsonb_agg(jsonb_build_object('jobId',id,'paths',paths))
     from (select j.id,
             (select jsonb_agg(p) from (
                select s->>'previewPath' p from jsonb_array_elements(j.result->'fidelity'->'screens') s
                union all select s->>'heatmapPath' from jsonb_array_elements(j.result->'fidelity'->'screens') s) q
              where p is not null) paths
           from public.implementation_jobs j
           where j.finished_at<now()-make_interval(days=>p_preview_days)
             and jsonb_typeof(j.result->'fidelity'->'screens')='array'
             and coalesce((j.result->>'previewExpired')::boolean,false)=false
             and j.id not in (select distinct on (project_id) id from public.implementation_jobs
                              where status='completed' order by project_id,finished_at desc)
           order by j.finished_at limit p_limit) y
     where paths is not null),'[]'::jsonb))
$cand$;

-- Drops image paths from a job once its files are deleted.
create or replace function public.forget_job_images(p_job uuid) returns void
language sql security definer set search_path=public,pg_temp as $forget$
 update public.implementation_jobs set result=jsonb_set(result,'{fidelity,screens}',
   coalesce((select jsonb_agg(s-'previewPath'-'heatmapPath'-'previewPng'-'heatmapPng')
             from jsonb_array_elements(result->'fidelity'->'screens') s),'[]'::jsonb))
   ||jsonb_build_object('previewExpired',true)
 where id=p_job and jsonb_typeof(result->'fidelity'->'screens')='array'
$forget$;

-- 6. Admin statistics ---------------------------------------------------------
create or replace function public.build_stats(p_days int default 1)
returns jsonb language sql stable security definer set search_path=public,pg_temp as $stats$
 with j as (
  select j.*, r.billed_seconds from public.implementation_jobs j
  left join public.minute_reservations r on r.job_id=j.id
  where j.created_at>now()-make_interval(days=>p_days)
 ), fin as (select * from j where status in ('completed','failed','cancelled'))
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
  'byAgent',coalesce((select jsonb_object_agg(agent,n) from (select coalesce(coding_agent,'unknown') agent,count(*) n from j group by 1) a),'{}'::jsonb),
  'failuresByCode',coalesce((select jsonb_object_agg(code,n) from (select coalesce(result->>'errorCode','NO_RESULT') code,count(*) n from fin where status='failed' group by 1) c),'{}'::jsonb),
  'topAccounts',coalesce((select jsonb_agg(jsonb_build_object('userId',user_id,'builds',n,'billedMinutes',m)) from
     (select user_id,count(*) n,round(coalesce(sum(billed_seconds),0)/60.0,1) m from j group by user_id order by m desc,n desc limit 10) t),'[]'::jsonb))
$stats$;

revoke all on function public.cancel_metered_job(uuid,uuid) from public,anon,authenticated;
revoke all on function public.build_paused_until(uuid) from public,anon,authenticated;
revoke all on function public.take_oauth_state(text,text) from public,anon,authenticated;
revoke all on function public.image_cleanup_candidates(int,int,int) from public,anon,authenticated;
revoke all on function public.forget_job_images(uuid) from public,anon,authenticated;
revoke all on function public.build_stats(int) from public,anon,authenticated;
revoke all on function public.create_metered_job(uuid,uuid,jsonb,text) from public,anon,authenticated;
revoke all on function public.finish_metered_job(uuid,text,jsonb,text) from public,anon,authenticated;
grant execute on function public.cancel_metered_job(uuid,uuid) to service_role;
grant execute on function public.build_paused_until(uuid) to service_role;
grant execute on function public.take_oauth_state(text,text) to service_role;
grant execute on function public.image_cleanup_candidates(int,int,int) to service_role;
grant execute on function public.forget_job_images(uuid) to service_role;
grant execute on function public.build_stats(int) to service_role;
grant execute on function public.create_metered_job(uuid,uuid,jsonb,text) to service_role;
grant execute on function public.finish_metered_job(uuid,text,jsonb,text) to service_role;

commit;
