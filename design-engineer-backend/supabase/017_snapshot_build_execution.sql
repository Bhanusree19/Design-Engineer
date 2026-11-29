-- Drain queued and running builds before deploying the matching runtime.
begin;

alter table public.implementation_jobs
  add column if not exists execution_stack text,
  add column if not exists execution_repo_context jsonb;

create or replace function public.snapshot_job_setup()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $snapshot$
declare p jsonb;
begin
  -- to_jsonb keeps this working on databases without the 004 model columns.
  select to_jsonb(x) into p from public.projects x where x.id = new.project_id and x.user_id = new.user_id;
  if p is null then return new; end if;
  new.repository     = coalesce(new.repository, p->>'repository');
  new.base_branch    = coalesce(new.base_branch, p->>'base_branch');
  new.coding_agent   = coalesce(new.coding_agent, p->>'coding_agent');
  new.model_provider = coalesce(new.model_provider, p->>'model_provider');
  new.model_id       = coalesce(new.model_id, p->>'model_id');
  new.execution_stack = p->>'stack';
  new.execution_repo_context = nullif(p->'repo_context', 'null'::jsonb);
  return new;
end;
$snapshot$;

create or replace function public.claim_metered_job(p_job uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare j public.implementation_jobs%rowtype;
begin
 select * into j from public.implementation_jobs where id=p_job for update;
 if not found or j.status<>'queued' then return null; end if;
 if not exists(select 1 from public.minute_reservations where job_id=p_job and state='reserved')
 then
   update public.implementation_jobs set status='failed',
     error='This job predates minute billing. Please approve a fresh job.',
     encrypted_access_token=null,finished_at=now() where id=p_job;
   return null;
 end if;
 update public.implementation_jobs set status='running',started_at=now(),
 updated_at=now() where id=p_job;
 update public.minute_reservations set state='running',started_at=now() where job_id=p_job;
 return jsonb_build_object('id',j.id,'user_id',j.user_id,'project_id',j.project_id,
  'screens',j.screens,'encrypted_access_token',j.encrypted_access_token,
  'repository',j.repository,'base_branch',j.base_branch,'coding_agent',j.coding_agent,
  'model_provider',j.model_provider,'model_id',j.model_id,
  'stack',j.execution_stack,'repo_context',j.execution_repo_context);
end;
$$;

commit;
