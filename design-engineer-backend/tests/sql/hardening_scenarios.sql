-- Deployment 18 scenarios: cancellation, start minimum, failure pause, OAuth
-- state, image clean-up and admin stats. Rolled back at the end.
begin;
create or replace function pg_temp.check(ok boolean,label text) returns void
language plpgsql as $chk$
begin
 if not coalesce(ok,false) then raise exception 'FAILED: %',label; end if;
 raise notice 'ok - %',label;
end;
$chk$;

do $s$
declare u uuid:=gen_random_uuid(); u2 uuid:=gen_random_uuid(); proj uuid; proj2 uuid; job uuid;
  b jsonb; res text; i int; t jsonb; c jsonb;
begin
 insert into auth.users(id) values(u),(u2);
 insert into public.projects(user_id,name) values(u,'A') returning id into proj;
 insert into public.projects(user_id,name) values(u,'B') returning id into proj2;

 -- Cancellation
 job:=public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
 res:=public.cancel_metered_job(job,u2);
 perform pg_temp.check(res='not_found','another account cannot cancel the build');
 res:=public.cancel_metered_job(job,u);
 perform pg_temp.check(res='cancelled','owner cancels a queued build');
 perform pg_temp.check((select billed_seconds from public.minute_reservations where job_id=job)=0,
   'a build cancelled before it started is free');
 perform pg_temp.check(public.cancel_metered_job(job,u)='already_finished','cancel twice is refused');

 job:=public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
 perform public.claim_metered_job(job);
 update public.minute_reservations set started_at=now()-interval '90 seconds' where job_id=job;
 perform pg_temp.check(public.cancel_metered_job(job,u)='cancelled','owner cancels a running build');
 perform pg_temp.check((select billed_seconds from public.minute_reservations where job_id=job)=100,
   'a cancelled running build is charged run time + 10 s');
 perform pg_temp.check((select status from public.implementation_jobs where id=job)='cancelled','job is marked cancelled');
 perform pg_temp.check(public.finish_metered_job(job,'completed',null,null)=false,'a cancelled build cannot be completed later');

 -- Start minimum: Free has 2400 s; with 1950 s used, 450 s (< 600 s) remain.
 update public.minute_wallets set free_used_seconds=1950 where user_id=u;
 b:=public.minute_balance(u);
 perform pg_temp.check((b->>'availableSeconds')::int=450,'450 s remain');
 begin
   perform public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
   perform pg_temp.check(false,'start below 10 minutes is refused');
 exception when others then
   perform pg_temp.check(sqlerrm like '%MINUTES_TOO_LOW%','start below 10 minutes is refused');
 end;
 update public.minute_wallets set free_used_seconds=2390 where user_id=u;
 begin
   perform public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
   perform pg_temp.check(false,'under 60 s says exhausted');
 exception when others then
   perform pg_temp.check(sqlerrm like '%MINUTES_EXHAUSTED%','under 60 s says exhausted');
 end;
 update public.minute_wallets set free_used_seconds=0 where user_id=u;

 -- Failure pause
 for i in 1..4 loop
   job:=public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
   perform public.claim_metered_job(job);
   perform public.finish_metered_job(job,'failed','{"errorCode":"INVALID_API_KEY"}'::jsonb,'bad key');
 end loop;
 perform pg_temp.check(public.build_paused_until(u) is null,'four failures do not pause');
 job:=public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
 perform public.claim_metered_job(job);
 perform public.finish_metered_job(job,'failed','{"errorCode":"OUT_OF_MINUTES"}'::jsonb,'out');
 perform pg_temp.check(public.build_paused_until(u) is null,'out of minutes does not count toward the pause');
 job:=public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
 perform public.claim_metered_job(job);
 perform public.finish_metered_job(job,'failed','{"errorCode":"REPOSITORY_ACCESS"}'::jsonb,'repo');
 perform pg_temp.check(public.build_paused_until(u) is not null,'five user-side failures pause builds');
 begin
   perform public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
   perform pg_temp.check(false,'paused account cannot start');
 exception when others then
   perform pg_temp.check(sqlerrm like '%BUILD_PAUSED%','paused account cannot start');
 end;
 update public.implementation_jobs set finished_at=now()-interval '4 hours' where user_id=u and status='failed';
 perform pg_temp.check(public.build_paused_until(u) is null,'pause lifts after 3 hours');

 -- OAuth state is single use and expires
 insert into public.oauth_states(state_hash,kind,user_id,payload,expires_at)
 values('h1','github',u,'{"a":1}','2999-01-01'),('h2','google',null,'{}',now()-interval '1 minute');
 perform pg_temp.check(public.take_oauth_state('h1','google') is null,'state is bound to its kind');
 t:=public.take_oauth_state('h1','github');
 perform pg_temp.check((t->>'userId')::uuid=u and t->'payload'->>'a'='1','state is returned once');
 perform pg_temp.check(public.take_oauth_state('h1','github') is null,'state cannot be reused');
 perform pg_temp.check(public.take_oauth_state('h2','google') is null,'expired state is rejected');

 -- Image clean-up: old reference image listed, newest successful build kept
 insert into public.design_contexts(project_id,user_id,screen_name,content,reference_path,updated_at)
 values(proj2,u,'Old','{}','refs/x/Old.png',now()-interval '8 days'),(proj2,u,'New','{}','refs/x/New.png',now());
 insert into public.implementation_jobs(id,user_id,project_id,screens,status,result,finished_at) values
  (gen_random_uuid(),u,proj2,'[{"screen":"Old"}]','completed','{"fidelity":{"screens":[{"name":"a","previewPath":"jobs/1/a.png"}]}}',now()-interval '40 days'),
  (gen_random_uuid(),u,proj2,'[{"screen":"New"}]','completed','{"fidelity":{"screens":[{"name":"b","previewPath":"jobs/2/b.png"}]}}',now()-interval '35 days');
 c:=public.image_cleanup_candidates(7,30,100);
 perform pg_temp.check(jsonb_array_length(c->'references')=1 and c->'references'->0->>'path'='refs/x/Old.png',
   'only the week-old reference image is due');
 perform pg_temp.check(jsonb_array_length(c->'jobs')=1 and c->'jobs'->0->'paths'->>0='jobs/1/a.png',
   'old previews are due, the newest successful build is kept');
 perform public.forget_job_images((c->'jobs'->0->>'jobId')::uuid);
 perform pg_temp.check((select (result->>'previewExpired')::boolean and result->'fidelity'->'screens'->0->>'previewPath' is null
   from public.implementation_jobs where id=(c->'jobs'->0->>'jobId')::uuid),'forgotten previews are marked expired');
 perform pg_temp.check(jsonb_array_length(public.image_cleanup_candidates(7,30,100)->'jobs')=0,'expired previews are not listed again');

 -- Admin stats
 t:=public.build_stats(1);
 perform pg_temp.check((t->>'cancelled')::int=2 and (t->>'failed')::int=6,'stats count cancelled and failed builds');
 perform pg_temp.check(t->'failuresByCode'->>'INVALID_API_KEY'='4','stats group failures by code');
end $s$;
rollback;
