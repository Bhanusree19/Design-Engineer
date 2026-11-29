-- Fence stale cleanup against a claim that follows the cron's initial read.
begin;

create or replace function public.reconcile_expired_metered_job(
  p_job uuid, p_expected_status text, p_cutoff timestamptz, p_error text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform 1
  from public.implementation_jobs
  where id = p_job and status = p_expected_status
    and case status
      when 'running' then started_at < p_cutoff
      when 'queued' then created_at < p_cutoff
      else false
    end
  for update;

  if not found then return false; end if;
  return public.fail_stale_metered_job(p_job, p_error);
end
$$;

revoke all on function public.reconcile_expired_metered_job(uuid,text,timestamptz,text)
  from public, anon, authenticated;
grant execute on function public.reconcile_expired_metered_job(uuid,text,timestamptz,text)
  to service_role;

commit;
