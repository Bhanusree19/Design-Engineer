import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const here=new URL('../',import.meta.url);
const config=JSON.parse(readFileSync(new URL('wrangler.jsonc',here),'utf8'));
const runtime=readFileSync(new URL('src/paid-containers.js',here),'utf8');
const docker=readFileSync(new URL('Dockerfile',here),'utf8');
test('Paid Worker uses one sticky Cloudflare Container and SQLite Durable Object',()=>{
 assert.equal(config.main,'src/paid-containers.js');
 assert.equal(config.containers[0].class_name,'DesignEngineerContainer');
 // The API answers light requests only; builds run in their own containers.
 assert.equal(config.containers[0].instance_type,'basic');
 assert.equal(config.containers[0].max_instances,1);
 assert.deepEqual(config.migrations[0].new_sqlite_classes,['DesignEngineerContainer']);
 assert.equal(config.durable_objects.bindings[0].name,'BACKEND_CONTAINER');
});
test('Paid Container explicitly forwards provider secrets and isolates coding OS users',()=>{
 for(const key of ['SUPABASE_URL','SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY','GITHUB_CLIENT_ID','GITHUB_CLIENT_SECRET',
  'ENCRYPTION_KEY','BACKEND_URL','GATEWAY_SHARED_SECRET',
  'RAZORPAY_KEY_ID','RAZORPAY_KEY_SECRET','RAZORPAY_WEBHOOK_SECRET',
  'RAZORPAY_PLUS_PLAN_ID','RAZORPAY_STUDIO_PLAN_ID','ADMIN_EMAILS','ADMIN_USER_IDS','FIDELITY_CHECK']){
    assert(runtime.includes(key),key+' missing from container configuration');
 }
 assert.match(runtime,/AGENT_OS_ISOLATION:'1'/);
 assert.match(docker,/AGENT_OS_ISOLATION=1/);
 assert.match(docker,/COPY build\/backend\/ ./);
 assert(!docker.includes('ENV SUPABASE_SERVICE_ROLE_KEY='));
});
test('Paid Worker never enables public generic proxy routes',()=>{
 assert.match(runtime,/isAllowedRoute/);
 assert.match(runtime,/x-design-engineer-gateway/);
 assert(!runtime.includes('BACKEND_ORIGIN'));
});

test('Queue dispatches to distinct job containers with no OpenCode or credential payload',()=>{
 const job=config.containers.find(c=>c.class_name==='DesignEngineerJobContainer');
 assert(job,'dedicated job container missing');
 assert(job.max_instances>1,'job pool still has the old single-instance restriction');
 assert(job.instance_type==='standard-1');
 assert(config.durable_objects.bindings.some(b=>b.name==='JOB_CONTAINER'));
 assert(config.queues.producers.some(p=>p.binding==='JOBS_QUEUE'));
 assert(config.queues.consumers.some(c=>c.queue==='design-engineer-v05-jobs'));
 assert.match(runtime,/getContainer\(binding,id\)/);
 assert.match(runtime,/job-['"]?\+jobId/);
 assert.match(runtime,/JOBS_QUEUE\.send\(\{jobId:data\.jobId\}\)/);
 assert(!runtime.includes('IMPLEMENTATION_BUSY'));
 assert(!runtime.includes('apiKey:'));
 assert(!runtime.includes('opencode/big-pickle'));
});

test('Cost guardrails: build container cap, rate limits, maintenance cron, log sampling',()=>{
 const job=config.containers.find(c=>c.class_name==='DesignEngineerJobContainer');
 assert.equal(job.max_instances,50);
 assert.equal(config.observability.head_sampling_rate,0.1);
 const limits=Object.fromEntries(config.ratelimits.map(r=>[r.name,r.simple]));
 assert.deepEqual(limits.API_LIMITER,{limit:240,period:60});
 assert.deepEqual(limits.BUILD_LIMITER,{limit:6,period:60});
 assert.deepEqual(config.triggers.crons,['*/5 * * * *','17 21 * * *']);
 assert.match(runtime,/MAINTENANCE_CRON='17 21 \* \* \*'/);
 assert.match(runtime,/sleepAfter='5m'/);
 assert.match(runtime,/\['queued','created_at',20\]/);
});

test('API image leaves out Chromium; the build image keeps it for the fidelity check',()=>{
 const api=readFileSync(new URL('Dockerfile.api',here),'utf8');
 assert.equal(config.containers[0].image,'./Dockerfile.api');
 assert.equal(config.containers[1].image,'./Dockerfile');
 assert(!api.includes('playwright'),'no Chromium in the API image');
 assert.match(docker,/playwright-core install --with-deps chromium/);
 assert.match(api,/AGENT_OS_ISOLATION=1/);
 assert(!api.includes('ENV SUPABASE_SERVICE_ROLE_KEY='));
});
