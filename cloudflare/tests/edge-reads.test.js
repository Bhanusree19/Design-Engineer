import test from 'node:test';
import assert from 'node:assert/strict';
import {edgeRead} from '../src/edge-reads.js';
const id='9066285f-289b-4c89-a6d3-8ec529e0fc06';
const env={SUPABASE_URL:'https://db.example',SUPABASE_PUBLISHABLE_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'service'};
test('edge job read checks verified ownership and removes admin-only report',async()=>{
 let calls=[];
 const mock=async(url,opts)=>{calls.push(url);return Response.json(url.endsWith('/auth/v1/user')?{id,email:'user@example.com'}:[{id,status:'completed',result:{pullRequestUrl:'https://github.com/example/repo/pull/1',fidelity:{score:99,screens:[{name:'Home',previewPng:'a',heatmapPng:'secret'}]}}}]);};
 const res=await edgeRead(new Request('https://worker.example/api/jobs/'+id,{headers:{authorization:'Bearer token'}}),env,mock);
 const result=await res.json();assert.equal(res.status,200);assert.match(calls[1],new RegExp('user_id=eq.'+id));assert.equal(result.result.fidelity,undefined);assert.equal(result.result.preview.screens[0].imagePng,'a');
});
test('missing token never queries service role',async()=>{
 const res=await edgeRead(new Request('https://worker.example/api/billing/status'),env,()=>{throw Error('unexpected fetch')});
 assert.equal(res.status,401);
});
test('unmigrated writes fall back',async()=>assert.equal(await edgeRead(new Request('https://worker.example/api/billing/order',{method:'POST'}),env),null));
