-- Apply only with dispatch paused and existing jobs drained.
begin;
lock table public.minute_reservations in access exclusive mode;
do $$ begin
 if exists(select 1 from public.minute_reservations where state<>'finished') then
  raise exception 'Drain active reservations before migration 015';
 end if;
end $$;
alter table public.minute_reservations add column if not exists elapsed_seconds integer not null default 0 check(elapsed_seconds>=0);
update public.plans set build_minutes=120,updated_at=now() where slug='plus' and build_minutes=100;
create or replace function public.create_metered_job(
 p_user uuid,p_project uuid,p_screens jsonb,p_encrypted_token text)
returns uuid language plpgsql security definer set search_path=public,pg_temp as $$
declare s public.user_subscriptions%rowtype; b jsonb; v_bucket text;
 v_avail int; v_reserve int; v_job uuid;
begin
 -- Lock user subscription row before reading or reserving credits.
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
 b=public.minute_balance(p_user);
 if (select count(*) from public.implementation_jobs where user_id=p_user and status in ('queued','running'))>=2 then raise exception 'BUILD_LIMIT'; end if;
 if exists(select 1 from public.implementation_jobs where project_id=p_project and status in ('queued','running')) then raise exception 'BUILD_LIMIT'; end if;
 if (select count(*) from public.implementation_jobs where user_id=p_user and created_at>now()-interval '1 day')>=20 then raise exception 'BUILD_LIMIT'; end if;
 v_avail=(b->>'availableSeconds')::int;
 if v_avail<60 then raise exception 'MINUTES_EXHAUSTED'; end if;
 v_bucket=case when b->>'plan'='free' then 'free' else 'paid' end;
 -- One implementation reserves at most fifteen minutes. Unused time is
 -- released on completion; all active reservations prevent double spending.
 v_reserve=least(900,v_avail);
 v_job=gen_random_uuid();
 insert into public.implementation_jobs(id,user_id,project_id,screens,encrypted_access_token,status)
 values(v_job,p_user,p_project,p_screens,p_encrypted_token,'queued');
 insert into public.minute_reservations(job_id,user_id,bucket,reserved_seconds)
 values(v_job,p_user,v_bucket,v_reserve);
 return v_job;
end;
$$;


create or replace function public.meter_job_seconds(p_job uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.minute_reservations%rowtype; v_elapsed int;
begin
 select * into r from public.minute_reservations where job_id=p_job for update;
 if not found then raise exception 'JOB_RESERVATION_MISSING'; end if;
 if r.state='finished' then return jsonb_build_object('exhausted',true,'billedSeconds',r.billed_seconds); end if;
 if r.state='reserved' then return jsonb_build_object('exhausted',false,'billedSeconds',0); end if;
 v_elapsed=least(r.reserved_seconds,greatest(r.elapsed_seconds,ceil(extract(epoch from(now()-r.started_at)))::int));
 update public.minute_reservations set elapsed_seconds=v_elapsed where job_id=p_job;
 return jsonb_build_object('exhausted',v_elapsed>=r.reserved_seconds,'billedSeconds',0,'elapsedSeconds',v_elapsed);
end $$;

create or replace function public.finish_metered_job(p_job uuid,p_status text,p_result jsonb default null,p_error text default null)
returns boolean language plpgsql security definer set search_path=public,pg_temp as $$
declare j public.implementation_jobs%rowtype; r public.minute_reservations%rowtype; charge int:=0; uid uuid;
begin
 if p_status not in ('completed','failed') then raise exception 'INVALID_FINAL_STATUS'; end if;
 select user_id into uid from public.implementation_jobs where id=p_job;
 if not found then return false; end if;
 perform 1 from public.user_subscriptions where user_id=uid for update;
 select * into j from public.implementation_jobs where id=p_job for update;
 if not found or j.status not in ('queued','running') then return false; end if;
 select * into r from public.minute_reservations where job_id=p_job for update;
 if found and r.state<>'finished' then
   perform public.meter_job_seconds(p_job);
   select * into r from public.minute_reservations where job_id=p_job;
   if r.started_at is not null and (p_status='completed' or p_result->>'errorCode'='OUT_OF_MINUTES') then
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
end $$;
-- Existing stale-job recovery releases the hold; heartbeats no longer debit wallets.
commit;
