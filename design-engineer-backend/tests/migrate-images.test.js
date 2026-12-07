'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { migrate } = require('../scripts/migrate-images-to-storage');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
const P = '11111111-2222-3333-4444-555555555555';
const J = '66666666-7777-8888-9999-000000000000';

function fakeSupabase() {
  const db = {
    contexts: [{ project_id: P, screen_name: 'Home', reference_png: PNG, reference_path: null }],
    jobs: [{ id: J, result: { pullRequestUrl: 'u', fidelity: { screens: [{ name: 'Home', previewPng: PNG }] } } }],
  };
  const objects = new Map();
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url); const method = init.method || 'GET';
    if (u.pathname.startsWith('/storage/v1/object/design-engineer-images/')) {
      objects.set(u.pathname.split('/design-engineer-images/')[1], init.body); return new Response('{}');
    }
    if (u.pathname.endsWith('/design_contexts')) {
      if (method === 'GET') return Response.json(db.contexts.filter((c) => c.reference_png));
      const row = db.contexts.find((c) => c.screen_name === u.searchParams.get('screen_name').slice(3));
      Object.assign(row, JSON.parse(init.body)); return new Response(null, { status: 204 });
    }
    if (u.pathname.endsWith('/implementation_jobs')) {
      if (method === 'GET') return Response.json(Number(u.searchParams.get('offset')) ? [] : db.jobs);
      Object.assign(db.jobs[0], JSON.parse(init.body)); return new Response(null, { status: 204 });
    }
    throw new Error('unexpected ' + url);
  };
  return { db, objects, fetchImpl };
}

test('dry run reports without changing anything', async () => {
  const f = fakeSupabase();
  const out = await migrate({ url: 'https://db.example', key: 'k', fetchImpl: f.fetchImpl, dryRun: true, log: () => {} });
  assert.deepEqual([out.references, out.jobs], [1, 1]);
  assert.equal(f.objects.size, 0);
  assert.equal(f.db.contexts[0].reference_png, PNG);
});

test('moves reference and preview images, leaving only paths', async () => {
  const f = fakeSupabase();
  await migrate({ url: 'https://db.example', key: 'k', fetchImpl: f.fetchImpl, log: () => {} });
  assert.equal(f.db.contexts[0].reference_png, null);
  assert.match(f.db.contexts[0].reference_path, new RegExp('^refs/' + P + '/[0-9a-f]{32}\\.png$'));
  assert.deepEqual(f.db.jobs[0].result.fidelity.screens[0], { name: 'Home', previewPath: `jobs/${J}/0-preview.png` });
  assert.equal(f.objects.size, 2);
  const again = await migrate({ url: 'https://db.example', key: 'k', fetchImpl: f.fetchImpl, log: () => {} });
  assert.deepEqual([again.references, again.jobs], [0, 0], 're-running finds nothing left to move');
});
