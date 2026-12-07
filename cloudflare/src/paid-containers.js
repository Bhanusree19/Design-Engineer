// Deployment 05: control-plane API Container + one execution Container per job.
// Queue messages carry ONLY a UUID; no bearer, model key, or screen context.
// Billing secrets and monthly plan IDs are forwarded only inside the backend container.
import { Container, getContainer } from '@cloudflare/containers';
import { env as secrets } from 'cloudflare:workers';
import { edgeRead, dailyMaintenance } from './edge-reads.js';

const PRIVATE_ENV_KEYS=[
  'SUPABASE_URL','SUPABASE_PUBLISHABLE_KEY','SUPABASE_SERVICE_ROLE_KEY',
  'GITHUB_CLIENT_ID','GITHUB_CLIENT_SECRET','ENCRYPTION_KEY','BACKEND_URL',
  'GATEWAY_SHARED_SECRET'
];
const JOB_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function missingConfig(values){
  return PRIVATE_ENV_KEYS.filter(key=>typeof values[key]!=='string'||!values[key].trim());
}
const backendEnv={
  PORT:'4000',
  NODE_ENV:'production',
  AGENT_OS_ISOLATION:'1',
  SUPABASE_URL:secrets.SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY:secrets.SUPABASE_PUBLISHABLE_KEY,
  SUPABASE_SERVICE_ROLE_KEY:secrets.SUPABASE_SERVICE_ROLE_KEY,
  GITHUB_CLIENT_ID:secrets.GITHUB_CLIENT_ID,
  GITHUB_CLIENT_SECRET:secrets.GITHUB_CLIENT_SECRET,
  ENCRYPTION_KEY:secrets.ENCRYPTION_KEY,
  BACKEND_URL:secrets.BACKEND_URL,
  GATEWAY_SHARED_SECRET:secrets.GATEWAY_SHARED_SECRET,
  RAZORPAY_KEY_ID:secrets.RAZORPAY_KEY_ID,
  RAZORPAY_KEY_SECRET:secrets.RAZORPAY_KEY_SECRET,
  RAZORPAY_WEBHOOK_SECRET:secrets.RAZORPAY_WEBHOOK_SECRET,
  RAZORPAY_PLUS_PLAN_ID:secrets.RAZORPAY_PLUS_PLAN_ID,
  RAZORPAY_STUDIO_PLAN_ID:secrets.RAZORPAY_STUDIO_PLAN_ID,
  ADMIN_EMAILS:secrets.ADMIN_EMAILS,
  ADMIN_USER_IDS:secrets.ADMIN_USER_IDS,
  FIDELITY_CHECK:secrets.FIDELITY_CHECK
};
export class DesignEngineerContainer extends Container {
  defaultPort=4000;
  // Sign-in state is in Supabase now, so the API container can sleep soon after
  // the last request. A Codex device sign-in keeps it awake by polling.
  sleepAfter='5m';
  envVars={...backendEnv,DESIGN_ENGINEER_ROLE:'api'};
}
export class DesignEngineerJobContainer extends Container {
  defaultPort=4000;
  sleepAfter='18m';
  envVars={...backendEnv,DESIGN_ENGINEER_ROLE:'job'};

  async stopIfRunning() {
    if (this.ctx.container.running) await this.destroy();
  }
}
export function isAllowedRoute(path){
  return path==='/healthz'||path==='/auth'||path.startsWith('/auth/')||
    path==='/api'||path.startsWith('/api/')||path==='/billing'||
    path.startsWith('/billing/');
}
function jsonError(message,status,code){
  return Response.json({error:message,code},{status,headers:{'cache-control':'no-store'}});
}
function toApiRequest(request,env,urlOverride){
  const headers=new Headers(request.headers);
  headers.set('x-design-engineer-gateway',env.GATEWAY_SHARED_SECRET);
  // Do not allow external callers to smuggle internal dispatch credentials.
  headers.delete('x-design-engineer-internal-job');
  headers.delete('x-design-engineer-job-submit');
  headers.delete('cf-connecting-ip');
  headers.delete('cf-ray');
  headers.delete('x-forwarded-host');
  headers.delete('x-forwarded-proto');
  return new Request(urlOverride||request,{method:request.method,
    headers,body:['GET','HEAD'].includes(request.method)?undefined:request.body,
    ...(request.body?{duplex:'half'}:{})});
}
function safeResponse(response){
  const headers=new Headers(response.headers);
  headers.set('cache-control','no-store');
  return new Response(response.body,{status:response.status,headers});
}
// Figma runs plugin UI in a sandbox with Origin: null. The API is authenticated
// using Bearer tokens (not cross-origin cookies), so wildcard origin is safe
// and avoids relying on the caller-controlled Origin request header. Apply
// CORS even to errors generated at the edge, including queued-job responses.
const CORS_HEADERS={
  'Access-Control-Allow-Origin':'*',
  'Access-Control-Allow-Methods':'GET, HEAD, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':'Authorization, Content-Type',
  'Access-Control-Max-Age':'86400'
};
function withCors(response){
  const headers=new Headers(response.headers);
  for(const [key,value] of Object.entries(CORS_HEADERS))headers.set(key,value);
  return new Response(response.body,{status:response.status,headers});
}
export async function route(request,env,apiContainer,jobContainer){
  // Preflight must never start a Container or create an implementation job.
  if(request.method==='OPTIONS' && isAllowedRoute(new URL(request.url).pathname))
    return withCors(new Response(null,{status:204}));
  return withCors(await routeInternal(request,env,apiContainer,jobContainer));
}
// Per-user (or per-IP when signed out) limits, checked before any container
// or database work. Missing bindings (local dev) mean no limit.
async function rateLimited(request,env,url){
  const auth=request.headers.get('authorization')||'';
  const ip=request.headers.get('cf-connecting-ip')||'unknown';
  let key='ip:'+ip;
  if(auth){
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(auth));
    key='tok:'+[...new Uint8Array(digest).slice(0,12)].map(b=>b.toString(16).padStart(2,'0')).join('');
  }
  const isBuild=request.method==='POST'&&(url.pathname==='/api/screens/implement'||url.pathname==='/api/jobs');
  const limiter=isBuild?env.BUILD_LIMITER:env.API_LIMITER;
  if(!limiter?.limit)return false;
  try{ return !(await limiter.limit({key})).success; }catch{ return false; }
}
const RETIRED_ROUTES=new Set(['/auth/signup','/auth/signin']);
async function routeInternal(request,env,apiContainer=(binding)=>
  getContainer(binding,'design-engineer-api-v05'),
  jobContainer=(binding,id)=>getContainer(binding,id)){
  const url=new URL(request.url);
  if(url.pathname==='/__edge/health')return Response.json({
    ok:true,service:'design-engineer-cloudflare-containers',runtime:'workers-paid',
    execution:'per-job-container',queueConnected:!!env.JOBS_QUEUE
  },{headers:{'cache-control':'no-store'}});
  if(!isAllowedRoute(url.pathname))return jsonError('Route not found.',404,'NOT_FOUND');
  if(RETIRED_ROUTES.has(url.pathname)&&env.ALLOW_PASSWORD_AUTH!=='1')
    return jsonError('Email sign-in has been retired. Continue with Google.',410,'PASSWORD_AUTH_RETIRED');
  if(await rateLimited(request,env,url))
    return new Response(JSON.stringify({error:'Too many requests. Wait a minute and try again.',code:'RATE_LIMITED'}),
      {status:429,headers:{'content-type':'application/json','retry-after':'60','cache-control':'no-store'}});
  if(env.BUILD_DISPATCH_PAUSED==='1'&&request.method==='POST'&&
     (url.pathname==='/api/screens/implement'||url.pathname==='/api/jobs'))
    return jsonError('Build dispatch is temporarily paused.',503,'BUILD_DISPATCH_PAUSED');
  const missing=missingConfig(env);
  if(missing.length)return jsonError(
    'Cloudflare container secrets missing: '+missing.join(', '),503,'CLOUDFLARE_CONFIG_MISSING');
  try{
    const direct=await edgeRead(request,env,fetch,{
      stopJob:(jobId)=>jobContainer(env.JOB_CONTAINER,'job-'+jobId).stopIfRunning()});
    if(direct)return direct;
    const container=apiContainer(env.BACKEND_CONTAINER);
    if(url.pathname==='/api/screens/implement'&&request.method==='POST'){
      if(!env.JOBS_QUEUE)return jsonError('Job queue is unavailable.',503,'QUEUE_UNAVAILABLE');
      // Control-plane container verifies Supabase JWT, project and screen
      // ownership and stores encrypted job credentials in development Supabase.
      const submitUrl=new URL(request.url);
      submitUrl.pathname='/api/jobs';
      const submitRequest=toApiRequest(request,env,submitUrl.toString());
      submitRequest.headers.set('x-design-engineer-job-submit',env.GATEWAY_SHARED_SECRET);
      const submitted=await container.fetch(submitRequest);
      if(!submitted.ok)return safeResponse(submitted);
      const data=await submitted.json();
      if(!JOB_ID.test(data?.jobId||''))
        return jsonError('Job record was not created.',502,'JOB_CREATE_FAILED');
      try {
        await env.JOBS_QUEUE.send({jobId:data.jobId});
      }catch {
        // A persisted job reserves paid minutes. Release that reservation
        // immediately if the Queue cannot dispatch it, instead of blocking
        // the user until the stale-job cron eventually runs.
        try{
          await fetch(new URL('/rest/v1/rpc/finish_metered_job',env.SUPABASE_URL),{
            method:'POST',
            headers:{apikey:env.SUPABASE_SERVICE_ROLE_KEY,
              Authorization:'Bearer '+env.SUPABASE_SERVICE_ROLE_KEY,
              'Content-Type':'application/json'},
            body:JSON.stringify({p_job:data.jobId,p_status:'failed',p_result:null,
              p_error:'Queue dispatch unavailable; please retry.'})
          });
        }catch{console.warn('[Design Engineer] Deferred reservation cleanup for failed dispatch');}
        return jsonError('Queue dispatch unavailable. Please retry.',503,'JOB_DISPATCH_FAILED');
      }
      return Response.json({jobId:data.jobId,status:'queued'},{status:202,
        headers:{'cache-control':'no-store'}});
    }
    return safeResponse(await container.fetch(toApiRequest(request,env)));
  }catch(error){
    console.error('[Design Engineer] API container proxy error',error?.name||'unknown');
    return jsonError('Backend is starting or unavailable. Retry shortly.',503,'CONTAINER_UNAVAILABLE');
  }
}
export async function consume(batch,env,jobContainer=(binding,id)=>getContainer(binding,id),fetchImpl=fetch){
  for(const message of batch.messages){
    const jobId=message.body?.jobId;
    if(!JOB_ID.test(jobId||'')){
      message.ack();
      continue;
    }
    if(env.BUILD_DISPATCH_PAUSED==='1'||missingConfig(env).length){
      message.retry({delaySeconds:30});
      continue;
    }
    try {
      const lookup=new URL('/rest/v1/implementation_jobs',env.SUPABASE_URL);
      lookup.searchParams.set('id','eq.'+jobId);
      lookup.searchParams.set('select','status');
      const key=env.SUPABASE_SERVICE_ROLE_KEY;
      const existing=await fetchImpl(lookup,{
        headers:{apikey:key,Authorization:'Bearer '+key},
        signal:AbortSignal.timeout(10000)
      });
      if(!existing.ok)throw new Error('Job status unavailable');
      const [record]=await existing.json();
      // The database claim remains authoritative for concurrent deliveries.
      if(record?.status!=='queued'){
        message.ack();
        continue;
      }
      // Unique Durable Object ID -> isolated Cloudflare Container instance.
      // Each message starts its OWN container; no global running-job lock.
      const url=new URL('/internal/jobs/execute',env.BACKEND_URL);
      const dispatched=await jobContainer(env.JOB_CONTAINER,'job-'+jobId).fetch(
        new Request(url.toString(),{method:'POST',
          headers:{'Content-Type':'application/json',
            'x-design-engineer-gateway':env.GATEWAY_SHARED_SECRET,
            'x-design-engineer-internal-job':env.GATEWAY_SHARED_SECRET},
          body:JSON.stringify({jobId})
        })
      );
      if(!dispatched.ok)throw new Error('Job container could not accept dispatch');
      message.ack();
    }catch(error){
      console.warn('[Design Engineer] Job dispatch retry',error?.name||'unknown');
      message.retry({delaySeconds:30});
    }
  }
}
// Reconcile expired queued/running jobs via the SAME transactional RPC as
// normal job termination. A raw UPDATE would strand quota reservations.
export async function reconcileStaleJobs(env,fetchImpl=fetch,
  jobContainer=(binding,id)=>getContainer(binding,id)){
  if(!env.SUPABASE_URL||!env.SUPABASE_SERVICE_ROLE_KEY)return;
  const key=env.SUPABASE_SERVICE_ROLE_KEY;
  const base=new URL('/rest/v1/implementation_jobs',env.SUPABASE_URL).toString();
  const auth={apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json'};
  for(const [status,field,ageMinutes] of [
    ['running','started_at',18],
    ['queued','created_at',20]
  ]){
    const cutoff=new Date(Date.now()-ageMinutes*60000).toISOString();
    const lookup=base+'?status=eq.'+status+'&'+field+'=lt.'+
      encodeURIComponent(cutoff)+'&select=id&limit=100';
    const records=await fetchImpl(lookup,{headers:auth});
    if(!records.ok){
      console.warn('[Design Engineer] Cannot inspect expired jobs',status,records.status);
      continue;
    }
    for(const job of await records.json()){
      if(!JOB_ID.test(job?.id||''))continue;
      const final=await fetchImpl(new URL('/rest/v1/rpc/reconcile_expired_metered_job',
        env.SUPABASE_URL).toString(),{method:'POST',headers:auth,
        body:JSON.stringify({p_job:job.id,p_expected_status:status,p_cutoff:cutoff,
          p_error:status==='queued'?'Job expired in queue. Please approve again.':
            'Job timed out. Please approve again.'})});
      if(!final.ok){
        console.warn('[Design Engineer] Cannot finalize expired job',final.status);
        continue;
      }
      if(status==='running'&&(await final.json())===true){
        try{
          await jobContainer(env.JOB_CONTAINER,'job-'+job.id).stopIfRunning();
        }catch{
          console.warn('[Design Engineer] Could not stop expired job container',job.id);
        }
      }
    }
  }
}
export async function reconcileDeadLetters(batch,env,fetchImpl=fetch){
  for(const message of batch.messages){
    const jobId=message.body?.jobId;
    if(!JOB_ID.test(jobId||'')){
      message.ack();
      continue;
    }
    const key=env.SUPABASE_SERVICE_ROLE_KEY;
    try{
      if(!key||!env.SUPABASE_URL)throw new Error('Missing reconciliation configuration');
      const response=await fetchImpl(new URL('/rest/v1/rpc/reconcile_expired_metered_job',env.SUPABASE_URL),{
        method:'POST',
        headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json'},
        signal:AbortSignal.timeout(10000),
        body:JSON.stringify({p_job:jobId,p_expected_status:'queued',p_cutoff:new Date().toISOString(),
          p_error:'Job dispatch retries were exhausted. Please approve again.'})
      });
      if(!response.ok)throw new Error('Dead letter reconciliation failed');
      message.ack();
    }catch{
      console.warn('[Design Engineer] Dead letter reconciliation failed',jobId);
      message.retry({delaySeconds:60});
    }
  }
}

// 21:17 UTC = 02:47 IST, a quiet hour. Must match wrangler.jsonc triggers.
export const MAINTENANCE_CRON='17 21 * * *';
export default {
  fetch(request,env){return route(request,env)},
  queue(batch,env){
    return batch.queue==='design-engineer-v05-jobs-dlq'
      ?reconcileDeadLetters(batch,env):consume(batch,env);
  },
  scheduled(controller,env,ctx){
    ctx.waitUntil(controller.cron===MAINTENANCE_CRON?dailyMaintenance(env):reconcileStaleJobs(env));
  }
};
