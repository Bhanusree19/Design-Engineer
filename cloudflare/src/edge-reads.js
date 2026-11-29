
/* Frequent authenticated reads run directly at the edge. No user-supplied
 * filters are forwarded to service-role requests. Unmigrated routes retain
 * the existing API implementation. */
export async function edgeRead(request,env,fetchImpl=fetch){
 const url=new URL(request.url), path=url.pathname;
 const match=/^\/api\/jobs\/([0-9a-f-]{36})$/i.exec(path);
 if(request.method!=='GET'||(!match&&!['/healthz','/api/billing/history','/api/billing/status'].includes(path)))return null;
 const respond=(data,status=200)=>Response.json(data,{status,headers:{'cache-control':'no-store'}});
 if(path==='/healthz')return respond({ok:true,service:'design-engineer-backend'});
 const token=request.headers.get('authorization')||'';
 if(!/^Bearer \S+$/.test(token))return respond({error:'Missing access token'},401);
 const base=env.SUPABASE_URL.replace(/\/+$/,'');
 const key=env.SUPABASE_SERVICE_ROLE_KEY;
 async function db(path,body){
   const r=await fetchImpl(base+'/rest/v1/'+path,{method:body===undefined?'GET':'POST',headers:{apikey:key,authorization:'Bearer '+key,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
   if(!r.ok)throw Error('Database unavailable');
   return r.json();
 }
 try{
   const verified=await fetchImpl(base+'/auth/v1/user',{headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:token}});
   if(verified.status===401||verified.status===403)return respond({error:'Invalid or expired access token',code:'AUTH_EXPIRED'},401);
   if(!verified.ok)throw Error('Authentication unavailable');
   const user=await verified.json();
   if(!/^[0-9a-f-]{36}$/i.test(user.id||''))return respond({error:'Invalid account'},401);
   const uid=encodeURIComponent(user.id);
   if(match){
     const rows=await db('implementation_jobs?id=eq.'+encodeURIComponent(match[1])+'&user_id=eq.'+uid+'&select=id,status,result,error,created_at,started_at,finished_at&limit=1');
     const job=rows[0];if(!job)return respond({error:'Implementation job not found.'},404);
     const admin=String(env.ADMIN_USER_IDS||'').split(',').map(v=>v.trim()).includes(user.id)||!!user.email&&String(env.ADMIN_EMAILS||'').toLowerCase().split(',').map(v=>v.trim()).includes(user.email.toLowerCase());
     let result=job.result||null;
     if(result?.fidelity){
       const {fidelity,...rest}=result;
       const screens=(fidelity.screens||[]).filter(s=>s.previewPng).map(s=>({name:s.name,imagePng:s.previewPng}));
       result={...rest,preview:{status:screens.length?'ready':'unavailable',screens}};
       if(admin)result.fidelity={...fidelity,screens:(fidelity.screens||[]).map(({previewPng,...s})=>s)};
     }
     return respond({id:job.id,status:job.status,result,error:job.error||null,createdAt:job.created_at,startedAt:job.started_at||null,finishedAt:job.finished_at||null});
   }
   if(path==='/api/billing/history'){
     const data=await db('rpc/billing_history',{p_user:user.id,p_limit:20});
     return respond({builds:Array.isArray(data?.builds)?data.builds:[],payments:Array.isArray(data?.payments)?data.payments:[]});
   }
   await db('rpc/expire_paid_membership',{p_user:user.id});
   const [usage,plans,subs,renewals]=await Promise.all([
     db('rpc/minute_balance',{p_user:user.id}),
     db('plans?is_active=eq.true&slug=in.(free,plus,studio)&select=slug,name,build_minutes,price_inr,currency,features,sort_order&order=sort_order.asc'),
     db('user_subscriptions?user_id=eq.'+uid+'&select=plan_slug,status,expires_at&limit=1'),
     db('recurring_subscriptions?user_id=eq.'+uid+'&select=plan_slug,status,cancel_at_period_end&order=created_at.desc&limit=15')
   ]);
   const sub=subs[0], r=renewals.find(x=>['created','authenticated','active','pending','halted'].includes(x.status))||renewals[0];
   const expired=!!sub&&['plus','studio'].includes(sub.plan_slug)&&!!sub.expires_at&&Date.parse(sub.expires_at)<=Date.now();
   const paymentsEnabled=!!(env.RAZORPAY_KEY_ID&&env.RAZORPAY_KEY_SECRET&&env.RAZORPAY_WEBHOOK_SECRET);
   return respond({usage,plans,paymentsEnabled,recurringEnabled:paymentsEnabled&&!!(env.RAZORPAY_PLUS_PLAN_ID&&env.RAZORPAY_STUDIO_PLAN_ID),renewal:r?{plan:r.plan_slug,status:r.status,autoRenew:!r.cancel_at_period_end&&r.status==='active',cancelAtPeriodEnd:r.cancel_at_period_end}:null,membership:{expired,previousPlan:expired?sub.plan_slug:null,periodEnd:sub?.expires_at||null}});
 }catch{return respond({error:'Service unavailable. Please retry.'},503);}
}
