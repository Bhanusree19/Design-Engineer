'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
test('migration defers charging, caps charge, and guards duplicate settlement',()=>{
 const sql=read('supabase/015_cost_and_fair_billing.sql');
 const meter=sql.split('create or replace function public.meter_job_seconds')[1].split('create or replace function public.finish_metered_job')[0];
 assert.doesNotMatch(meter,/update public.minute_wallets/);
 assert.match(sql,/charge int:=0/);
 assert.match(sql,/p_status='completed' or p_result->>'errorCode'='OUT_OF_MINUTES'/);
 assert.match(sql,/least\(r.reserved_seconds,r.elapsed_seconds/);
 assert.match(sql,/j.status not in \('queued','running'\)/);
});
test('duplicate dispatch cannot exit active job',()=>{
 const server=read('server.js');
 assert.match(server,/if\(jobDispatchState==='running'\)return res.status\(202\)/);
 assert.match(server,/if\(!job\)\{res.status\(200\).json\(\{accepted:false\}\);exitIdleJob\(\);return;\}/);
});
