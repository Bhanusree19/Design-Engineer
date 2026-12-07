'use strict';
// Images live in a private Supabase Storage bucket, never as base64 in table
// rows. Rows keep only the object path:
//   refs/<projectId>/<screen hash>.png      Figma export, deleted after a
//                                           successful build or after 7 days
//   jobs/<jobId>/<n>-preview.png            built-screen preview (30 days)
//   jobs/<jobId>/<n>-heatmap.png            admin heatmap (30 days)
// Without storage settings (local development, tests) `enabled` is false and
// callers keep the old inline base64 behaviour.

const crypto = require('crypto');

const BUCKET = process.env.IMAGE_BUCKET || 'design-engineer-images';
const PATH_RE = /^(refs|jobs)\/[0-9a-f-]{36}\/[A-Za-z0-9._-]{1,80}\.png$/;

function referencePath(projectId, screenName) {
  const id = crypto.createHash('sha256').update(String(screenName)).digest('hex').slice(0, 32);
  return `refs/${projectId}/${id}.png`;
}

function buildImagePath(jobId, index, kind) {
  return `jobs/${jobId}/${index}-${kind}.png`;
}

function createImageStore({
  url = process.env.SUPABASE_URL,
  key = process.env.SUPABASE_SERVICE_ROLE_KEY,
  bucket = BUCKET,
  fetchImpl = (...args) => fetch(...args),
} = {}) {
  const enabled = !!(url && key) && process.env.IMAGE_STORAGE !== 'off';
  const base = enabled ? url.replace(/\/+$/, '') + '/storage/v1/object/' : '';
  const auth = enabled ? { apikey: key, Authorization: 'Bearer ' + key } : {};

  function checkPath(path) {
    if (!PATH_RE.test(path)) throw new Error('Invalid image path.');
    return path;
  }

  async function put(path, pngBase64) {
    checkPath(path);
    const body = Buffer.from(String(pngBase64), 'base64');
    if (body.length < 8 || body.readUInt32BE(0) !== 0x89504e47) throw new Error('Not a PNG image.');
    const response = await fetchImpl(base + bucket + '/' + path, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'image/png', 'x-upsert': 'true', 'Cache-Control': 'no-store' },
      body,
    });
    if (!response.ok) throw new Error('Image upload failed (' + response.status + ').');
    return path;
  }

  /** Returns base64 PNG data, or null if the object is gone. */
  async function getBase64(path) {
    checkPath(path);
    const response = await fetchImpl(base + 'authenticated/' + bucket + '/' + path, { headers: auth });
    if (response.status === 404 || response.status === 400) return null;
    if (!response.ok) throw new Error('Image download failed (' + response.status + ').');
    return Buffer.from(await response.arrayBuffer()).toString('base64');
  }

  async function remove(paths) {
    const list = (paths || []).filter((p) => typeof p === 'string' && PATH_RE.test(p));
    if (!list.length) return 0;
    const response = await fetchImpl(base + bucket, {
      method: 'DELETE',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: list }),
    });
    if (!response.ok) throw new Error('Image delete failed (' + response.status + ').');
    return list.length;
  }

  /**
   * Moves the preview and heatmap images of a finished build out of its result
   * and into storage, leaving only paths. Images that fail to upload are dropped
   * (the PR and score are never put at risk for a preview).
   */
  async function storeBuildImages(jobId, result) {
    const screens = result?.fidelity?.screens;
    if (!enabled || !Array.isArray(screens)) return result;
    const stored = [];
    for (let i = 0; i < screens.length; i += 1) {
      const { previewPng, heatmapPng, ...rest } = screens[i] || {};
      const next = { ...rest };
      for (const [kind, data, field] of [['preview', previewPng, 'previewPath'], ['heatmap', heatmapPng, 'heatmapPath']]) {
        if (!data) continue;
        try { next[field] = await put(buildImagePath(jobId, i, kind), data); }
        catch (error) { console.warn('[Design Engineer] Build image not stored:', error.message); }
      }
      stored.push(next);
    }
    return { ...result, fidelity: { ...result.fidelity, screens: stored } };
  }

  return { enabled, bucket, put, getBase64, remove, storeBuildImages };
}

module.exports = { createImageStore, referencePath, buildImagePath, PATH_RE };
