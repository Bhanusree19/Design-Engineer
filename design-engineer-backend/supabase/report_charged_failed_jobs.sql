-- Read-only review of historical failed builds with a settled charge.
-- Includes quota exhaustion so reviewers can apply the policy in effect at the time.
select j.id as job_id,
       j.user_id,
       j.project_id,
       j.created_at,
       j.finished_at,
       j.result->>'errorCode' as outcome,
       r.bucket,
       r.reserved_seconds,
       r.billed_seconds
from public.implementation_jobs j
join public.minute_reservations r on r.job_id = j.id
where j.status = 'failed'
  and r.state = 'finished'
  and r.billed_seconds > 0
order by j.finished_at desc, j.id;
