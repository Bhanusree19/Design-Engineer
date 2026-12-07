'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createImageStore, referencePath, buildImagePath } = require('../services/image-store');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
const PROJECT = '11111111-2222-3333-4444-555555555555';
const JOB = '66666666-7777-8888-9999-000000000000';

function fakeStorage() {
  const objects = new Map();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    const path = url.split('/design-engineer-images/')[1];
    if (init.method === 'POST') { objects.set(path, Buffer.from(init.body)); return new Response('{}'); }
    if (init.method === 'DELETE') { for (const p of JSON.parse(init.body).prefixes) objects.delete(p); return new Response('[]'); }
    return objects.has(path) ? new Response(objects.get(path)) : new Response('', { status: 404 });
  };
  return { objects, calls, fetchImpl };
}

test('paths are fixed shapes and screen names never appear in them', () => {
  assert.match(referencePath(PROJECT, 'Checkout / Pay'), /^refs\/[0-9a-f-]{36}\/[0-9a-f]{32}\.png$/);
  assert.equal(buildImagePath(JOB, 2, 'preview'), `jobs/${JOB}/2-preview.png`);
});

test('put, read back and delete a PNG', async () => {
  const s = fakeStorage();
  const store = createImageStore({ url: 'https://db.example', key: 'k', fetchImpl: s.fetchImpl });
  const p = referencePath(PROJECT, 'Home');
  await store.put(p, PNG);
  assert.equal(await store.getBase64(p), PNG);
  assert.equal(await store.remove([p, '../etc/passwd']), 1, 'unsafe paths are ignored');
  assert.equal(await store.getBase64(p), null);
});

test('rejects non-PNG data and unsafe paths', async () => {
  const store = createImageStore({ url: 'https://db.example', key: 'k', fetchImpl: fakeStorage().fetchImpl });
  await assert.rejects(() => store.put(referencePath(PROJECT, 'x'), Buffer.from('hello').toString('base64')), /PNG/);
  await assert.rejects(() => store.put('refs/../x.png', PNG), /Invalid image path/);
});

test('build images move out of the result and keep only paths', async () => {
  const s = fakeStorage();
  const store = createImageStore({ url: 'https://db.example', key: 'k', fetchImpl: s.fetchImpl });
  const result = { pullRequestUrl: 'https://github.com/x/y/pull/1',
    fidelity: { score: 97, screens: [{ name: 'Home', previewPng: PNG, heatmapPng: PNG, score: 97 }, { name: 'Cart', score: 90 }] } };
  const out = await store.storeBuildImages(JOB, result);
  assert.equal(out.pullRequestUrl, result.pullRequestUrl);
  assert.equal(out.fidelity.score, 97);
  assert.deepEqual(out.fidelity.screens[0], { name: 'Home', score: 97,
    previewPath: `jobs/${JOB}/0-preview.png`, heatmapPath: `jobs/${JOB}/0-heatmap.png` });
  assert.ok(!JSON.stringify(out).includes(PNG), 'no base64 left in the result');
  assert.equal(s.objects.size, 2);
});

test('a failed upload drops only that image, never the build result', async () => {
  const store = createImageStore({ url: 'https://db.example', key: 'k', fetchImpl: async () => new Response('', { status: 500 }) });
  const out = await store.storeBuildImages(JOB, { pullRequestUrl: 'u', fidelity: { screens: [{ name: 'A', previewPng: PNG }] } });
  assert.deepEqual(out.fidelity.screens[0], { name: 'A' });
});

test('disabled without storage settings: results are left untouched', async () => {
  const store = createImageStore({ url: '', key: '' });
  const result = { fidelity: { screens: [{ previewPng: PNG }] } };
  assert.equal(store.enabled, false);
  assert.equal(await store.storeBuildImages(JOB, result), result);
});
