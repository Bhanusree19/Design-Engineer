'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOauthStateStore, hashState } = require('../services/oauth-state');

test('memory store: create, peek, update, take once', async () => {
  let now = 1000;
  const store = createOauthStateStore({ url: '', key: '', now: () => now });
  await store.create('google', 's1', { payload: { status: 'pending' } });
  assert.deepEqual((await store.peek('google', 's1')).payload, { status: 'pending' });
  assert.equal(await store.peek('github', 's1'), null, 'kind is part of the key');
  assert.equal(await store.update('google', 's1', { status: 'done' }), true);
  assert.equal((await store.take('google', 's1')).payload.status, 'done');
  assert.equal(await store.take('google', 's1'), null, 'single use');
  await store.create('github', 's2', { userId: 'u' }, 50);
  now += 51;
  assert.equal(await store.peek('github', 's2'), null, 'expired');
});

test('remote store keys rows by hash and never sends the raw state', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('rpc/take_oauth_state')) return new Response(JSON.stringify({ userId: 'u1', payload: { a: 1 } }));
    if (init.method === 'GET') return new Response(JSON.stringify([{ user_id: 'u1', payload: { a: 1 } }]));
    return new Response('', { status: 201 });
  };
  const store = createOauthStateStore({ url: 'https://db.example', key: 'k', fetchImpl });
  await store.create('github', 'raw-secret-state', { userId: 'u1', payload: { a: 1 } });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.state_hash, hashState('raw-secret-state'));
  assert.ok(!JSON.stringify(calls).includes('raw-secret-state'), 'raw state never leaves the server');
  assert.equal((await store.peek('github', 'raw-secret-state')).userId, 'u1');
  assert.deepEqual((await store.take('github', 'raw-secret-state')).payload, { a: 1 });
});

test('remote store reports outages instead of pretending a state is missing', async () => {
  const store = createOauthStateStore({ url: 'https://db.example', key: 'k', fetchImpl: async () => new Response('x', { status: 500 }) });
  await assert.rejects(() => store.create('google', 's', {}), /unavailable/);
});
