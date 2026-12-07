#!/usr/bin/env node
'use strict';
// One-off: move images stored as base64 in table rows into the private
// storage bucket, leaving only paths. Safe to re-run; rows already moved are
// skipped. Run after migration 018 and after deploying the matching backend.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/migrate-images-to-storage.js --dry-run
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/migrate-images-to-storage.js
const { createImageStore, referencePath } = require('../services/image-store');

async function migrate({ url, key, fetchImpl = fetch, dryRun = false, pageSize = 50, log = console.log } = {}) {
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  const store = createImageStore({ url, key, fetchImpl });
  const rest = url.replace(/\/+$/, '') + '/rest/v1/';
  const headers = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  async function db(path, init = {}) {
    const r = await fetchImpl(rest + path, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (!r.ok) throw new Error('Database request failed (' + r.status + '): ' + path.split('?')[0]);
    const text = await r.text();
    return text ? JSON.parse(text) : null;
  }
  const done = { references: 0, jobs: 0, bytesMoved: 0 };

  // 1. Figma reference images
  for (;;) {
    const rows = await db(`design_contexts?reference_png=not.is.null&select=project_id,screen_name,reference_png&limit=${pageSize}`);
    if (!rows?.length) break;
    for (const row of rows) {
      const path = referencePath(row.project_id, row.screen_name);
      done.bytesMoved += Math.floor(row.reference_png.length * 0.75);
      if (!dryRun) {
        await store.put(path, row.reference_png);
        await db(`design_contexts?project_id=eq.${encodeURIComponent(row.project_id)}&screen_name=eq.${encodeURIComponent(row.screen_name)}`,
          { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ reference_path: path, reference_png: null }) });
      }
      done.references++;
    }
    if (dryRun) break;
  }

  // 2. Build previews and heatmaps inside job results
  let offset = 0;
  for (;;) {
    const jobs = await db(`implementation_jobs?result->fidelity->screens=not.is.null&select=id,result&order=created_at.asc&limit=${pageSize}&offset=${offset}`);
    if (!jobs?.length) break;
    for (const job of jobs) {
      const screens = job.result?.fidelity?.screens || [];
      if (!screens.some((s) => s && (s.previewPng || s.heatmapPng))) continue;
      for (const s of screens) done.bytesMoved += Math.floor(((s?.previewPng || '').length + (s?.heatmapPng || '').length) * 0.75);
      if (!dryRun) {
        const result = await store.storeBuildImages(job.id, job.result);
        await db(`implementation_jobs?id=eq.${encodeURIComponent(job.id)}`,
          { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ result }) });
      }
      done.jobs++;
    }
    offset += jobs.length;
  }
  log(`${dryRun ? 'Would move' : 'Moved'} ${done.references} reference image(s) and the images of ${done.jobs} build(s), about ${(done.bytesMoved / 1048576).toFixed(1)} MB.`);
  return done;
}

module.exports = { migrate };

if (require.main === module) {
  migrate({ url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, dryRun: process.argv.includes('--dry-run') })
    .catch((error) => { console.error(error.message); process.exit(1); });
}
