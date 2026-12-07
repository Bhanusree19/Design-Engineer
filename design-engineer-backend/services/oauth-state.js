'use strict';
// Sign-in state for GitHub and Google OAuth, kept in Supabase (table
// public.oauth_states) so a container restart or sleep mid-sign-in no longer
// breaks the flow, and so these routes can later run on any instance.
// The browser-visible state value is never stored: rows are keyed by its
// SHA-256. Callers encrypt anything secret before putting it in `payload`.
// Without Supabase settings (local development, unit tests) a process-local
// map is used instead.

const crypto = require('crypto');

const TTL_MS = 10 * 60 * 1000;

function hashState(state) {
  return crypto.createHash('sha256').update(String(state)).digest('hex');
}

function createOauthStateStore({
  url = process.env.SUPABASE_URL,
  key = process.env.SUPABASE_SERVICE_ROLE_KEY,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
} = {}) {
  const memory = new Map();
  const remote = !!(url && key);
  const base = remote ? url.replace(/\/+$/, '') + '/rest/v1/' : '';
  const headers = remote
    ? { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }
    : null;

  async function call(path, { method = 'GET', body, prefer } = {}) {
    const response = await fetchImpl(base + path, {
      method,
      headers: prefer ? { ...headers, Prefer: prefer } : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const error = new Error('Sign-in state storage is unavailable.');
      error.status = 503;
      throw error;
    }
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  function pruneMemory() {
    for (const [hash, row] of memory) if (row.expiresAt < now()) memory.delete(hash);
  }

  /** Stores a new state. Returns nothing; throws if storage is down. */
  async function create(kind, state, { userId = null, payload = {} } = {}, ttlMs = TTL_MS) {
    const hash = hashState(state);
    const expiresAt = now() + ttlMs;
    if (!remote) {
      pruneMemory();
      memory.set(hash, { kind, userId, payload, expiresAt });
      return;
    }
    await call('oauth_states', {
      method: 'POST',
      body: { state_hash: hash, kind, user_id: userId, payload, expires_at: new Date(expiresAt).toISOString() },
      prefer: 'return=minimal',
    });
  }

  /** Reads a live state without consuming it, or null. */
  async function peek(kind, state) {
    if (!state) return null;
    const hash = hashState(state);
    if (!remote) {
      const row = memory.get(hash);
      return row && row.kind === kind && row.expiresAt >= now()
        ? { userId: row.userId, payload: row.payload } : null;
    }
    const rows = await call('oauth_states?state_hash=eq.' + hash + '&kind=eq.' + encodeURIComponent(kind) +
      '&expires_at=gt.' + encodeURIComponent(new Date(now()).toISOString()) + '&select=user_id,payload&limit=1');
    const row = Array.isArray(rows) ? rows[0] : null;
    return row ? { userId: row.user_id, payload: row.payload || {} } : null;
  }

  /** Merges fields into a live state's payload. Returns false if it is gone. */
  async function update(kind, state, patch) {
    const current = await peek(kind, state);
    if (!current) return false;
    const payload = { ...current.payload, ...patch };
    const hash = hashState(state);
    if (!remote) {
      memory.get(hash).payload = payload;
      return true;
    }
    await call('oauth_states?state_hash=eq.' + hash + '&kind=eq.' + encodeURIComponent(kind), {
      method: 'PATCH', body: { payload }, prefer: 'return=minimal',
    });
    return true;
  }

  /** Reads and deletes a state in one step (single use), or null. */
  async function take(kind, state) {
    if (!state) return null;
    const hash = hashState(state);
    if (!remote) {
      const row = memory.get(hash);
      memory.delete(hash);
      return row && row.kind === kind && row.expiresAt >= now()
        ? { userId: row.userId, payload: row.payload } : null;
    }
    const row = await call('rpc/take_oauth_state', { method: 'POST', body: { p_hash: hash, p_kind: kind } });
    return row ? { userId: row.userId || null, payload: row.payload || {} } : null;
  }

  return { create, peek, update, take, remote, TTL_MS };
}

module.exports = { createOauthStateStore, hashState, TTL_MS };
