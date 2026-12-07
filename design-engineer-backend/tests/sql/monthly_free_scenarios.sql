-- Deployment 19 scenarios: monthly Free reset, reset dates, Figma tie,
-- reminders and problem reports. Rolled back at the end.
begin;
create or replace function pg_temp.check(ok boolean,label text) returns void
language plpgsql as $chk$
begin
 if not coalesce(ok,false) then raise exception 'FAILED: %',label; end if;
 raise notice 'ok - %',label;
end;
$chk$;

do $s$
declare u uuid:=gen_random_uuid(); u2 uuid:=gen_random_uuid(); u3 uuid:=gen_random_uuid();
  proj uuid; proj2 uuid; job uuid; b jsonb; r jsonb; rid uuid; fig text:=repeat('ab',32);
begin
 -- Signed up 45 days ago, on the 10th of a month at noon UTC.
 insert into auth.users(id,email,created_at) values
  (u,'a@example.com',date_trunc('month',now()-interval '45 days')+interval '9 days 12 hours'),
  (u2,'b@example.com',now()-interval '2 days'),
  (u3,'c@example.com','2026-01-31 10:00+00');
 insert into public.projects(user_id,name) values(u,'A') returning id into proj;
 insert into public.projects(user_id,name) values(u2,'B') returning id into proj2;

 -- Reset dates
 perform pg_temp.check(public.free_period_start(u3,'2026-03-01 00:00+00')='2026-02-28 10:00+00',
   'a 31st signup resets on the last day of a short month');
 perform pg_temp.check(public.free_period_end(u3,'2026-03-01 00:00+00')='2026-03-31 10:00+00',
   'and back on the 31st when the month has one');
 b:=public.minute_balance(u);
 perform pg_temp.check((b->>'resetsAt')::timestamptz>now() and (b->>'resetsAt')::timestamptz<=now()+interval '31 days',
   'Free balance says when it resets');
 perform pg_temp.check((b->>'periodStart')::timestamptz<=now(),'period start is in the past');

 -- Usage in an earlier month is wiped at the next balance read.
 update public.minute_wallets set free_used_seconds=2400,free_period_start=(b->>'periodStart')::timestamptz-interval '1 month' where user_id=u;
 b:=public.minute_balance(u);
 perform pg_temp.check((b->>'availableSeconds')::int=2400,'a new month gives 40 minutes again');
 update public.minute_wallets set free_used_seconds=1500 where user_id=u;
 b:=public.minute_balance(u);
 perform pg_temp.check((b->>'usedSeconds')::int=1500,'usage within the same month is kept');
 update public.minute_wallets set free_used_seconds=0 where user_id=u;

 -- One Free allowance per Figma login
 job:=public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40),fig);
 perform pg_temp.check(job is not null,'first account on a Figma login builds on Free');
 perform public.cancel_metered_job(job,u);
 begin
   perform public.create_metered_job(u2,proj2,'[{"screen":"Home"}]'::jsonb,repeat('x',40),fig);
   perform pg_temp.check(false,'second account on the same Figma login gets no Free minutes');
 exception when others then
   perform pg_temp.check(sqlerrm like '%FREE_ALREADY_USED%','second account on the same Figma login gets no Free minutes');
 end;
 job:=public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40),fig);
 perform pg_temp.check(job is not null,'the first account keeps building');
 perform public.cancel_metered_job(job,u);
 job:=public.create_metered_job(u2,proj2,'[{"screen":"Home"}]'::jsonb,repeat('x',40),null);
 perform pg_temp.check(job is not null,'older plugins without a Figma ID still build');
 perform public.cancel_metered_job(job,u2);

 -- Reminders: only within 3 days, once per period, only with 10+ minutes left
 r:=public.claim_minute_reminders(3,100);
 perform pg_temp.check(not exists(select 1 from jsonb_array_elements(r) x where (x->>'userId')::uuid=u2),
   'no reminder 28 days before the reset');
 update auth.users set created_at=now()-interval '1 month'+interval '2 days' where id=u2;
 r:=public.claim_minute_reminders(3,100);
 perform pg_temp.check(exists(select 1 from jsonb_array_elements(r) x where (x->>'userId')::uuid=u2 and (x->>'remainingMinutes')::int=40),
   'reminder 2 days before the reset, with minutes left');
 r:=public.claim_minute_reminders(3,100);
 perform pg_temp.check(not exists(select 1 from jsonb_array_elements(r) x where (x->>'userId')::uuid=u2),
   'the same reminder is not sent twice');

 -- Problem reports
 rid:=public.submit_problem_report(u,job,'x','1.0');
 perform pg_temp.check(false,'cannot attach another account''s build');
exception when others then
 if sqlerrm like 'FAILED:%' and sqlerrm not like '%another account%' then raise; end if;
 perform pg_temp.check(sqlerrm like '%JOB_NOT_FOUND%','cannot attach another account''s build');
end $s$;

do $r$
declare u uuid:=gen_random_uuid(); proj uuid; job uuid; rid uuid; i int;
begin
 insert into auth.users(id,email) values(u,'d@example.com');
 insert into public.projects(user_id,name) values(u,'D') returning id into proj;
 job:=public.create_metered_job(u,proj,'[{"screen":"Home"}]'::jsonb,repeat('x',40));
 rid:=public.submit_problem_report(u,job,'  Build failed with a blank screen  ','2.3.0');
 perform pg_temp.check((select message from public.problem_reports where id=rid)='Build failed with a blank screen',
   'report saved with the build ID, trimmed');
 for i in 1..4 loop perform public.submit_problem_report(u,null,'again',null); end loop;
 begin
   perform public.submit_problem_report(u,null,'sixth',null);
   perform pg_temp.check(false,'sixth report in an hour is refused');
 exception when others then
   perform pg_temp.check(sqlerrm like '%REPORT_LIMIT%','sixth report in an hour is refused');
 end;
end $r$;
do $t$
declare u uuid:=gen_random_uuid(); proj uuid; st jsonb;
begin
 insert into auth.users(id,email) values(u,'t@example.com');
 insert into public.projects(user_id,name) values(u,'T') returning id into proj;
 insert into public.implementation_jobs(id,user_id,project_id,screens,status,started_at,finished_at,result) values
  (gen_random_uuid(),u,proj,'[{"screen":"A"}]','completed',now()-interval '6 minutes',now(),'{"fidelity":{"timings":{"framework":"vite","installMs":40000,"buildMs":20000}}}'),
  (gen_random_uuid(),u,proj,'[{"screen":"B"}]','completed',now()-interval '10 minutes',now(),'{"fidelity":{"timings":{"framework":"vite","installMs":20000,"buildMs":10000}}}');
 st:=public.build_stats(1);
 perform pg_temp.check((st->'timingsByFramework'->'vite'->>'avgInstallSeconds')::numeric=30.0,'stats average install time by framework');
 perform pg_temp.check((st->>'avgBuildMinutes')::numeric=8.0,'stats average build length');
 perform pg_temp.check((st->>'openReports')::int>=0,'stats count open problem reports');
end $t$;
rollback;
