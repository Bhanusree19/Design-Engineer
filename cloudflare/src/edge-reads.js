
/* Requests the Worker answers itself, without waking the 4 GiB API container.
 * Everything the plugin reads when it opens (account, projects, links, builds,
 * model, balance, job status) is a database read. Reads of user-owned rows go
 * to Supabase with the user's own token, so row-level security still applies;
 * service-role calls always filter by the verified user ID and never forward
 * user-supplied filters. Anything not handled here falls through (null). */

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_PATH=/^jobs\/[0-9a-f-]{36}\/[A-Za-z0-9._-]{1,80}\.png$/;
const START_BUFFER_SECONDS=10;
const LINK_FIELDS='id,project_id,repository,branch,app_root,stack,stack_source,repo_context,is_default,last_checked_at,created_at,updated_at';
const IMAGE_BUCKET='design-engineer-images';

function respond(data,status=200){
  return Response.json(data,{status,headers:{'cache-control':'no-store'}});
}
function list(value,lower){
  return String(value||'').split(',').map(v=>lower?v.trim().toLowerCase():v.trim()).filter(Boolean);
}
export function isAdminUser(env,user){
  if(!user)return false;
  if(user.id&&list(env.ADMIN_USER_IDS).includes(user.id))return true;
  const email=typeof user.email==='string'?user.email.trim().toLowerCase():'';
  return !!email&&list(env.ADMIN_EMAILS,true).includes(email);
}
function toLink(row){
  return {id:row.id,projectId:row.project_id,repository:row.repository,branch:row.branch,
    appRoot:row.app_root||'',stack:row.stack||null,stackSource:row.stack_source||null,
    repoContext:row.repo_context||null,isDefault:!!row.is_default,
    lastCheckedAt:row.last_checked_at||null,createdAt:row.created_at};
}

function client(env,fetchImpl,token){
  const base=env.SUPABASE_URL.replace(/\/+$/,'');
  const service={apikey:env.SUPABASE_SERVICE_ROLE_KEY,authorization:'Bearer '+env.SUPABASE_SERVICE_ROLE_KEY};
  const asUser={apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:token};
  async function call(path,{headers,body,method}){
    const r=await fetchImpl(base+'/rest/v1/'+path,{method:method||(body===undefined?'GET':'POST'),
      headers:{...headers,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    if(!r.ok)throw Error('Database unavailable');
    const text=await r.text();
    return text?JSON.parse(text):null;
  }
  return {
    base,service,
    db:(path,body)=>call(path,{headers:service,body}),
    user:(path)=>call(path,{headers:asUser}),
    async image(path){
      if(!IMAGE_PATH.test(path||''))return null;
      const r=await fetchImpl(base+'/storage/v1/object/authenticated/'+IMAGE_BUCKET+'/'+path,{headers:service});
      if(!r.ok)return null;
      const bytes=new Uint8Array(await r.arrayBuffer());
      let s='';for(let i=0;i<bytes.length;i+=0x8000)s+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
      return btoa(s);
    }
  };
}

async function verify(request,env,fetchImpl){
  const token=request.headers.get('authorization')||'';
  if(!/^Bearer \S+$/.test(token))return {error:respond({error:'Missing access token'},401)};
  const verified=await fetchImpl(env.SUPABASE_URL.replace(/\/+$/,'')+'/auth/v1/user',
    {headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:token}});
  if(verified.status===401||verified.status===403)
    return {error:respond({error:'Invalid or expired access token',code:'AUTH_EXPIRED'},401)};
  if(!verified.ok)throw Error('Authentication unavailable');
  const user=await verified.json();
  if(!UUID.test(user.id||''))return {error:respond({error:'Invalid account'},401)};
  return {user,token};
}

// Previews and heatmaps are stored as objects; the plugin still receives
// base64 so it needs no change and no extra network permission.
async function inlineImages(screens,db,admin){
  return Promise.all((screens||[]).map(async(s)=>{
    const out={...s};
    if(!out.previewPng&&out.previewPath)out.previewPng=await db.image(out.previewPath).catch(()=>null);
    if(admin&&!out.heatmapPng&&out.heatmapPath)out.heatmapPng=await db.image(out.heatmapPath).catch(()=>null);
    delete out.previewPath;delete out.heatmapPath;
    return out;
  }));
}

const READS=[
  ['GET',/^\/healthz$/,'health'],
  ['GET',/^\/api\/billing\/status$/,'billingStatus'],
  ['GET',/^\/api\/billing\/history$/,'billingHistory'],
  ['GET',/^\/api\/jobs\/([0-9a-f-]{36})$/i,'job'],
  ['POST',/^\/api\/jobs\/([0-9a-f-]{36})\/cancel$/i,'cancel'],
  ['GET',/^\/auth\/me$/,'me'],
  ['GET',/^\/api\/github\/status$/,'githubStatus'],
  ['GET',/^\/auth\/codex\/status$/,'codexStatus'],
  ['GET',/^\/api\/projects$/,'projects'],
  ['GET',/^\/api\/projects\/([0-9a-f-]{36})$/i,'project'],
  ['GET',/^\/api\/projects\/([0-9a-f-]{36})\/repos$/i,'repos'],
  ['GET',/^\/api\/projects\/([0-9a-f-]{36})\/builds$/i,'builds'],
  ['GET',/^\/api\/account\/model$/,'accountModel'],
  ['GET',/^\/api\/models\/connections$/,'connections'],
  ['GET',/^\/api\/admin\/stats$/,'adminStats'],
  ['POST',/^\/api\/support\/report$/,'report'],
  ['GET',/^\/api\/admin\/reports$/,'adminReports'],
  ['POST',/^\/auth\/refresh$/,'refresh'],
  ['GET',/^\/api\/repos\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/branches$/,'branchCheck'],
];

/** Returns a Response for edge-handled routes, or null to use the API container.
 *  `stopJob(jobId)` stops a cancelled build's container (injected for tests). */
export async function edgeRead(request,env,fetchImpl=fetch,{stopJob}={}){
  const url=new URL(request.url),path=url.pathname;
  let name=null,param=null;
  for(const [method,re,n] of READS){
    const m=request.method===method&&re.exec(path);
    if(m){name=n;param=m[1]||null;var param2=m[2]||null;break;}
  }
  if(!name)return null;
  if(name==='health')return respond({ok:true,service:'design-engineer-backend'});
  if(name==='refresh')return refreshSession(request,env,fetchImpl);
  // Only the single-branch sync check runs here; the full list stays in the container.
  if(name==='branchCheck'&&!url.searchParams.get('branch'))return null;
  if(param&&name!=='branchCheck'&&!UUID.test(param))return respond({error:'Not found.'},404);
  try{
    const auth=await verify(request,env,fetchImpl);
    if(auth.error)return auth.error;
    const {user}=auth;
    const db=client(env,fetchImpl,auth.token);
    const uid=encodeURIComponent(user.id);
    const admin=isAdminUser(env,user);

    switch(name){
    case 'job':{
      const rows=await db.db('implementation_jobs?id=eq.'+encodeURIComponent(param)+'&user_id=eq.'+uid+'&select=id,status,result,error,created_at,started_at,finished_at&limit=1');
      const job=rows[0];if(!job)return respond({error:'Implementation job not found.'},404);
      let result=job.result||null;
      if(result?.fidelity){
        const {fidelity,...rest}=result;
        const screens=await inlineImages(fidelity.screens,db,admin);
        const shown=screens.filter(s=>s.previewPng).map(s=>({name:s.name,imagePng:s.previewPng}));
        result={...rest,preview:{status:shown.length?'ready':result.previewExpired?'expired':'unavailable',screens:shown}};
        if(admin)result.fidelity={...fidelity,screens:screens.map(({previewPng,...s})=>s)};
      }
      return respond({id:job.id,status:job.status,result,error:job.error||null,createdAt:job.created_at,startedAt:job.started_at||null,finishedAt:job.finished_at||null});
    }
    case 'cancel':{
      const outcome=await db.db('rpc/cancel_metered_job',{p_job:param,p_user:user.id});
      if(outcome==='not_found')return respond({error:'Implementation job not found.'},404);
      if(outcome!=='cancelled')return respond({error:'Build has already ended.',code:'BUILD_ENDED'},409);
      // Stop the container now instead of waiting for its next meter check.
      if(stopJob)await stopJob(param).catch(()=>console.warn('[Design Engineer] Cancelled build container stop deferred',param));
      return respond({id:param,status:'cancelled'});
    }
    case 'billingHistory':{
      const data=await db.db('rpc/billing_history',{p_user:user.id,p_limit:20});
      return respond({builds:Array.isArray(data?.builds)?data.builds:[],payments:Array.isArray(data?.payments)?data.payments:[]});
    }
    case 'billingStatus':{
      await db.db('rpc/expire_paid_membership',{p_user:user.id});
      const [usage,plans,subs,renewals,pausedUntil]=await Promise.all([
        db.db('rpc/minute_balance',{p_user:user.id}),
        db.db('plans?is_active=eq.true&slug=in.(free,plus,studio)&select=slug,name,build_minutes,price_inr,currency,features,sort_order&order=sort_order.asc'),
        db.db('user_subscriptions?user_id=eq.'+uid+'&select=plan_slug,status,expires_at&limit=1'),
        db.db('recurring_subscriptions?user_id=eq.'+uid+'&select=plan_slug,status,cancel_at_period_end&order=created_at.desc&limit=15'),
        db.db('rpc/build_paused_until',{p_user:user.id}).catch(()=>null)
      ]);
      const sub=subs[0],r=renewals.find(x=>['created','authenticated','active','pending','halted'].includes(x.status))||renewals[0];
      const expired=!!sub&&['plus','studio'].includes(sub.plan_slug)&&!!sub.expires_at&&Date.parse(sub.expires_at)<=Date.now();
      const paymentsEnabled=!!(env.RAZORPAY_KEY_ID&&env.RAZORPAY_KEY_SECRET&&env.RAZORPAY_WEBHOOK_SECRET);
      return respond({usage,plans,paymentsEnabled,minStartSeconds:600,buildsPausedUntil:pausedUntil||null,
        recurringEnabled:paymentsEnabled&&!!(env.RAZORPAY_PLUS_PLAN_ID&&env.RAZORPAY_STUDIO_PLAN_ID),
        renewal:r?{plan:r.plan_slug,status:r.status,autoRenew:!r.cancel_at_period_end&&r.status==='active',cancelAtPeriodEnd:r.cancel_at_period_end}:null,
        membership:{expired,previousPlan:expired?sub.plan_slug:null,periodEnd:sub?.expires_at||null}});
    }
    case 'githubStatus':{
      const row=(await db.user('github_connections?user_id=eq.'+uid+'&select=github_username,access_token_encrypted&limit=1'))?.[0];
      const connected=!!row?.access_token_encrypted;
      return respond({connected,githubUser:connected?row.github_username:null});
    }
    case 'codexStatus':{
      const row=(await db.user('codex_accounts?user_id=eq.'+uid+'&select=codex_email,credential_reference&limit=1'))?.[0];
      if(row?.credential_reference)return respond({connected:true,codexUser:row.codex_email||'Codex connected',credentialsSaved:true});
      return respond({connected:false,codexUser:row?.codex_email||null,credentialsSaved:!!row});
    }
    case 'me':{
      const [profiles,github,projects,codex]=await Promise.all([
        db.user('profiles?id=eq.'+uid+'&select=*&limit=1'),
        db.user('github_connections?user_id=eq.'+uid+'&select=github_username,access_token_encrypted&limit=1'),
        db.user('projects?user_id=eq.'+uid+'&order=created_at.desc&select=*'),
        db.user('codex_accounts?user_id=eq.'+uid+'&select=codex_email,credential_reference&limit=1')
      ]);
      const gh=github?.[0],cx=codex?.[0],codexSaved=!!cx?.credential_reference;
      return respond({
        user:{id:user.id,email:user.email,created_at:user.created_at},
        profile:profiles?.[0]||null,
        github:{connected:!!gh?.access_token_encrypted,githubUser:gh?.access_token_encrypted?gh.github_username:null},
        projects:Array.isArray(projects)?projects:[],
        isAdmin:admin,
        codex:codexSaved?{connected:true,codexUser:cx.codex_email||'Codex connected'}
          :{connected:false,codexUser:null,credentialsSaved:codexSaved}
      });
    }
    case 'projects':{
      const rows=await db.user('projects?user_id=eq.'+uid+'&order=created_at.desc&select=*');
      return respond({projects:Array.isArray(rows)?rows:[]});
    }
    case 'project':{
      const project=(await db.user('projects?id=eq.'+param+'&user_id=eq.'+uid+'&select=*&limit=1'))?.[0];
      if(!project)return respond({error:'Project not found.'},404);
      const contexts=await db.user('design_contexts?project_id=eq.'+param+'&select=screen_name,updated_at');
      return respond({project,fetchedScreens:Array.isArray(contexts)?contexts:[]});
    }
    case 'repos':{
      const project=(await db.user('projects?id=eq.'+param+'&user_id=eq.'+uid+'&select=id,repository,base_branch&limit=1'))?.[0];
      if(!project)return respond({error:'Project not found.',code:'PROJECT_NOT_FOUND'},404);
      const rows=(await db.user('project_repos?project_id=eq.'+param+'&select='+LINK_FIELDS+'&order=is_default.desc,created_at.asc'))||[];
      const active=rows.find(r=>r.repository===project.repository&&r.branch===project.base_branch);
      return respond({links:rows.map(toLink),activeLinkId:active?active.id:null});
    }
    case 'builds':{
      const project=(await db.user('projects?id=eq.'+param+'&user_id=eq.'+uid+'&select=id&limit=1'))?.[0];
      if(!project)return respond({error:'Project not found.',code:'PROJECT_NOT_FOUND'},404);
      const [jobs,history]=await Promise.all([
        db.db('implementation_jobs?user_id=eq.'+uid+'&project_id=eq.'+param+'&select=id,status,error,result,created_at,started_at,finished_at,repository,base_branch,coding_agent,model_provider,model_id&order=created_at.desc&limit=30'),
        db.db('rpc/billing_history',{p_user:user.id,p_limit:50}).catch(()=>null)
      ]);
      const billed={};for(const b of history?.builds||[])billed[b.jobId]=b;
      const builds=(jobs||[]).map(j=>{
        const b=billed[j.id],result=j.result&&typeof j.result==='object'?j.result:{};
        return {jobId:j.id,status:j.status,repository:j.repository||null,branch:j.base_branch||null,
          agent:j.coding_agent||null,provider:j.model_provider||null,model:j.model_id||null,
          screenCount:b?b.screenCount:null,billedSeconds:b?b.billedSeconds:null,
          pullRequestUrl:result.pullRequestUrl||result.prUrl||result.pr_url||null,
          fidelity:admin&&result.fidelity&&result.fidelity.status==='measured'
            ?{score:result.fidelity.score,grade:result.fidelity.grade,target:result.fidelity.target}:null,
          error:j.error?String(j.error).slice(0,160):null,
          createdAt:j.created_at,startedAt:j.started_at||null,finishedAt:j.finished_at||null};
      });
      return respond({builds,startBufferSeconds:START_BUFFER_SECONDS});
    }
    case 'accountModel':{
      const row=(await db.user('profiles?id=eq.'+uid+'&select=ai_agent,ai_provider,ai_model&limit=1'))?.[0];
      return respond({model:row?.ai_agent?{agent:row.ai_agent,provider:row.ai_provider,model:row.ai_model||null}:null});
    }
    case 'connections':{
      const rows=await db.db('model_connections?user_id=eq.'+uid+'&select=provider,status,updated_at');
      return respond({connections:(rows||[]).map(r=>({provider:r.provider,status:r.status,updatedAt:r.updated_at||null}))});
    }
    case 'report':{
      let body={};try{body=await request.json();}catch{body={};}
      const message=typeof body.message==='string'?body.message.trim():'';
      if(!message)return respond({error:'Describe the problem first.',code:'REPORT_EMPTY'},400);
      if(message.length>2000)return respond({error:'Keep the description under 2,000 characters.',code:'REPORT_TOO_LONG'},400);
      const jobId=typeof body.jobId==='string'&&UUID.test(body.jobId)?body.jobId:null;
      const version=typeof body.version==='string'?body.version.slice(0,40):null;
      try{
        const id=await db.db('rpc/submit_problem_report',{p_user:user.id,p_job:jobId,p_message:message,p_version:version});
        return respond({id,status:'received'},201);
      }catch{
        // The RPC raises JOB_NOT_FOUND or REPORT_LIMIT; PostgREST turns both into a 400.
        return respond({error:'Could not send the report. You can send up to 5 an hour, about your own builds.',code:'REPORT_REFUSED'},429);
      }
    }
    case 'adminReports':{
      if(!admin)return respond({error:'Not found.'},404);
      const rows=await db.db('problem_reports?status=eq.open&select=id,user_id,job_id,message,plugin_version,created_at&order=created_at.desc&limit=100');
      return respond({reports:rows||[]});
    }
    case 'branchCheck':{
      const branch=url.searchParams.get('branch');
      if(!branch||branch.length>250)return respond({error:'Invalid branch.'},400);
      const row=(await db.user('github_connections?user_id=eq.'+uid+'&select=access_token_encrypted&limit=1'))?.[0];
      let token=null;
      try{token=row?.access_token_encrypted?await decryptText(row.access_token_encrypted,env.ENCRYPTION_KEY):null;}catch{token=null;}
      if(!token)return respond({error:'GitHub is not connected. Connect GitHub in the plugin first.',code:'GITHUB_REAUTH_REQUIRED'},401);
      const r=await fetchImpl('https://api.github.com/repos/'+encodeURIComponent(param)+'/'+encodeURIComponent(param2)+'/branches/'+encodeURIComponent(branch),
        {headers:{Accept:'application/json',Authorization:'Bearer '+token,'User-Agent':'design-engineer-plugin'}});
      if(r.status===401)return respond({error:'GitHub authorization expired or was revoked. Reconnect GitHub in the plugin.',code:'GITHUB_REAUTH_REQUIRED'},401);
      if(r.status===404)return respond({branches:[]});
      const data=await r.json().catch(()=>null);
      if(r.ok&&data?.name===branch)return respond({branches:[{name:data.name}]});
      return respond({error:'Unexpected GitHub response'},r.status===403?403:502);
    }
    case 'adminStats':{
      if(!admin)return respond({error:'Not found.'},404);
      const days=Math.min(90,Math.max(1,Number(url.searchParams.get('days'))||1));
      return respond(await db.db('rpc/build_stats',{p_days:days}));
    }
    }
    return null;
  }catch{return respond({error:'Service unavailable. Please retry.'},503);}
}

/* Renews the plugin's sign-in with Supabase directly: the most common request
 * when the plugin opens, so it must never wake a container. Same response as
 * the backend's /auth/refresh. */
async function refreshSession(request,env,fetchImpl){
  let body={};try{body=await request.json();}catch{body={};}
  const refreshToken=typeof body.refreshToken==='string'?body.refreshToken:'';
  if(!refreshToken)return respond({error:'refreshToken is required.'},400);
  try{
    const r=await fetchImpl(env.SUPABASE_URL.replace(/\/+$/,'')+'/auth/v1/token?grant_type=refresh_token',{method:'POST',
      headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,'content-type':'application/json'},body:JSON.stringify({refresh_token:refreshToken})});
    if(r.status>=400&&r.status<500)return respond({error:'Your session expired. Please sign in again.',code:'AUTH_EXPIRED'},401);
    if(!r.ok)throw Error('Authentication unavailable');
    const s=await r.json();
    if(!s?.access_token||!s?.user?.id)return respond({error:'Your session expired. Please sign in again.',code:'AUTH_EXPIRED'},401);
    return respond({accessToken:s.access_token,refreshToken:s.refresh_token,
      user:{id:s.user.id,email:s.user.email,created_at:s.user.created_at}});
  }catch{return respond({error:'Service unavailable. Please retry.'},503);}
}

/* Reads values the backend encrypted (AES-256-GCM, "iv:tag:data" in base64).
 * The key is derived exactly as the backend does from ENCRYPTION_KEY. */
const b64=(v)=>Uint8Array.from(atob(v),c=>c.charCodeAt(0));
export async function decryptText(payload,rawKey){
  const [iv,tag,data]=String(payload||'').split(':');
  if(!iv||!tag||!data||!rawKey)throw Error('Malformed encrypted payload');
  const keyBytes=/^[0-9a-fA-F]{64}$/.test(rawKey)
    ?Uint8Array.from(rawKey.match(/../g),h=>parseInt(h,16))
    :new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(rawKey)));
  const key=await crypto.subtle.importKey('raw',keyBytes,'AES-GCM',false,['decrypt']);
  const d=b64(data),t=b64(tag),joined=new Uint8Array(d.length+t.length);joined.set(d);joined.set(t,d.length);
  return new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:b64(iv),tagLength:128},key,joined));
}

/** Daily: delete expired images and flag a falling build success rate. */
export async function dailyMaintenance(env,fetchImpl=fetch){
  if(!env.SUPABASE_URL||!env.SUPABASE_SERVICE_ROLE_KEY)return {skipped:true};
  const db=client(env,fetchImpl,'');
  const summary={references:0,jobs:0,alert:null};
  try{
    const due=await db.db('rpc/image_cleanup_candidates',{p_ref_days:7,p_preview_days:30,p_limit:200});
    const refPaths=(due?.references||[]).map(r=>r.path);
    const jobPaths=(due?.jobs||[]).flatMap(j=>j.paths||[]);
    const paths=[...refPaths,...jobPaths];
    if(paths.length){
      const del=await fetchImpl(db.base+'/storage/v1/object/'+IMAGE_BUCKET,{method:'DELETE',
        headers:{...db.service,'content-type':'application/json'},body:JSON.stringify({prefixes:paths})});
      if(!del.ok)throw Error('Image delete failed');
    }
    for(const ref of due?.references||[]){
      await fetchImpl(db.base+'/rest/v1/design_contexts?reference_path=eq.'+encodeURIComponent(ref.path),{method:'PATCH',
        headers:{...db.service,'content-type':'application/json',prefer:'return=minimal'},body:JSON.stringify({reference_path:null})});
      summary.references++;
    }
    for(const job of due?.jobs||[]){
      await db.db('rpc/forget_job_images',{p_job:job.jobId});
      summary.jobs++;
    }
  }catch(error){console.warn('[Design Engineer] Image clean-up incomplete',error?.message||'error');}
  summary.reminders=await sendResetReminders(env,db,fetchImpl);
  try{
    const stats=await db.db('rpc/build_stats',{p_days:1});
    const finished=(stats?.completed||0)+(stats?.failed||0);
    if(finished>=5&&stats.successRate!==null&&stats.successRate<80){
      summary.alert='Build success rate '+stats.successRate+'% over the last 24 hours ('+stats.completed+' of '+finished+')';
      // Error level so Cloudflare error alerts and the Issues tab pick it up.
      console.error('[Design Engineer][ALERT] '+summary.alert,JSON.stringify(stats.failuresByCode||{}));
    }
  }catch{console.warn('[Design Engineer] Build stats unavailable');}
  return summary;
}

/* "Your minutes reset in 3 days" emails, sent through Resend when RESEND_API_KEY
 * and REMINDER_FROM (a verified sender, e.g. "Design Engineer <hello@…>") are set.
 * Without them nothing is claimed, so turning email on later still reminds
 * everyone due. The plugin shows the same reminder in any case. */
export async function sendResetReminders(env,db,fetchImpl=fetch){
  if(!env.RESEND_API_KEY||!env.REMINDER_FROM)return {sent:0,skipped:'email not configured'};
  let due=[];
  try{due=await db.db('rpc/claim_minute_reminders',{p_days:3,p_limit:200})||[];}
  catch{console.warn('[Design Engineer] Reminder lookup failed');return {sent:0};}
  let sent=0;
  for(const r of due){
    const when=new Date(r.resetsAt).toLocaleDateString('en-IN',{day:'numeric',month:'long',timeZone:'Asia/Kolkata'});
    const free=r.plan==='free';
    const subject=free?`Your Free build minutes reset on ${when}`:`Your ${r.planName} plan ends on ${when}`;
    const text=free
      ?`You have ${r.remainingMinutes} Free build minutes left. They reset to 40 on ${when} and unused minutes don't carry over.\n\nOpen Design Engineer in Figma to use them.`
      :`Your ${r.planName} plan ends on ${when} with ${r.remainingMinutes} unused build minutes. Renew before then to keep them.\n\nOpen Design Engineer in Figma and choose Plans and minutes.`;
    try{
      const res=await fetchImpl('https://api.resend.com/emails',{method:'POST',
        headers:{authorization:'Bearer '+env.RESEND_API_KEY,'content-type':'application/json'},
        body:JSON.stringify({from:env.REMINDER_FROM,to:[r.email],subject,text})});
      if(res.ok)sent++;else console.warn('[Design Engineer] Reminder email refused',res.status);
    }catch{console.warn('[Design Engineer] Reminder email failed');}
  }
  return {sent,due:due.length};
}
