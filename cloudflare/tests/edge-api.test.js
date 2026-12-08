import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {edgeRead,dailyMaintenance,isAdminUser} from '../src/edge-reads.js';

const uid='9066285f-289b-4c89-a6d3-8ec529e0fc06';
const pid='11111111-2222-3333-4444-555555555555';
const jid='66666666-7777-8888-9999-000000000000';
const env={SUPABASE_URL:'https://db.example',SUPABASE_PUBLISHABLE_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service',
  ADMIN_EMAILS:'boss@example.com'};
const PNG='iVBORw0KGgo=';

// A small fake Supabase: records every call, answers by URL.
function fakeDb(routes){
  const calls=[];
  const fetchImpl=async(url,init={})=>{
    const u=String(url);const call={url:u,method:init.method||'GET',auth:init.headers?.authorization,body:init.body};
    calls.push(call);
    if(u.endsWith('/auth/v1/user'))return Response.json({id:uid,email:'user@example.com',created_at:'2026-11-01'});
    for(const [re,answer] of routes){ if(re.test(u))return typeof answer==='function'?answer(call):answer; }
    throw Error('unexpected '+u);
  };
  return {calls,fetchImpl};
}
const req=(path,init={})=>new Request('https://worker.example'+path,{...init,headers:{authorization:'Bearer user-jwt',...(init.headers||{})}});

test('opening the plugin is answered at the edge with the user\'s own token (RLS applies)',async()=>{
  const {calls,fetchImpl}=fakeDb([
    [/profiles\?/,Response.json([{id:uid,ai_agent:'codex'}])],
    [/github_connections\?/,Response.json([{github_username:'hari',access_token_encrypted:'x:y:z'}])],
    [/projects\?/,Response.json([{id:pid,name:'App'}])],
    [/codex_accounts\?/,Response.json([{codex_email:'hari@example.com',credential_reference:'enc'}])]
  ]);
  const res=await edgeRead(req('/auth/me'),env,fetchImpl);
  const body=await res.json();
  assert.equal(res.status,200);
  assert.deepEqual(body.github,{connected:true,githubUser:'hari'});
  assert.deepEqual(body.codex,{connected:true,codexUser:'hari@example.com'});
  assert.equal(body.isAdmin,false);
  for(const c of calls.filter(c=>c.url.includes('/rest/v1/')))
    assert.equal(c.auth,'Bearer user-jwt','user reads never use the service role');
});

test('project, links, model and status reads',async()=>{
  const {fetchImpl}=fakeDb([
    [/projects\?id=eq\..*select=id,repository/,Response.json([{id:pid,repository:'o/r',base_branch:'main'}])],
    [/projects\?id=eq\./,Response.json([{id:pid,name:'App'}])],
    [/design_contexts\?/,Response.json([{screen_name:'Home',updated_at:'t'}])],
    [/project_repos\?/,Response.json([{id:'l1',project_id:pid,repository:'o/r',branch:'main',is_default:true,created_at:'t'}])],
    [/profiles\?/,Response.json([])],
    [/codex_accounts\?/,Response.json([])],
    [/model_connections\?user_id=eq\./,Response.json([{provider:'anthropic',status:'verified',updated_at:'t',encrypted_credential:'never'}])]
  ]);
  const project=await (await edgeRead(req('/api/projects/'+pid),env,fetchImpl)).json();
  assert.deepEqual(project.fetchedScreens,[{screen_name:'Home',updated_at:'t'}]);
  const repos=await (await edgeRead(req('/api/projects/'+pid+'/repos'),env,fetchImpl)).json();
  assert.equal(repos.activeLinkId,'l1');assert.equal(repos.links[0].isDefault,true);
  assert.deepEqual(await (await edgeRead(req('/api/account/model'),env,fetchImpl)).json(),{model:null});
  assert.deepEqual(await (await edgeRead(req('/auth/codex/status'),env,fetchImpl)).json(),{connected:false,codexUser:null,credentialsSaved:false});
  const conns=await (await edgeRead(req('/api/models/connections'),env,fetchImpl)).json();
  assert.deepEqual(conns,{connections:[{provider:'anthropic',status:'verified',updatedAt:'t'}]},'never returns the credential');
});

test('job status inlines stored previews; heatmaps only for admins',async()=>{
  const job={id:jid,status:'completed',result:{pullRequestUrl:'https://github.com/o/r/pull/1',
    fidelity:{score:97,screens:[{name:'Home',previewPath:`jobs/${jid}/0-preview.png`,heatmapPath:`jobs/${jid}/0-heatmap.png`}]}}};
  const {calls,fetchImpl}=fakeDb([
    [/implementation_jobs\?/,Response.json([job])],
    [/storage\/v1\/object\/authenticated\/design-engineer-images\/jobs/,()=>new Response(Buffer.from(PNG,'base64'))]
  ]);
  const body=await (await edgeRead(req('/api/jobs/'+jid),env,fetchImpl)).json();
  assert.equal(body.result.preview.status,'ready');
  assert.equal(body.result.preview.screens[0].imagePng,PNG);
  assert.equal(body.result.fidelity,undefined,'normal users get no report');
  assert.equal(calls.filter(c=>c.url.includes('heatmap')).length,0,'heatmap not even downloaded for normal users');
});

test('expired previews say so instead of failing',async()=>{
  const {fetchImpl}=fakeDb([[/implementation_jobs\?/,Response.json([{id:jid,status:'completed',
    result:{previewExpired:true,fidelity:{screens:[{name:'Home'}]}}}])]]);
  const body=await (await edgeRead(req('/api/jobs/'+jid),env,fetchImpl)).json();
  assert.equal(body.result.preview.status,'expired');
});

test('cancel: owner-scoped RPC, then the build container is stopped',async()=>{
  const stopped=[];
  const {calls,fetchImpl}=fakeDb([[/rpc\/cancel_metered_job/,Response.json('cancelled')]]);
  const res=await edgeRead(req('/api/jobs/'+jid+'/cancel',{method:'POST'}),env,fetchImpl,{stopJob:async(id)=>stopped.push(id)});
  assert.equal(res.status,200);
  assert.deepEqual(JSON.parse(calls.find(c=>c.url.includes('cancel_metered_job')).body),{p_job:jid,p_user:uid});
  assert.deepEqual(stopped,[jid]);
  const ended=fakeDb([[/rpc\/cancel_metered_job/,Response.json('already_finished')]]);
  assert.equal((await edgeRead(req('/api/jobs/'+jid+'/cancel',{method:'POST'}),env,ended.fetchImpl,{stopJob:()=>assert.fail('no stop')})).status,409);
  const other=fakeDb([[/rpc\/cancel_metered_job/,Response.json('not_found')]]);
  assert.equal((await edgeRead(req('/api/jobs/'+jid+'/cancel',{method:'POST'}),env,other.fetchImpl)).status,404);
});

test('admin stats are hidden from everyone else',async()=>{
  const {fetchImpl}=fakeDb([]);
  assert.equal((await edgeRead(req('/api/admin/stats'),env,fetchImpl)).status,404);
  assert.equal(isAdminUser(env,{id:'x',email:'Boss@Example.com '}),true);
});

test('billing status reports a build pause and the start minimum',async()=>{
  const {fetchImpl}=fakeDb([
    [/rpc\/expire_paid_membership/,Response.json(null)],
    [/rpc\/minute_balance/,Response.json({plan:'free',availableSeconds:500})],
    [/plans\?/,Response.json([])],[/user_subscriptions\?/,Response.json([])],
    [/recurring_subscriptions\?/,Response.json([])],
    [/rpc\/build_paused_until/,Response.json('2026-12-07T20:00:00Z')]
  ]);
  const body=await (await edgeRead(req('/api/billing/status'),env,fetchImpl)).json();
  assert.equal(body.minStartSeconds,600);
  assert.equal(body.buildsPausedUntil,'2026-12-07T20:00:00Z');
});

test('bad IDs and missing tokens never reach the database',async()=>{
  const never=()=>assert.fail('no fetch');
  assert.equal((await edgeRead(new Request('https://w.example/api/projects'),env,never)).status,401);
  assert.equal(await edgeRead(req('/api/projects/not-a-uuid'),env,never),null,'non-matching paths fall through');
  assert.equal(await edgeRead(req('/api/repos'),env,never),null,'GitHub calls stay in the container');
  assert.equal(await edgeRead(req('/api/projects',{method:'POST'}),env,never),null,'writes stay in the container');
});

test('daily maintenance deletes expired images, forgets them, and raises a low success-rate alert',async()=>{
  const deleted=[];const errors=[];const original=console.error;console.error=(...a)=>errors.push(a.join(' '));
  const {calls,fetchImpl}=fakeDb([
    [/rpc\/image_cleanup_candidates/,Response.json({references:[{path:'refs/'+pid+'/a.png'}],jobs:[{jobId:jid,paths:[`jobs/${jid}/0-preview.png`]}]})],
    [/storage\/v1\/object\/design-engineer-images$/,(c)=>{deleted.push(...JSON.parse(c.body).prefixes);return Response.json([]);}],
    [/design_contexts\?reference_path=eq\./,()=>new Response(null,{status:204})],
    [/rpc\/forget_job_images/,Response.json(null)],
    [/rpc\/build_stats/,Response.json({completed:3,failed:4,successRate:42.9,failuresByCode:{INVALID_API_KEY:4}})]
  ]);
  try{
    const summary=await dailyMaintenance(env,fetchImpl);
    assert.deepEqual(deleted,['refs/'+pid+'/a.png',`jobs/${jid}/0-preview.png`]);
    assert.equal(summary.references,1);assert.equal(summary.jobs,1);
    assert.match(summary.alert,/42.9%/);
    assert.ok(errors.some(e=>e.includes('[ALERT]')));
    assert.ok(calls.some(c=>c.url.includes('forget_job_images')));
  }finally{console.error=original;}
});

// Route-level checks through the full Worker entry, without Cloudflare imports.
const edgeSource=readFileSync(new URL('../src/edge-reads.js',import.meta.url),'utf8');
const source=readFileSync(new URL('../src/paid-containers.js',import.meta.url),'utf8')
  .replace(/import \{[^}]*\} from '\.\/edge-reads\.js';/,edgeSource)
  .replace("import { Container, getContainer } from '@cloudflare/containers';","class Container {}; const getContainer=()=>{throw Error('Unexpected container access')};")
  .replace("import { env as secrets } from 'cloudflare:workers';","const secrets={};");
const worker=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
const fullEnv={...env,GITHUB_CLIENT_ID:'g',GITHUB_CLIENT_SECRET:'s',ENCRYPTION_KEY:'e',BACKEND_URL:'https://w.example',GATEWAY_SHARED_SECRET:'a'.repeat(64)};
const noContainer=()=>({fetch:()=>assert.fail('container must not start')});

test('retired password routes answer 410 without waking the container',async()=>{
  const res=await worker.route(new Request('https://w.example/auth/signin',{method:'POST',body:'{}'}),fullEnv,noContainer);
  assert.equal(res.status,410);
  assert.equal((await res.json()).code,'PASSWORD_AUTH_RETIRED');
});

test('rate limits stop requests before any container or database work',async()=>{
  const keys=[];
  const limited={...fullEnv,API_LIMITER:{limit:async({key})=>{keys.push(key);return {success:false};}},
    BUILD_LIMITER:{limit:async()=>({success:true})}};
  const res=await worker.route(new Request('https://w.example/api/repos',{headers:{authorization:'Bearer secret-token'}}),limited,noContainer);
  assert.equal(res.status,429);
  assert.equal(res.headers.get('retry-after'),'60');
  assert.match(keys[0],/^tok:[0-9a-f]{24}$/,'keyed by a hash, never the raw token');
  assert.ok(!keys[0].includes('secret-token'));
});

test('build submissions use the stricter limiter',async()=>{
  const used=[];
  const e={...fullEnv,API_LIMITER:{limit:async()=>{used.push('api');return {success:true};}},
    BUILD_LIMITER:{limit:async()=>{used.push('build');return {success:false};}}};
  const res=await worker.route(new Request('https://w.example/api/screens/implement',{method:'POST',body:'{}',headers:{authorization:'Bearer t'}}),e,noContainer);
  assert.equal(res.status,429);assert.deepEqual(used,['build']);
});

test('reset reminders: none without email settings; one email per due account with it', async () => {
  const {calls,fetchImpl}=fakeDb([]);
  const {sendResetReminders}=await import('../src/edge-reads.js');
  const db={db:async()=>assert.fail('nothing claimed without email settings')};
  assert.deepEqual(await sendResetReminders(env,db,fetchImpl),{sent:0,skipped:'email not configured'});
  const sentMail=[];
  const mail=async(url,init)=>{sentMail.push({url,body:JSON.parse(init.body),auth:init.headers.authorization});return Response.json({id:'e1'});};
  const due=[{email:'a@example.com',plan:'free',planName:'Free',resetsAt:'2026-12-10T06:30:00Z',remainingMinutes:32},
    {email:'b@example.com',plan:'plus',planName:'Plus',resetsAt:'2026-12-09T06:30:00Z',remainingMinutes:80}];
  const out=await sendResetReminders({...env,RESEND_API_KEY:'re_x',REMINDER_FROM:'Design Engineer <hi@example.com>'},{db:async(path)=>{assert.match(path,/claim_minute_reminders/);return due;}},mail);
  assert.deepEqual(out,{sent:2,due:2});
  assert.equal(sentMail[0].url,'https://api.resend.com/emails');
  assert.equal(sentMail[0].auth,'Bearer re_x');
  assert.match(sentMail[0].body.subject,/Free build minutes reset on 10 December/);
  assert.match(sentMail[0].body.text,/32 Free build minutes left/);
  assert.match(sentMail[1].body.subject,/Plus plan ends on 9 December/);
  assert.equal(calls.length,0);
});

test('report a problem: saved with the build ID; empty or foreign reports refused', async () => {
  const {calls,fetchImpl}=fakeDb([[/rpc\/submit_problem_report/,(c)=>{
    const b=JSON.parse(c.body);return b.p_job==='77777777-7777-7777-7777-777777777777'?new Response('{"code":"P0001"}',{status:400}):Response.json('r1');}]]);
  const post=(body)=>edgeRead(req('/api/support/report',{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'}}),env,fetchImpl);
  const ok=await post({jobId:jid,message:'  Blank screen after build  ',version:'2.4.0'});
  assert.equal(ok.status,201);
  assert.deepEqual(await ok.json(),{id:'r1',status:'received'});
  assert.deepEqual(JSON.parse(calls.find(c=>c.url.includes('submit_problem_report')).body),
    {p_user:uid,p_job:jid,p_message:'Blank screen after build',p_version:'2.4.0'});
  assert.equal((await post({message:'   '})).status,400);
  assert.equal((await post({jobId:'77777777-7777-7777-7777-777777777777',message:'x'})).status,429);
});

test('only admins can list problem reports', async () => {
  const {fetchImpl}=fakeDb([[/problem_reports\?/,Response.json([{id:'r1',message:'m'}])]]);
  assert.equal((await edgeRead(req('/api/admin/reports'),env,fetchImpl)).status,404);
});

import {createCipheriv,randomBytes,createHash} from 'node:crypto';
function nodeEncrypt(text,raw){
  const key=/^[0-9a-f]{64}$/i.test(raw)?Buffer.from(raw,'hex'):createHash('sha256').update(raw).digest();
  const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);
  const enc=Buffer.concat([c.update(text,'utf8'),c.final()]);
  return [iv.toString('base64'),c.getAuthTag().toString('base64'),enc.toString('base64')].join(':');
}

test('the Worker reads tokens the backend encrypted (both key formats)', async () => {
  const {decryptText}=await import('../src/edge-reads.js');
  assert.equal(await decryptText(nodeEncrypt('gho_secret','a passphrase'),'a passphrase'),'gho_secret');
  const hex='ab'.repeat(32);
  assert.equal(await decryptText(nodeEncrypt('gho_other',hex),hex),'gho_other');
  await assert.rejects(()=>decryptText(nodeEncrypt('x','one key'),'another key'));
});

test('sign-in renewal is answered at the edge with the backend\'s response shape', async () => {
  const calls=[];
  const fetchImpl=async(url,init)=>{calls.push({url:String(url),body:init.body,apikey:init.headers.apikey});
    return Response.json({access_token:'new-at',refresh_token:'new-rt',user:{id:uid,email:'a@example.com',created_at:'t'}});};
  const res=await edgeRead(new Request('https://w.example/auth/refresh',{method:'POST',body:JSON.stringify({refreshToken:'old-rt'})}),env,fetchImpl);
  assert.deepEqual(await res.json(),{accessToken:'new-at',refreshToken:'new-rt',user:{id:uid,email:'a@example.com',created_at:'t'}});
  assert.equal(calls[0].url,'https://db.example/auth/v1/token?grant_type=refresh_token');
  assert.equal(calls[0].apikey,'anon','publishable key, never the service role');
  const expired=await edgeRead(new Request('https://w.example/auth/refresh',{method:'POST',body:JSON.stringify({refreshToken:'bad'})}),env,
    async()=>Response.json({error:'invalid_grant'},{status:400}));
  assert.equal(expired.status,401);
  assert.equal((await expired.json()).code,'AUTH_EXPIRED');
});

test('single-branch sync check runs at the edge; the full branch list still goes to the container', async () => {
  const e={...env,ENCRYPTION_KEY:'k'.repeat(40)};
  const gh=[];
  const {fetchImpl}=fakeDb([
    [/github_connections\?/,()=>Response.json([{access_token_encrypted:nodeEncrypt('gho_tok','k'.repeat(40))}])],
    [/api\.github\.com\/repos\/Bhanusree19\/testRepo\/branches\/test01$/,(c)=>{gh.push(c);return Response.json({name:'test01'});}],
    [/api\.github\.com\/repos\/Bhanusree19\/testRepo\/branches\/gone$/,()=>new Response('{}',{status:404})]
  ]);
  const ok=await edgeRead(req('/api/repos/Bhanusree19/testRepo/branches?branch=test01'),e,fetchImpl);
  assert.deepEqual(await ok.json(),{branches:[{name:'test01'}]});
  assert.equal(gh.length,1);
  const gone=await edgeRead(req('/api/repos/Bhanusree19/testRepo/branches?branch=gone'),e,fetchImpl);
  assert.deepEqual(await gone.json(),{branches:[]});
  assert.equal(await edgeRead(req('/api/repos/Bhanusree19/testRepo/branches'),e,()=>assert.fail('no fetch')),null);
});
