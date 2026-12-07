// server.js
//
// Design Engineer backend — Supabase-backed rewrite.
//
// Everything that used to live in an in-memory Map / sessions.json / Docker
// volume now lives in Supabase:
//
//   auth.users             -> Supabase auth (built-in)
//   public.profiles        -> user profile
//   public.projects        -> user projects (with repository + base_branch)
//   public.github_connections -> encrypted GitHub tokens
//   public.codex_accounts  -> encrypted Codex CLI credentials (universal per user)
//   public.design_contexts -> saved Figma design contexts
//
// The plugin authenticates with a Supabase access token (Bearer). The backend
// validates it against Supabase auth and uses PostgREST with that same token,
// so RLS keeps every user on their own rows.

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createClient } = require('@supabase/supabase-js');
const { spawn } = require('child_process');
const {agents:CODING_AGENTS,providers:MODEL_PROVIDERS,validateSelection,execute:executeCodingAgent} = require('./adapters');
const {verifyModelAccess,ModelAccessError}=require('./services/model-verification');
const geminiApi=require('./adapters/gemini-api');
const directApi=require('./adapters/direct-api');
const billing=require('./services/billing');
const flowRevamp=require('./services/flow-revamp');
const repoContext=require('./services/repo-context');
const fidelity=require('./services/fidelity');
const jobErrors=require('./services/job-errors');
const {postLocalJson}=require('./services/local-request');
const {isAdmin}=require('./services/admin');
const {createOauthStateStore}=require('./services/oauth-state');
const {createImageStore,referencePath}=require('./services/image-store');
const imageStore=createImageStore();

const app = express();

app.use(cors());
// When deployed behind the Cloudflare Free Worker gateway, require a private
// origin header for every API and OAuth route. Leave unset for localhost-only
// development. Configure the SAME random value in the Worker secret.
// The Worker overwrites any client-provided header before forwarding.
const GATEWAY_SHARED_SECRET = process.env.GATEWAY_SHARED_SECRET || '';
if(GATEWAY_SHARED_SECRET.length > 0 && GATEWAY_SHARED_SECRET.length < 32)
  throw new Error('GATEWAY_SHARED_SECRET must contain at least 32 characters.');
app.use((req,res,next)=>{
  if(!GATEWAY_SHARED_SECRET||req.method==='OPTIONS'||req.path==='/healthz')
    return next();
  const actual=req.get('x-design-engineer-gateway')||'';
  const expectedHash=crypto.createHash('sha256').update(GATEWAY_SHARED_SECRET).digest();
  const actualHash=crypto.createHash('sha256').update(actual).digest();
  if(!crypto.timingSafeEqual(expectedHash,actualHash))
    return res.status(403).json({error:'Use the configured Design Engineer gateway.'});
  next();
});

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendAuthComplete(res, provider, identity) {
  const escapedProvider = escapeHtml(provider);
  const escapedIdentity = escapeHtml(identity);

  return res.type('html').send(`
    <!doctype html>
    <html>
      <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body style="font-family:sans-serif;padding:40px">
        <h2>${escapedProvider} connected</h2>
        <p>Signed in as <strong>${escapedIdentity}</strong>.</p>
        <p id="return-message">Returning to Design Engineer…</p>
        <script>
          window.setTimeout(() => {
            window.close();
            window.setTimeout(() => {
              document.getElementById('return-message').textContent =
                'You can close this tab. Design Engineer will continue automatically.';
            }, 300);
          }, 300);
        </script>
      </body>
    </html>
  `);
}

// Razorpay webhooks require the untouched raw request bytes for HMAC validation.
billing.registerWebhook(app);

app.use(
  express.json({
    limit: '25mb',
  })
);

app.use(
  express.urlencoded({
    extended: true,
  })
);

// -----------------------------------------------------------------------------
// CONFIG
// -----------------------------------------------------------------------------

const PORT = process.env.PORT || 4000;

const BACKEND_URL = (
  process.env.BACKEND_URL || 'https://design-engineer.onrender.com'
).replace(/\/+$/, '');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  process.env.SUPABASE_ANON_KEY;

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID;
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;

// 32-byte key for AES-256-GCM. Set ENCRYPTION_KEY consistently for all
// backends sharing Supabase; the fallback only works while these inputs match.
function resolveEncryptionKey() {
  const raw = process.env.ENCRYPTION_KEY;
  if (!raw) {
    return crypto
      .createHash('sha256')
      .update(`${SUPABASE_URL}|${GITHUB_CLIENT_SECRET}|${PORT}`)
      .digest();
  }
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.createHash('sha256').update(raw).digest();
}

const ENCRYPTION_KEY = resolveEncryptionKey();

// Persistent Codex CLI home. This is the one local-on-disk dependency that the
// Codex CLI itself requires. The credentials are ALSO stored encrypted in
// Supabase (codex_accounts.credential_reference) so a login survives rebuilds
// and can be restored per user.
const CODEX_HOME =
  process.env.CODEX_HOME ||
  path.join(__dirname, '.codex');

const CODEX_CLI_BIN =
  path.join(
    __dirname,
    'node_modules',
    '@openai',
    'codex',
    'bin',
    'codex.js'
  );

fs.mkdirSync(CODEX_HOME, { recursive: true });

// -----------------------------------------------------------------------------
// CRYPTO HELPERS (AES-256-GCM)
// -----------------------------------------------------------------------------

function encryptText(plainText) {
  if (plainText === null || plainText === undefined) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([
    cipher.update(String(plainText), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString('base64'),
    tag.toString('base64'),
    encrypted.toString('base64'),
  ].join(':');
}

function decryptText(payload) {
  if (!payload) return null;
  const [ivB64, tagB64, dataB64] = String(payload).split(':');
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error('Malformed encrypted payload');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    ENCRYPTION_KEY,
    Buffer.from(ivB64, 'base64')
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

// -----------------------------------------------------------------------------
// SUPABASE CLIENT (used for auth endpoints)
// -----------------------------------------------------------------------------

// @supabase/supabase-js v2.116+ requires a native WebSocket (Node >= 22).
// Fail fast with a clear message instead of the cryptic WebSocketFactory crash.
if (typeof globalThis.WebSocket === 'undefined') {
  console.error(
    '[Design Engineer] Node.js 22 or newer is required (native WebSocket missing).\n' +
      '  - Running locally: upgrade your Node installation to 22+.\n' +
      '  - Running in Docker: rebuild the image (Dockerfile now uses node:22-alpine).\n' +
      '    docker build -t design-engineer-backend .'
  );
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL || 'http://localhost', SUPABASE_ANON_KEY || 'x');

// -----------------------------------------------------------------------------
// POSTGREST HELPER (data tables, authenticated with the user's JWT so RLS applies)
// -----------------------------------------------------------------------------

async function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function pgQuery(table, { token, method = 'GET', query = '', body, prefer }) {
  const url = `${SUPABASE_URL}/rest/v1/${table}${query ? `?${query}` : ''}`;
  const res = await fetch(url, {
    method,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  const json = safeJson(text);

  if (!res.ok) {
    const detail = json && json.message ? json.message : text || res.statusText;
    throw new Error(`Database error on ${table} (${res.status}): ${detail}`);
  }

  return json;
}

// -----------------------------------------------------------------------------
// AUTH MIDDLEWARE
// -----------------------------------------------------------------------------

async function requireUser(req, res) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;

  if (!token) {
    res.status(401).json({ error: 'Missing access token' });
    return null;
  }

  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data || !data.user) {
    res.status(401).json({
      error: 'Invalid or expired access token',
      code: 'AUTH_EXPIRED',
    });
    return null;
  }

  return { token, user: data.user };
}

// Billing APIs are authenticated, provider pricing comes exclusively from Supabase.
billing.registerRoutes(app,requireUser);
// Deployment 09: repository links, account model and per-project builds (additive).
flowRevamp.registerRoutes(app,{requireUser,pgQuery,validateSelection,
  listConnections:(userId)=>modelConnectionDb('user_id=eq.'+encodeURIComponent(userId)+'&select=provider,status,updated_at'),
  billingHistory:(userId)=>billing.history(userId,50),isAdmin,
  // Verified user ID plus owned project restrict the service-role read.
  // The raw result column must not be readable with client JWTs.
  listOwnedJobs:(userId,projectId)=>adminJobQuery(
    'user_id=eq.'+encodeURIComponent(userId)+
    '&project_id=eq.'+encodeURIComponent(projectId)+
    '&select=id,status,error,result,created_at,started_at,finished_at,repository,base_branch,coding_agent,model_provider,model_id'+
    '&order=created_at.desc&limit=30')});

function mapAuthError(error) {
  const code = error?.code || error?.status || '';
  const msg = error?.message || 'Authentication failed.';

  if (code === 'user_already_exists' || /already registered/i.test(msg)) {
    return 'An account with this email already exists. Sign in instead.';
  }
  if (/invalid login credentials/i.test(msg)) {
    return 'Incorrect email or password.';
  }
  if (/email not confirmed/i.test(msg)) {
    return 'Please confirm your email address before signing in.';
  }
  if (/password should be at least/i.test(msg) || /at least 6 characters/i.test(msg)) {
    return 'Password must be at least 8 characters.';
  }
  return msg;
}

// -----------------------------------------------------------------------------
// PROFILE HELPERS
// -----------------------------------------------------------------------------

async function getProfile(userId, token) {
  const rows = await pgQuery('profiles', {
    token,
    query: `id=eq.${userId}&select=*&limit=1`,
  });
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function upsertProfile(user, token) {
  const now = new Date().toISOString();
  await pgQuery('profiles', {
    token,
    method: 'POST',
    query: 'on_conflict=id',
    body: { id: user.id, email: user.email, updated_at: now },
    prefer: 'resolution=merge-duplicates,return=representation',
  });
}


// -----------------------------------------------------------------------------
// AUTH ENDPOINTS
// -----------------------------------------------------------------------------

// Email and password sign-in is retired: Google is the only sign-in, and
// existing email accounts merge into Google by email. Kept behind a flag for
// local development only.
function passwordAuthRetired(req, res, next) {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_PASSWORD_AUTH !== '1') {
    return res.status(410).json({ error: 'Email sign-in has been retired. Continue with Google.', code: 'PASSWORD_AUTH_RETIRED' });
  }
  next();
}

app.post('/auth/signup', passwordAuthRetired, async (req, res) => {
  const { email, password } = req.body || {};

  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPassword = String(password || '');

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (cleanPassword.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  try {
    const { data, error } = await supabase.auth.signUp({
      email: cleanEmail,
      password: cleanPassword,
    });

    if (error) {
      return res.status(400).json({ error: mapAuthError(error) });
    }

    const user = data?.user;
    const session = data?.session;

    if (session && session.access_token && user) {
      // Session issued immediately: create the profile now.
      await upsertProfile(user, session.access_token).catch((e) =>
        console.error('[Design Engineer] Profile upsert warned:', e.message)
      );

      return res.json({
        accessToken: session.access_token,
        refreshToken: session.refresh_token,
        user: { id: user.id, email: user.email, created_at: user.created_at },
      });
    }

    if (user) {
      // Email confirmation is required. A trigger creates the profile row.
      return res.json({
        confirmationRequired: true,
        email: user.email,
      });
    }

    return res.status(500).json({ error: 'Account creation failed. Please try again.' });
  } catch (error) {
    console.error('[Design Engineer] Sign up failed:', error);
    return res.status(500).json({ error: error.message || 'Sign up failed.' });
  }
});

app.post('/auth/signin', passwordAuthRetired, async (req, res) => {
  const { email, password } = req.body || {};

  const cleanEmail = String(email || '').trim().toLowerCase();

  if (!cleanEmail || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: cleanEmail,
      password: String(password),
    });

    if (error || !data?.session) {
      return res.status(401).json({
        error: mapAuthError(error || { message: 'Invalid login credentials.' }),
      });
    }

    const session = data.session;
    const user = data.user;

    await upsertProfile(user, session.access_token).catch(() => {});

    return res.json({
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      user: { id: user.id, email: user.email, created_at: user.created_at },
    });
  } catch (error) {
    console.error('[Design Engineer] Sign in failed:', error);
    return res.status(500).json({ error: error.message || 'Sign in failed.' });
  }
});

app.post('/auth/refresh', async (req, res) => {
  const { refreshToken } = req.body || {};

  if (!refreshToken) {
    return res.status(400).json({ error: 'refreshToken is required.' });
  }

  try {
    const { data, error } = await supabase.auth.refreshSession({
      refresh_token: refreshToken,
    });

    if (error || !data?.session) {
      return res.status(401).json({
        error: 'Your session expired. Please sign in again.',
        code: 'AUTH_EXPIRED',
      });
    }

    const session = data.session;
    const user = data.user;

    return res.json({
      accessToken: session.access_token,
      refreshToken: session.refresh_token,
      user: { id: user.id, email: user.email, created_at: user.created_at },
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Refresh failed.' });
  }
});

// -----------------------------------------------------------------------------
// LOGOUT (revoke the Supabase session server-side)
// -----------------------------------------------------------------------------

app.post('/auth/logout', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  try {
    // Revoke the user's Supabase session so the access + refresh tokens can no
    // longer be used to reach their account. This lets the user sign in with a
    // different Google / email account afterwards.
    const logoutRes = await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${auth.token}`,
      },
    });

    if (!logoutRes.ok) {
      const text = await logoutRes.text().catch(() => '');
      console.warn(
        `[Design Engineer] Supabase logout responded ${logoutRes.status}: ${text}`
      );
    }

    res.json({ success: true });
  } catch (error) {
    console.error('[Design Engineer] Logout failed:', error);
    // Still report success so the plugin always clears its local session state —
    // that is the important part of logging out from the user's perspective.
    res.json({ success: true });
  }
});

// -----------------------------------------------------------------------------
// GITHUB CONNECTION HELPERS
// -----------------------------------------------------------------------------

async function getGithubConnectionRow(userId, token) {
  const rows = await pgQuery('github_connections', {
    token,
    query: `user_id=eq.${userId}&select=*&limit=1`,
  });
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function getGithubConnectionWithToken(userId, token) {
  const row = await getGithubConnectionRow(userId, token);
  if (!row || !row.access_token_encrypted) return null;

  try {
    return {
      ...row,
      githubToken: decryptText(row.access_token_encrypted),
      tokenDecryptFailed: false,
    };
  } catch {
    console.error(
      '[Design Engineer] Could not decrypt the saved GitHub token. Check that ENCRYPTION_KEY matches the key used when this token was stored; otherwise reconnect GitHub.'
    );
    return {
      ...row,
      githubToken: null,
      tokenDecryptFailed: true,
    };
  }
}

async function requireGithubConnection(auth, res) {
  const conn = await getGithubConnectionWithToken(auth.user.id, auth.token);
  if (!conn || !conn.githubToken) {
    res.status(401).json({
      error:
        conn?.tokenDecryptFailed
          ? 'The saved GitHub token cannot be decrypted. Reconnect GitHub in the plugin. If you need to preserve the old token, restore the original ENCRYPTION_KEY first.'
          : 'GitHub is not connected. Connect GitHub in the plugin first.',
      code: 'GITHUB_REAUTH_REQUIRED',
    });
    return null;
  }
  return conn;
}

// -----------------------------------------------------------------------------
// GITHUB OAUTH STATE  (short-lived, in-memory, standard OAuth transient state)
// -----------------------------------------------------------------------------

const oauthStateStore = createOauthStateStore();

app.post('/api/github/connect', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
    return res.status(500).json({
      error: 'GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET are not configured on the backend.',
    });
  }

  const state = crypto.randomBytes(24).toString('hex');
  try {
    await oauthStateStore.create('github', state, {
      userId: auth.user.id,
      payload: { accessToken: encryptText(auth.token) },
    });
  } catch (error) {
    return res.status(503).json({ error: 'GitHub sign-in is unavailable. Retry shortly.' });
  }

  const redirectUri = `${BACKEND_URL}/auth/github/callback`;
  const url =
    'https://github.com/login/oauth/authorize' +
    `?client_id=${encodeURIComponent(GITHUB_CLIENT_ID)}` +
    `&scope=${encodeURIComponent('repo read:user')}` +
    `&state=${encodeURIComponent(state)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&prompt=select_account`;

  res.json({ url });
});

app.get('/auth/github', async (req, res) => {
  const { state } = req.query;

  const claim = await oauthStateStore.peek('github', typeof state === 'string' ? state : '').catch(() => null);
  if (!claim) {
    return res
      .status(400)
      .send('GitHub authorization link expired. Close this tab and click Connect GitHub again in the plugin.');
  }

  const redirectUri = `${BACKEND_URL}/auth/github/callback`;
  const url =
    'https://github.com/login/oauth/authorize' +
    `?client_id=${encodeURIComponent(GITHUB_CLIENT_ID)}` +
    `&scope=${encodeURIComponent('repo read:user')}` +
    `&state=${encodeURIComponent(state)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&prompt=select_account`;

  res.redirect(url);
});

app.get('/auth/github/callback', async (req, res) => {
  const { code, state } = req.query;

  const stored = await oauthStateStore.take('github', typeof state === 'string' ? state : '').catch(() => null);
  if (!stored) {
    return res
      .status(400)
      .send('Session expired. Close this tab and try connecting GitHub again from the plugin.');
  }
  let claim;
  try {
    claim = { userId: stored.userId, accessToken: decryptText(stored.payload.accessToken) };
  } catch {
    return res.status(400).send('Session expired. Close this tab and try connecting GitHub again from the plugin.');
  }

  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: `${BACKEND_URL}/auth/github/callback`,
      }),
    });

    const tokenData = await tokenRes.json();

    if (!tokenData.access_token) {
      throw new Error(
        tokenData.error_description || 'No access token returned by GitHub'
      );
    }

    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${tokenData.access_token}`,
        'User-Agent': 'design-engineer-plugin',
      },
    });

    const userData = await userRes.json();

    const now = new Date().toISOString();

    const row = {
      user_id: claim.userId,
      github_user_id: userData.id,
      github_username: userData.login,
      access_token_encrypted: encryptText(tokenData.access_token),
      refresh_token_encrypted: tokenData.refresh_token
        ? encryptText(tokenData.refresh_token)
        : null,
      token_expires_at: tokenData.expires_in
        ? new Date(Date.now() + tokenData.expires_in * 1000).toISOString()
        : null,
      scopes: tokenData.scope || 'repo read:user',
      connected_at: now,
      updated_at: now,
    };

    await pgQuery('github_connections', {
      token: claim.accessToken,
      method: 'POST',
      query: 'on_conflict=user_id',
      body: row,
      prefer: 'resolution=merge-duplicates,return=representation',
    });

    console.log(`[Design Engineer] GitHub connected for user ${claim.userId} as @${userData.login}`);

    sendAuthComplete(res, 'GitHub', userData.login);
  } catch (e) {
    console.error('[Design Engineer] GitHub authentication failed:', e);
    res.status(500).send(`GitHub auth failed: ${e.message}`);
  }
});

app.get('/api/github/status', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  const connection = await getGithubConnectionWithToken(auth.user.id, auth.token);

  res.json({
    connected: !!connection?.githubToken,
    githubUser: connection?.githubToken ? connection.github_username : null,
  });
});

app.post('/api/github/disconnect', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  await pgQuery('github_connections', {
    token: auth.token,
    method: 'DELETE',
    query: `user_id=eq.${auth.user.id}`,
  });

  res.json({ success: true });
});

// -----------------------------------------------------------------------------
// GOOGLE OAUTH (create account / sign in with Google)
//
// Pattern mirrors the GitHub flow so it works inside the sandboxed Figma
// plugin: the plugin asks the backend for a URL, opens it in a browser tab,
// then polls /auth/google/status until the callback stores the session.
//
// The Supabase Google provider must be enabled in the project (Dashboard ->
// Authentication -> Providers -> Google). The final session (access token +
// refresh token + user) is returned to the plugin and saved to Figma client
// storage like the email/password session, while the account itself lives in
// Supabase auth.users.
// -----------------------------------------------------------------------------

const GOOGLE_OAUTH_TTL_MS = 10 * 60 * 1000;

// Each OAuth attempt gets its own supabase client whose PKCE code verifier is
// held in a plain object. The object is saved (encrypted) with the sign-in
// state, so the callback can finish on a different container instance or after
// a restart.
function createGoogleOAuthClient(saved = {}) {
  const store = { ...saved };
  const client = createClient(
    SUPABASE_URL || 'http://localhost',
    SUPABASE_ANON_KEY || 'x',
    {
      auth: {
        flowType: 'pkce',
        autoRefreshToken: false,
        persistSession: true,
        detectSessionInUrl: false,
        storage: {
          getItem: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null),
          setItem: (key, value) => { store[key] = value; },
          removeItem: (key) => { delete store[key]; },
        },
      },
    }
  );
  return { client, store };
}

function sealJson(value) { return encryptText(JSON.stringify(value)); }
function openJson(value) { return JSON.parse(decryptText(value)); }

async function markGoogleState(state, patch) {
  try { await oauthStateStore.update('google', state, patch); }
  catch (e) { console.error('[Design Engineer] Google sign-in state update failed:', e.message); }
}

app.post('/auth/google/connect', async (req, res) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    return res.status(500).json({
      error: 'SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY are not configured on the backend.',
    });
  }

  const state = crypto.randomBytes(24).toString('hex');
  // The state goes in the PATH, not the query. GoTrue (Supabase Auth) appends
  // its own query params (code, state, error) to redirect_to when it finishes,
  // and if redirect_to already contains a query string the appended "code" can
  // end up swallowed (nested inside an existing value, or after a second "?"),
  // which the callback then can't see. A path-only redirect_to is immune to
  // that clobbering, and Express reads it via req.params.state.
  const redirectTo = `${BACKEND_URL}/auth/google/callback/${encodeURIComponent(state)}`;

  try {
    const { client, store } = createGoogleOAuthClient();

    const { data, error } = await client.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo,
        skipBrowserRedirect: true,
        queryParams: {
          prompt: 'select_account',
        },
      },
    });

    if (error || !data?.url) {
      return res.status(400).json({
        error:
          (error && error.message) ||
          'Google sign in could not be started. Make sure the Google provider is enabled in your Supabase project (Authentication → Providers → Google).',
      });
    }

    await oauthStateStore.create('google', state, {
      payload: { status: 'pending', verifier: sealJson(store) },
    }, GOOGLE_OAUTH_TTL_MS);

    res.json({ url: data.url, state });
  } catch (e) {
    console.error('[Design Engineer] Google OAuth start failed:', e);
    res.status(500).json({ error: e.message || 'Google sign in could not be started.' });
  }
});

// Shared handler for the Google OAuth callback. Registered on both the
// path-param route (current flows: /auth/google/callback/:state) and the old
// query-param route (legacy in-flight flows: ?de_state=...).
async function handleGoogleCallback(code, state, res) {
  console.log(
    `[Design Engineer] Google callback for state ${state ? String(state).slice(0, 8) : '(none)'}`
  );

  const claim = state ? await oauthStateStore.peek('google', String(state)).catch(() => null) : null;
  if (!claim || claim.payload.status !== 'pending') {
    return res
      .status(400)
      .send('Google sign-in expired. Close this tab and click Continue with Google again in the plugin.');
  }

  if (!code) {
    await markGoogleState(state, { status: 'error', error: 'Google did not return an authorization code. Please try again.' });
    return res
      .status(400)
      .send('Google sign-in returned no authorization code. Please try again.');
  }

  try {
    const { client } = createGoogleOAuthClient(openJson(claim.payload.verifier));
    const { data, error } = await client.auth.exchangeCodeForSession(
      String(code)
    );

    if (error || !data?.session) {
      const message = (error && error.message) || 'Google sign-in failed.';
      await markGoogleState(state, { status: 'error', error: message, verifier: null });
      console.error('[Design Engineer] Google auth exchange failed:', message);
      return res.status(400).send(`Google sign-in failed: ${message}`);
    }

    const session = data.session;

    // The trigger usually creates the profile, but make sure it exists so the
    // dashboard works immediately after a brand-new Google signup.
    await upsertProfile(session.user, session.access_token).catch((e) =>
      console.error('[Design Engineer] Profile upsert warned:', e.message)
    );

    await markGoogleState(state, {
      status: 'done',
      verifier: null,
      session: sealJson({
        accessToken: session.access_token,
        refreshToken: session.refresh_token,
        user: {
          id: session.user.id,
          email: session.user.email,
          created_at: session.user.created_at,
        },
      }),
    });

    console.log('[Design Engineer] Google sign-in complete');

    sendAuthComplete(res, 'Google sign-in', session.user.email);
  } catch (e) {
    console.error('[Design Engineer] Google auth callback failed:', e);
    await markGoogleState(state, { status: 'error', error: e.message || 'Google sign-in failed.', verifier: null });
    res.status(500).send(`Google sign-in failed: ${e.message}`);
  }
}

async function rejectGoogleCallback(state, req, res) {
  const oauthError = String(req.query.error);
  const oauthDescription = String(req.query.error_description || '');
  console.warn(
    `[Design Engineer] Google OAuth reported an error: ${oauthError}${oauthDescription ? ` — ${oauthDescription}` : ''}`
  );
  if (state) {
    await markGoogleState(state, {
      status: 'error',
      verifier: null,
      error: `Google refused the sign in (${oauthError}${oauthDescription ? `: ${oauthDescription}` : ''}). Please try again.`,
    });
  }
  return res
    .status(400)
    .send(
      `Google sign-in was not completed (${oauthError}${oauthDescription ? `: ${oauthDescription}` : ''}). Please close this tab and try again.`
    );
}

function firstQueryValue(value) {
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : null;
}

// Current flow: the state arrives as a path segment. GoTrue appends its own
// query params (?code=..., ?error=..., ?state=...) to redirect_to, so they land
// in req.query cleanly next to our path-based state.
app.get('/auth/google/callback/:state', async (req, res) => {
  if (req.query.error) return rejectGoogleCallback(req.params.state, req, res);
  await handleGoogleCallback(firstQueryValue(req.query.code), req.params.state, res);
});

// Legacy fallback: flows started before the path-based state fix.
app.get('/auth/google/callback', async (req, res) => {
  const state = String(req.query.de_state || req.query.state || '').trim();
  if (req.query.error) return rejectGoogleCallback(state, req, res);
  await handleGoogleCallback(firstQueryValue(req.query.code), state, res);
});

// Polled by the plugin. A finished session is handed over once, then deleted.
app.get('/auth/google/status', async (req, res) => {
  const state = String(req.query.state || '').trim();
  let claim;
  try {
    claim = state ? await oauthStateStore.peek('google', state) : null;
  } catch {
    return res.status(503).json({ status: 'pending' });
  }

  if (!claim) return res.json({ status: 'expired' });
  if (claim.payload.status === 'error') {
    await oauthStateStore.take('google', state).catch(() => null);
    return res.json({ status: 'error', error: claim.payload.error });
  }
  if (claim.payload.status === 'done' && claim.payload.session) {
    const taken = await oauthStateStore.take('google', state).catch(() => null);
    if (!taken) return res.json({ status: 'expired' });
    try {
      return res.json({ status: 'done', session: openJson(taken.payload.session) });
    } catch {
      return res.json({ status: 'error', error: 'Google sign-in failed. Please try again.' });
    }
  }
  res.json({ status: 'pending' });
});


// -----------------------------------------------------------------------------
// PROJECTS
// -----------------------------------------------------------------------------

app.get('/api/projects', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  try {
    const rows = await pgQuery('projects', {
      token: auth.token,
      query: `user_id=eq.${auth.user.id}&order=created_at.desc&select=*`,
    });

    res.json({ projects: Array.isArray(rows) ? rows : [] });
  } catch (error) {
    console.error('[Design Engineer] Failed to list projects:', error);
    res.status(500).json({ error: error.message || 'Failed to list projects.' });
  }
});

app.post('/api/projects', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  const { name, description } = req.body || {};

  const cleanName = String(name || '').trim();
  if (!cleanName) {
    return res.status(400).json({ error: 'Project name is required.' });
  }

  try {
    const rows = await pgQuery('projects', {
      token: auth.token,
      method: 'POST',
      query: 'select=*',
      body: {
        user_id: auth.user.id,
        name: cleanName,
        description: String(description || '').trim() || null,
        status: 'active',
      },
      prefer: 'return=representation',
    });

    const project = Array.isArray(rows) ? rows[0] : null;
    if (!project) {
      return res.status(500).json({ error: 'Could not create the project.' });
    }

    res.json({ project });
  } catch (error) {
    console.error('[Design Engineer] Failed to create project:', error);
    res.status(500).json({
      error: error.message || 'Failed to create project.',
    });
  }
});

app.get('/api/projects/:id', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  try {
    const rows = await pgQuery('projects', {
      token: auth.token,
      query: `id=eq.${req.params.id}&select=*&limit=1`,
    });

    const project = Array.isArray(rows) ? rows[0] : null;
    if (!project) {
      return res.status(404).json({ error: 'Project not found.' });
    }

    const contexts = await pgQuery('design_contexts', {
      token: auth.token,
      query: `project_id=eq.${req.params.id}&select=screen_name,updated_at`,
    });

    res.json({
      project,
      fetchedScreens: Array.isArray(contexts) ? contexts : [],
    });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to load project.' });
  }
});

app.patch('/api/projects/:id', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  const allowed = ['name', 'description', 'status', 'repository', 'base_branch', 'stack', 'coding_agent', 'model_provider', 'model_id'];
  const body = req.body || {};
  const patch = {};

  for (const key of allowed) {
    if (body[key] !== undefined) patch[key] = body[key];
  }
  // A stack picked by the person always wins over a detected one.
  if (patch.stack !== undefined) patch.stack_source = patch.stack ? 'user' : null;
  // A new repository or branch makes the previous repository context stale.
  if (patch.repository !== undefined || patch.base_branch !== undefined) patch.repo_context = null;
  if (['coding_agent','model_provider','model_id'].some(k => k in patch)) {
    try {
      const rows = await pgQuery('projects',{token:auth.token,query:
        `id=eq.${req.params.id}&select=coding_agent,model_provider,model_id&limit=1`});
      const prior = rows?.[0];
      if (!prior) return res.status(404).json({error:'Project not found'});
      const selection = validateSelection({
        agent:patch.coding_agent ?? prior.coding_agent,
        provider:patch.model_provider ?? prior.model_provider,
        model:patch.model_id === undefined ? prior.model_id : patch.model_id
      });
      patch.coding_agent=selection.agent;
      patch.model_provider=selection.provider;
      patch.model_id=selection.model;
      patch.execution_mode=['gemini-api','direct-api'].includes(selection.agent)?'direct-api':'cli';
    } catch(error) { return res.status(400).json({error:error.message}); }
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'Nothing to update.' });
  }

  try {
    const rows = await pgQuery('projects', {
      token: auth.token,
      method: 'PATCH',
      query: `id=eq.${req.params.id}`,
      body: patch,
      prefer: 'return=representation',
    });

    const project = Array.isArray(rows) ? rows[0] : null;
    if (!project) {
      return res.status(404).json({ error: 'Project not found.' });
    }

    res.json({ project });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to update project.' });
  }
});

app.delete('/api/projects/:id', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  try {
    await pgQuery('projects', {
      token: auth.token,
      method: 'DELETE',
      query: `id=eq.${req.params.id}`,
    });

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to delete project.' });
  }
});

// -----------------------------------------------------------------------------
// ME
// -----------------------------------------------------------------------------

app.get('/auth/me', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  try {
    const [profile, github, projects, codexRow] = await Promise.all([
      getProfile(auth.user.id, auth.token),
      getGithubConnectionWithToken(auth.user.id, auth.token),
      pgQuery('projects', {
        token: auth.token,
        query: `user_id=eq.${auth.user.id}&order=created_at.desc&select=*`,
      }),
      pgQuery('codex_accounts', {
        token: auth.token,
        query: `user_id=eq.${auth.user.id}&select=*&limit=1`,
      }),
    ]);

    const codexSaved = !!(
      Array.isArray(codexRow)
        ? codexRow[0]?.credential_reference
        : null
    );

    // Never restore a user's credentials into a shared server directory.
    const codexConnected=codexSaved;

    res.json({
      user: {
        id: auth.user.id,
        email: auth.user.email,
        created_at: auth.user.created_at,
      },
      profile: profile || null,
      github: {
        connected: !!github?.githubToken,
        githubUser: github?.githubToken ? github.github_username : null,
      },
      projects: Array.isArray(projects) ? projects : [],
      isAdmin: isAdmin(auth.user),
      codex: codexConnected
        ? {
            connected: true,
            codexUser: codexAccountEmail(codexRow?.[0]) || 'Codex connected',
          }
        : {
            connected: false,
            codexUser: null,
            credentialsSaved: codexSaved,
          },
    });
  } catch (error) {
    console.error('[Design Engineer] /auth/me failed:', error);
    res.status(500).json({ error: error.message || 'Failed to load account.' });
  }
});

// -----------------------------------------------------------------------------
// CODEX AUTH
// -----------------------------------------------------------------------------

const deviceSessions = new Map();

function newId() {
  return crypto.randomBytes(16).toString('hex');
}

function getCodexLoginStatus(home = CODEX_HOME) {
  return new Promise((resolve) => {
    if (!fs.existsSync(CODEX_CLI_BIN)) {
      console.error('[Design Engineer] Codex CLI not found:', CODEX_CLI_BIN);
      resolve('pending');
      return;
    }

    const statusChild = spawn(
      process.execPath,
      [CODEX_CLI_BIN, 'login', 'status'],
      {
        cwd: __dirname,
        env: isolatedCodexAuthEnv(home),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let stdout = '';
    let stderr = '';

    statusChild.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    statusChild.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    statusChild.on('close', (code) => {
      const combined = `${stdout}\n${stderr}`;
      const loggedIn =
        code === 0 &&
        !/(not logged in|not authenticated|unauthenticated)/i.test(combined) &&
        (/logged in/i.test(combined) ||
          /authenticated/i.test(combined) ||
          /signed in/i.test(combined) ||
          !!readCodexAuthFile(home));

      resolve(loggedIn ? 'connected' : 'pending');
    });

    statusChild.on('error', () => resolve('pending'));
  });
}

function readCodexAuthFile(home = CODEX_HOME) {
  const authPath = path.join(home, 'auth.json');
  if (!fs.existsSync(authPath)) return null;
  try {
    return fs.readFileSync(authPath, 'utf8');
  } catch {
    return null;
  }
}

function parseCodexUser(authJson) {
  try {
    const parsed = JSON.parse(authJson);
    // Codex commonly keeps the email in id_token JWT claims rather than
    // top-level auth.json. Decode only for display; never trust these claims
    // for authorization (Supabase verifies that separately).
    function decode(jwt) {
      if (typeof jwt !== 'string' || jwt.split('.').length !== 3) return {};
      try { return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')) || {}; }
      catch { return {}; }
    }
    const claims = decode(parsed.tokens?.id_token || parsed.id_token);
    const access = decode(parsed.tokens?.access_token || parsed.access_token);
    const profile = 'https://api.openai.com/profile';
    const candidate = [
      parsed.email, parsed.user?.email, parsed.userinfo?.email, parsed.account?.email,
      claims.email, claims[profile]?.email, access.email, access[profile]?.email
    ].find(value => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
    const userId =
      parsed.user_id ||
      parsed.user?.id ||
      parsed.userinfo?.sub ||
      parsed.tokens?.account_id ||
      claims.sub;
    return {
      email: typeof candidate === 'string' ? candidate : null,
      userId: userId
        ? String(userId).slice(0, 128)
        : (() => {
            const token =
              parsed.tokens?.access_token ||
              parsed.OPENAI_API_KEY ||
              authJson;
            return crypto
              .createHash('sha256')
              .update(token)
              .digest('hex')
              .slice(0, 32);
          })(),
    };
  } catch {
    return { email: null, userId: 'codex-cli-user' };
  }
}

async function persistCodexCredentials(userId, token, home = CODEX_HOME) {
  const authJson = readCodexAuthFile(home);
  if (!authJson) return;

  const configTomlPath = path.join(home, 'config.toml');
  let configToml = null;
  if (fs.existsSync(configTomlPath)) {
    try {
      configToml = fs.readFileSync(configTomlPath, 'utf8');
    } catch {
      configToml = null;
    }
  }

  const info = parseCodexUser(authJson);
  const encrypted = encryptText(
    JSON.stringify({ authJson, configToml })
  );

  const now = new Date().toISOString();

  await pgQuery('codex_accounts', {
    token,
    method: 'POST',
    query: 'on_conflict=user_id',
    body: {
      user_id: userId,
      codex_user_id: info.userId,
      codex_email: info.email,
      auth_type: 'codex-cli-browser-auth',
      credential_reference: encrypted,
      status: 'active',
      last_verified_at: now,
      updated_at: now,
    },
    prefer: 'resolution=merge-duplicates,return=representation',
  });
}

// Older saved credentials may contain an email that the previous parser missed.
function codexAccountEmail(row) {
  if (!row) return null;
  if (row.codex_email) return row.codex_email;
  if (!row.credential_reference) return null;
  try {
    const saved = JSON.parse(decryptText(row.credential_reference));
    return parseCodexUser(saved.authJson).email;
  } catch { return null; }
}

async function findCodexAccount(userId, token) {
  const rows = await pgQuery('codex_accounts', {
    token,
    query: `user_id=eq.${userId}&select=*&limit=1`,
  });
  return Array.isArray(rows) ? rows[0] || null : null;
}

// Restores the user's Codex CLI credentials from the DB when CODEX_HOME does
// not already hold them. Returns true when the CLI is authenticated for this
// user afterwards.
async function ensureCodexCredential(userId, token) {
  // Stored auth is restored only in a per-job isolated home at execution time.
  const row=await findCodexAccount(userId,token);
  return !!row?.credential_reference;
}

function markCodexConnected() {
  // No-op in the DB world: we persist credentials on approval. Kept as a
  // single place to update last_verified_at if needed later.
}

app.get('/auth/codex/status', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  try {
    const connected = await ensureCodexCredential(auth.user.id, auth.token);

    if (connected) {
      const acc = await findCodexAccount(auth.user.id, auth.token);
      const hint = codexAccountEmail(acc) || 'Codex connected';
      return res.json({ connected: true, codexUser: hint, credentialsSaved: true });
    }

    const acc = await findCodexAccount(auth.user.id, auth.token);

    return res.json({
      connected: false,
      codexUser: codexAccountEmail(acc) || null,
      credentialsSaved: !!acc,
    });
  } catch (error) {
    console.error('[Design Engineer] Codex status check failed:', error);
    return res.json({ connected: false, codexUser: null });
  }
});

function isLocalBackendUrl() {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(
    BACKEND_URL
  );
}

// Codex device login must never inherit server-side Supabase/GitHub secrets.
function isolatedCodexAuthEnv(home){
  return {
    PATH:process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME:home,
    CODEX_HOME:home,
    XDG_CONFIG_HOME:path.join(home,'.config'),
    XDG_DATA_HOME:path.join(home,'.local','share'),
    TERM:'dumb',
    NO_COLOR:'1'
  };
}
function parseCodexDeviceAuthOutput(text) {
  const clean = String(text).replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
  const urlMatch = clean.match(/https:\/\/[^\s]+/);
  const codeMatch = clean.match(/\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/);

  return {
    verificationUrl: urlMatch
      ? urlMatch[0].replace(/[).,]+$/, '')
      : null,
    userCode: codeMatch ? codeMatch[0] : null,
  };
}

function startCodexAuth(deviceCode, userId, accessToken) {
  return new Promise((resolve, reject) => {
    const entry = deviceSessions.get(deviceCode);

    if (!entry) {
      reject(new Error('Session expired before Codex CLI auth started.'));
      return;
    }

    if (!fs.existsSync(CODEX_CLI_BIN)) {
      reject(
        new Error(
          'Codex CLI is not installed in this backend. Install @openai/codex or rebuild the Docker image.'
        )
      );
      return;
    }

    // The Codex process runs inside a Docker container or remote server.
    // Even if BACKEND_URL is localhost, the CLI cannot open a browser on the
    // user's desktop. Always use a visible device-code sign-in by default.
    // Only opt into browser auth explicitly for a native (non-container) setup.
    const useDeviceAuth = process.env.CODEX_BROWSER_AUTH !== '1';

    const args = useDeviceAuth
      ? [CODEX_CLI_BIN, 'login', '--device-auth']
      : [CODEX_CLI_BIN, 'login'];

    const child = spawn(process.execPath, args, {
      cwd: __dirname,
      env: isolatedCodexAuthEnv(entry.home),
      stdio: useDeviceAuth ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    });

    entry.process = child;

    let resolved = false;
    let deviceAuthOutput = '';
    let deviceAuthTimer = null;

    function finish(payload) {
      if (resolved) return;
      resolved = true;
      if (deviceAuthTimer) clearTimeout(deviceAuthTimer);
      resolve(payload);
    }

    child.on('error', (error) => {
      entry.status = 'expired';
      if (!resolved) {
        resolved = true;
        reject(error);
      }
    });

    child.on('exit', async (code) => {
      if (entry.status === 'approved') return;

      try {
        if (code === 0 && (await getCodexLoginStatus(entry.home)) === 'connected') {
          await persistCodexCredentials(userId, accessToken, entry.home);
          entry.status = 'approved';
          const savedAccount = await findCodexAccount(entry.userId, entry.accessToken);
          entry.codexUser = codexAccountEmail(savedAccount) || 'Codex connected';
          return;
        }
      } catch (error) {
        console.error('[Design Engineer] Failed to verify Codex sign-in:', error);
      }

      if (code !== 0) {
        entry.status = 'expired';
        entry.error = 'Codex sign-in did not complete. Please try again.';
      } else {
        entry.processExited = true;
      }

      if (useDeviceAuth && !resolved) {
        resolved = true;
        reject(
          new Error(
            'Codex sign-in could not start. Please try again in a moment.'
          )
        );
      }
    });

    if (useDeviceAuth) {
      const readOutput = (chunk) => {
        deviceAuthOutput += chunk.toString();
        const parsed = parseCodexDeviceAuthOutput(deviceAuthOutput);

        if (parsed.verificationUrl && parsed.userCode) {
          finish({
            deviceAuth: true,
            verificationUrl: parsed.verificationUrl,
            userCode: parsed.userCode,
          });
        }
      };

      child.stdout.on('data', readOutput);
      child.stderr.on('data', readOutput);

      deviceAuthTimer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          reject(new Error('Codex did not return a device code. Please try again.'));
        }
      }, 15000);
      deviceAuthTimer.unref?.();
    } else {
      // The CLI opens the browser for its normal OAuth flow; no one-time code
      // is needed. Resolve once the child process is successfully started.
      child.once('spawn', () => finish({ deviceAuth: false }));
    }
  });
}

app.post('/auth/codex/device', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  try {
    const alreadyConnected = await ensureCodexCredential(auth.user.id, auth.token);

    if (alreadyConnected) {
      console.log(`[Design Engineer] Codex already authenticated for user ${auth.user.id}`);

      return res.json({
        device_code: '',
        expires_in: 0,
        interval: 3,
        alreadyAuthenticated: true,
        codexUser: codexAccountEmail(await findCodexAccount(auth.user.id, auth.token)) ||
          'Codex account connected',
      });
    }

    const deviceCode = newId();

    const entry = {
      deviceCode,
      userId: auth.user.id,
      accessToken: auth.token,
      status: 'pending',
      codexUser: null,
      process: null,
      error: null,
      expiresAt: Date.now() + 15 * 60 * 1000,
      home: fs.mkdtempSync(path.join(os.tmpdir(),'design-engineer-codex-login-')),
    };

    deviceSessions.set(deviceCode, entry);
    const cleanupTimer=setTimeout(()=>{
      const current=deviceSessions.get(deviceCode);
      if(current===entry)deviceSessions.delete(deviceCode);
      fs.promises.rm(entry.home,{recursive:true,force:true}).catch(()=>{});
    },15*60*1000);
    cleanupTimer.unref?.();

    const started = await startCodexAuth(deviceCode, auth.user.id, auth.token);

    res.json({
      device_code: deviceCode,
      expires_in: 900,
      interval: 3,
      browserAuth: !started.deviceAuth,
      deviceAuth: !!started.deviceAuth,
      verificationUrl: started.verificationUrl || null,
      userCode: started.userCode || null,
    });
  } catch (error) {
    console.error('[Design Engineer] Codex device auth failed:', error);
    res.status(500).json({ error: error.message || 'Codex CLI authentication failed.' });
  }
});

app.get('/auth/codex/device/:deviceCode/status', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  const entry = deviceSessions.get(req.params.deviceCode);

  if (!entry || entry.userId !== auth.user.id) {
    return res.status(404).json({ status: 'expired', codexUser: null });
  }

  if (entry.expiresAt < Date.now() && entry.status === 'pending') {
    entry.status = 'expired';
    entry.error = 'Codex browser sign-in expired. Please try again.';
  }

  if (entry.status === 'pending') {
    const loginStatus = await getCodexLoginStatus(entry.home);
    if (loginStatus === 'connected') {
      try {
        await persistCodexCredentials(entry.userId, entry.accessToken, entry.home);
        entry.status = 'approved';
        const savedAccount = await findCodexAccount(entry.userId, entry.accessToken);
          entry.codexUser = codexAccountEmail(savedAccount) || 'Codex connected';
      } catch (error) {
        console.error('[Design Engineer] Failed to persist Codex credentials:', error);
        entry.status = 'expired';
        entry.error = 'Codex signed in, but its credentials could not be saved. Please try again.';
      }
    }
  }

  res.json({
    status: entry.status,
    codexUser: entry.codexUser,
    error: entry.error,
  });
});

app.post('/auth/codex/logout', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  try {
    // Per-user credentials live in Supabase and are restored only for an
    // isolated job; never log out a shared process-global Codex home.
    // Clear the stored credential so the next sign-in can authenticate a
    // different account instead of silently restoring the old one.
    await pgQuery('codex_accounts', {
      token: auth.token,
      method: 'PATCH',
      query: `user_id=eq.${auth.user.id}`,
      body: {
        status: 'inactive',
        credential_reference: null,
        updated_at: new Date().toISOString(),
      },
    });

    res.json({ success: true });
  } catch (error) {
    console.error('[Design Engineer] Codex logout failed:', error);
    res.status(500).json({ error: error.message || 'Codex logout failed.' });
  }
});

// -----------------------------------------------------------------------------
// REPOSITORIES & BRANCHES
// -----------------------------------------------------------------------------

async function githubFetch(conn, endpoint, options = {}) {
  return fetch(`https://api.github.com${endpoint}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${conn.githubToken}`,
      'User-Agent': 'design-engineer-plugin',
      ...(options.headers || {}),
    },
  });
}

app.get('/api/repos', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  const conn = await requireGithubConnection(auth, res);
  if (!conn) return;

  try {
    const r = await githubFetch(
      conn,
      '/user/repos?per_page=100&sort=updated',
      { headers: { Accept: 'application/json' } }
    );

    const data = await safeJson(await r.text());

    if (r.status === 401) {
      return res.status(401).json({
        error: 'GitHub authorization expired or was revoked. Reconnect GitHub in the plugin.',
        code: 'GITHUB_REAUTH_REQUIRED',
      });
    }

    if (!Array.isArray(data)) {
      return res.status(502).json({ error: 'Unexpected GitHub response', detail: data });
    }

    res.json({
      repos: data.map((repo) => ({
        fullName: repo.full_name,
        private: repo.private,
      })),
    });
  } catch (error) {
    console.error('[Design Engineer] Failed to load repositories:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/repos/:owner/:repo/branches', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  const conn = await requireGithubConnection(auth, res);
  if (!conn) return;

  try {
    const { owner, repo } = req.params;

    const branch=typeof req.query.branch==='string'?req.query.branch:null;
    const r = await githubFetch(
      conn,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches${branch?'/'+encodeURIComponent(branch):'?per_page=100'}`,
      { headers: { Accept: 'application/json' } }
    );

    const data = await safeJson(await r.text());

    if (r.status === 401) {
      return res.status(401).json({
        error: 'GitHub authorization expired or was revoked. Reconnect GitHub in the plugin.',
        code: 'GITHUB_REAUTH_REQUIRED',
      });
    }

    if(branch && r.status===404)return res.json({branches:[]});
    if(branch && r.ok && data?.name===branch)return res.json({branches:[{name:data.name}]});
    if (!r.ok || !Array.isArray(data)) {
      return res.status(r.status===403?403:502).json({ error: 'Unexpected GitHub response' });
    }

    res.json({
      branches: data.map((branch) => ({ name: branch.name })),
    });
  } catch (error) {
    console.error('[Design Engineer] Failed to load branches:', error);
    res.status(500).json({ error: error.message });
  }
});

// Reads the project's repository + branch, stores what it finds, and picks the
// stack automatically when an existing React / React Native app is detected.
app.post('/api/projects/:id/repo-context', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;
  const conn = await requireGithubConnection(auth, res);
  if (!conn) return;
  try {
    const rows = await pgQuery('projects', {
      token: auth.token,
      query: `id=eq.${encodeURIComponent(req.params.id)}&select=id,repository,base_branch,stack,stack_source&limit=1`,
    });
    const project = Array.isArray(rows) ? rows[0] : null;
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    if (!project.repository || !project.base_branch) {
      return res.status(400).json({ error: 'Choose a repository and branch first.' });
    }
    const [owner, repo] = getRepositoryParts(project.repository);
    const gh = (endpoint, accept) => githubFetch(conn, endpoint, { headers: { Accept: accept } });
    const context = await repoContext.analyzeRepository(gh, owner, repo, project.base_branch);

    const patch = { repo_context: context };
    if (context.stack) {
      patch.stack = context.stack;
      patch.stack_source = 'detected';
    } else if (project.stack_source === 'detected') {
      // The earlier detection no longer applies to this branch; ask again.
      patch.stack = null;
      patch.stack_source = null;
    }
    const updated = await pgQuery('projects', {
      token: auth.token,
      method: 'PATCH',
      query: `id=eq.${encodeURIComponent(project.id)}`,
      body: patch,
      prefer: 'return=representation',
    });
    res.json({ project: Array.isArray(updated) ? updated[0] : null, context, autoStack: !!context.stack });
  } catch (error) {
    if (error.code === 'GITHUB_REAUTH_REQUIRED') {
      return res.status(401).json({
        error: 'GitHub authorization expired or was revoked. Reconnect GitHub in the plugin.',
        code: 'GITHUB_REAUTH_REQUIRED',
      });
    }
    console.error('[Design Engineer] Repository context failed:', error?.message || error);
    res.status(502).json({ error: 'Could not read the repository right now. Choose the stack manually or retry.' });
  }
});

// -----------------------------------------------------------------------------
// SAVE DESIGN CONTEXT (Figma -> Supabase)
// -----------------------------------------------------------------------------

function sanitizeFileName(value) {
  return String(value || 'screen')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 150) || 'screen';
}

const validReferencePng = fidelity.validReferencePng;

app.post('/api/screens/fetch', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  const conn = await requireGithubConnection(auth, res);
  if (!conn) return;

  const { projectId, repo, branch, screens } = req.body || {};

  if (!projectId || !repo || !branch || !Array.isArray(screens) || screens.length === 0) {
    return res
      .status(400)
      .json({ error: 'projectId, repo, branch and screens[] (non-empty) are required' });
  }

  try {
    const saved = [];

    for (let index = 0; index < screens.length; index++) {
      const screen = screens[index];
      if (!screen || typeof screen !== 'object') continue;

      const screenName =
        screen.screen || screen.name || `frame-${index + 1}`;

      const { screenshotBase64: _screenshotBase64, fidelityReference, ...designContext } = screen;
      const reference = validReferencePng(fidelityReference);

      const payload = {
        contextVersion: '2.0',
        savedAt: new Date().toISOString(),
        githubUser: conn.github_username || conn.githubUser,
        repository: repo,
        branch,
        screen: designContext,
      };

      const safeName = sanitizeFileName(screenName);

      const row = {
        project_id: projectId,
        user_id: auth.user.id,
        screen_name: safeName,
        content: payload,
        updated_at: new Date().toISOString(),
      };
      // The Figma export is kept beside the context (never inside it, so the
      // coding agent's JSON stays small). Older databases without migration
      // 012 still save the context.
      const save = (body) => pgQuery('design_contexts', {
        token: auth.token,
        method: 'POST',
        query: 'on_conflict=project_id,screen_name',
        body,
        prefer: 'resolution=merge-duplicates,return=representation',
      });
      if (reference && imageStore.enabled) {
        // Stored as an object; the row keeps only its path.
        const storedPath = await imageStore.put(referencePath(projectId, safeName), reference.pngBase64);
        await save({ ...row, reference_path: storedPath, reference_png: null, reference_scale: reference.scale });
      } else if (reference) {
        try {
          await save({ ...row, reference_png: reference.pngBase64, reference_scale: reference.scale });
        } catch (error) {
          if (!/reference_png|reference_scale|column/i.test(String(error?.message || ''))) throw error;
          console.warn('[Design Engineer] design_contexts.reference_png missing; apply migration 012 for fidelity visuals.');
          await save(row);
        }
      } else {
        await save(row);
      }

      saved.push(`${safeName}.json`);
      console.log(`[Design Engineer] Saved design context for ${screenName}`);
    }

    // Remember the working repo + branch on the project itself.
    await pgQuery('projects', {
      token: auth.token,
      method: 'PATCH',
      query: `id=eq.${projectId}`,
      body: { repository: repo, base_branch: branch },
    }).catch(() => {});

    res.json({ success: true, saved, screenCount: saved.length });
  } catch (error) {
    console.error('[Design Engineer] Failed to save Design Context:', error);
    res.status(500).json({ error: error.message || 'Failed to save Design Context' });
  }
});

// -----------------------------------------------------------------------------
// API-key provider connections are backend-owned: Supabase service-role access
// is never exposed to the Figma plugin and always scoped to authenticated users.
async function modelConnectionDb(query,method='GET',payload) {
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  if(!key)throw new Error('SUPABASE_SERVICE_ROLE_KEY must be configured');
  const response=await fetch(SUPABASE_URL+'/rest/v1/model_connections?'+query,{
    method,headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',
      Prefer:'resolution=merge-duplicates,return=representation'},
    body:payload===undefined?undefined:JSON.stringify(payload)
  });
  if(!response.ok)throw new Error('Could not access model connection storage');
  return response.json();
}
async function getModelConnection(userId,provider) {
  const data=await modelConnectionDb(
    'user_id=eq.'+encodeURIComponent(userId)+'&provider=eq.'+encodeURIComponent(provider)+
    '&select=encrypted_credential&limit=1');
  return data[0]||null;
}
// Four supported Direct API providers; allowlisted destinations only.
app.post('/api/models/direct',async(req,res)=>{
  const auth=await requireUser(req,res);if(!auth)return;
  const provider=req.body?.provider;
  try{
    directApi.validProvider(provider);
    let key=req.body?.apiKey;
    if(!key){
      const account=await getModelConnection(auth.user.id,provider);
      if(!account?.encrypted_credential)
        return res.status(401).json({error:'Enter a provider API key to list models.',code:'CONNECTION_REQUIRED'});
      key=decryptText(account.encrypted_credential);
    }
    const models=await directApi.listModels({provider,apiKey:key});
    return res.json({provider,models});
  }catch(error){
    if(error instanceof directApi.DirectApiError||error instanceof geminiApi.GeminiError)
      return res.status(error.status).json({error:error.message,code:error.code});
    console.error('[Design Engineer] Direct model discovery failed:',error?.code||'unknown');
    return res.status(503).json({error:'Could not list models for this provider.',code:'PROVIDER_UNAVAILABLE'});
  }
});
app.post('/api/models/gemini',async(req,res)=>{
  const auth=await requireUser(req,res);if(!auth)return;
  try{
    let key=req.body?.apiKey;
    if(!key){
      const existing=await getModelConnection(auth.user.id,'gemini');
      if(!existing?.encrypted_credential) return res.status(401).json({
        error:'Enter a Gemini API key to load models.',code:'CONNECTION_REQUIRED'});
      key=decryptText(existing.encrypted_credential);
    }
    const models=await geminiApi.listModels(key);
    return res.json({provider:'gemini',models});
  }catch(error){
    if(error instanceof geminiApi.GeminiError)
      return res.status(error.status).json({error:error.message,code:error.code});
    return res.status(503).json({error:'Gemini model catalog unavailable.'});
  }
});
app.get('/api/agents',async(req,res)=>{
  const auth=await requireUser(req,res);if(!auth)return;
  res.json({agents:CODING_AGENTS,providers:MODEL_PROVIDERS});
});
app.get('/api/models', async (req,res)=>{
  const auth=await requireUser(req,res);if(!auth)return;
  return res.status(410).json({error:'Use the Direct API model catalog.'});
});
// A verification response must be based on a real provider request, not merely
// successful encryption or a model appearing in the catalog.
async function modelVerifyRequest(req,res,saveConnection) {
  const auth=await requireUser(req,res);if(!auth)return;
  const {agent='claude',provider,model=null,apiKey}=req.body||{};
  try {
    const selection=validateSelection({agent,provider,model});
    let key=apiKey;
    if(key===undefined||key==='') {
      const existing=await getModelConnection(auth.user.id,selection.provider);
      if(existing?.encrypted_credential)key=decryptText(existing.encrypted_credential);
    }
    if(saveConnection&&!apiKey)
      throw new ModelAccessError('A new API key is required to create this connection.','KEY_REQUIRED',400);
    const verified=['gemini-api','direct-api'].includes(selection.agent)
      ? await directApi.verify({provider:selection.provider,apiKey:key,model:selection.model})
      : await verifyModelAccess({
          agent:selection.agent,provider:selection.provider,model:selection.model,apiKey:key
        });
    if(saveConnection) {
      await modelConnectionDb('on_conflict=user_id,provider','POST',{
        user_id:auth.user.id,provider:selection.provider,auth_type:'api_key',
        status:'verified',encrypted_credential:encryptText(apiKey),
        updated_at:new Date().toISOString()
      });
    }
    // Never send API keys or decrypted credential values in an API response.
    return res.json({connected:true,...verified});
  }catch(error){
    if(error instanceof directApi.DirectApiError || error instanceof geminiApi.GeminiError)
      return res.status(error.status).json({error:error.message,code:error.code});
    if(error instanceof ModelAccessError)
      return res.status(error.status).json({error:error.message,code:error.code});
    console.error('[Design Engineer] Model verification failed:',String(error?.message||'').slice(0,160));
    return res.status(503).json({error:'Connection verification is unavailable.',code:'VERIFICATION_UNAVAILABLE'});
  }
}
app.post('/api/models/verify',async(req,res)=>modelVerifyRequest(req,res,false));
app.post('/api/models/connections',async(req,res)=>modelVerifyRequest(req,res,true));

// -----------------------------------------------------------------------------
// // IMPLEMENT SCREENS WITH CODEX + PR
// -----------------------------------------------------------------------------

function runProcess(command, args, options = {}) {
  const logPrefix = options.logPrefix;

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (logPrefix) {
        text
          .split(/\r?\n/)
          .filter(Boolean)
          .forEach((line) => console.log(`${logPrefix} ${line}`));
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (logPrefix) {
        text
          .split(/\r?\n/)
          .filter(Boolean)
          .forEach((line) => console.log(`${logPrefix} ${line}`));
      }
    });

    child.on('error', reject);

    child.on('close', (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `${command} ${args[0] || ''} failed (${code}): ${stderr || stdout}`
          )
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function githubRequest(conn, endpoint, options = {}) {
  const response = await fetch(`https://api.github.com${endpoint}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${conn.githubToken}`,
      'User-Agent': 'design-engineer-plugin',
      ...(options.headers || {}),
    },
  });

  const body = await safeJson(await response.text());

  if (!response.ok) {
    throw new Error(
      (body && body.message) || `GitHub request failed (${response.status})`
    );
  }

  return body;
}

function getRepositoryParts(repository) {
  const parts = String(repository).split('/').filter(Boolean);
  if (parts.length !== 2) {
    throw new Error('repo must use the owner/name format.');
  }
  return parts;
}

function stackLabel(stack) {
  return stack === 'react-js' ? 'React JS' : 'React Native';
}

function buildImplementationPrompt(
  screens,
  contextDir,
  baseBranch,
  branchName,
  stack,
  repoCtx = null,
  fidelityContract = ''
) {
  const contextLines = repoContext.contextPromptLines(repoCtx);
  const contextBlock = contextLines.length ? `\n${contextLines.join('\n')}\n` : '';
  const screenList = screens
    .map((screen) => `- ${screen.name}: ${path.join(contextDir, screen.fileName)}`)
    .join('\n');

  const projectLabel = stackLabel(stack);
  const isReactNative = stack !== 'react-js';

  const structureHint = isReactNative
    ? 'with an app entry point, src/screens, src/components, src/navigation, and src/theme or src/styles where appropriate'
    : 'with a Vite entry point (index.html + src/main.jsx/tsx), src/pages, src/components, src/routes, and src/theme or src/styles where appropriate';

  const validationHint = isReactNative
    ? '- Start the React Native app using the package manager and command documented in README.md (for example: npm start, npm run android, or npx expo start).'
    : '- Start the React JS (Vite) app using the package manager and command documented in README.md (for example: npm run dev).';

  return `You are implementing multiple Figma screens in an existing ${projectLabel} repository.

Screens and design context files:
${screenList}

Base branch: ${baseBranch}
Working branch: ${branchName}
Requested stack: ${projectLabel}
${contextBlock}
Instructions:
1. Read README.md first, then inspect the complete repository tree, package.json files, and existing source before changing anything.
2. The base branch may contain only README.md. If the app structure is missing, create a standard ${projectLabel} project structure in this repository using the stack and package manager described by README.md. Keep the structure clear and production-ready, ${structureHint}.
3. Preserve any existing ${projectLabel} stack, package manager, naming conventions, and folder structure when those files already exist. Do not create a second app beside an existing app.
4. Implement every supplied screen in the same branch and make the screens reachable through the app's navigation. Use the design context JSON files as the source of truth for layout, typography, spacing, colors, assets, and interactions.
5. Inspect each extracted JSON for navigation relationships, destination names, tap targets, links, or screen transition metadata. Recreate those routes and transitions in the navigation setup, including the initial route and back behavior where the data indicates them.
6. Share components, styles, theme tokens, and navigation configuration when screens have common structure. Do not duplicate whole screen implementations unnecessarily.
7. Do not modify lockfiles or dependencies unless the implementation genuinely requires it. If navigation requires a dependency and the repository has no package setup, add the minimum documented dependency and its configuration.
8. Do not commit the temporary .design-engineer/context files; they will be removed by the orchestrator.
9. Add or update focused tests when the repository has a test setup.
10. Run the repository's relevant validation commands from README and package scripts before finishing.
${fidelityContract}

Testing (${projectLabel}):
${validationHint}

Leave the working tree containing all screen implementations and working navigation, not just placeholder files.`;
}

async function appendTestInstructions(
  worktree,
  screenNames,
  branchName,
  stack
) {
  const readmePath = path.join(worktree, 'README.md');
  if (!fs.existsSync(readmePath)) return;

  const marker = `<!-- design-engineer:${branchName} -->`;
  const current = await fs.promises.readFile(readmePath, 'utf8');
  if (current.includes(marker)) return;

  const screenList = screenNames.map((screenName) => `- ${screenName}`).join('\n');
  const appLabel = stack === 'react-js' ? 'React JS (web) app' : 'React Native app';
  const section = `\n\n${marker}\n## Test implemented screens\n\nThis implementation was generated from the Figma design context for these screens on branch \`${branchName}\`:\n\n${screenList}\n\n1. Clone this branch and install dependencies using the repository's documented package manager.\n2. Start the ${appLabel} using the existing README command.\n3. Open every implemented screen through the navigation flow and verify the initial route, links, transitions, and back behavior.\n4. Verify each screen's layout, typography, spacing, interactions, and responsive behavior against Figma.\n5. Run the repository's documented test and lint commands before accepting the pull request.\n`;

  await fs.promises.writeFile(readmePath, `${current.trimEnd()}${section}`, 'utf8');
}

// Fidelity check time limits. A build holds 15 minutes; keep ~90 s for the
// commit, push and pull request after the last check.
const FIDELITY_JOB_BUDGET_MS=Number(process.env.FIDELITY_JOB_BUDGET_MS)||14*60*1000;
// The check may use up to 9 min of what the agent leaves (job budget 14 min,
// reservation 15 min). 5 min was too short for npm install + an Expo web
// export on a standard-1 container, so the preview never got built.
const FIDELITY_CHECK_BUDGET_MS=Number(process.env.FIDELITY_CHECK_BUDGET_MS)||9*60*1000;
const FIDELITY_RESERVE_MS=90*1000;
const FIDELITY_REPAIR_MIN_MS=Number(process.env.FIDELITY_REPAIR_MIN_MS)||5*60*1000;
const FIDELITY_REPAIR_ROUNDS=Math.max(0,Math.min(3,Number(process.env.FIDELITY_REPAIR_ROUNDS??1)));

const { createOrRecoverPullRequest } = require('./services/pull-request');

async function implementScreensInBranch(conn, repository, baseBranch, screens, stack, selection, auth, repoCtx, jobId) {
  const startedAt = Date.now();
  const jobBudgetMs = FIDELITY_JOB_BUDGET_MS;
  const screenNames = screens.map((screen) => screen.name);
  const branchName = 'implement/job-' + jobId;

  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'design-engineer-'));
  // Codex may rotate its refresh token during any run, including one that
  // later fails. Save it back on every path (only if no other login or build
  // replaced the saved credential meanwhile), before the temp folder goes.
  let originalCodexCredential=null;
  let originalCodexAuth=null;
  let codexHome=null;
  let codexSaved=false;
  async function saveRotatedCodex(){
    if(codexSaved||!originalCodexCredential||!originalCodexAuth||!codexHome)return;
    codexSaved=true;
    try{
      const updated=readCodexAuthFile(codexHome);
      if(updated && updated!==originalCodexAuth && parseCodexUser(updated).userId===parseCodexUser(originalCodexAuth).userId){
        const old=JSON.parse(decryptText(originalCodexCredential));
        await pgQuery('codex_accounts',{token:auth.token,method:'PATCH',query:'user_id=eq.'+encodeURIComponent(auth.user.id)+'&credential_reference=eq.'+encodeURIComponent(originalCodexCredential),body:{credential_reference:encryptText(JSON.stringify({...old,authJson:updated})),updated_at:new Date().toISOString()}});
      }
    }catch{console.warn('[Design Engineer] Codex credential refresh could not be saved');}
  }
  const worktree = path.join(tempRoot, 'repository');
  const contextDir = path.join(worktree, '.design-engineer', 'context');

  // Never store GitHub tokens in clone URLs or .git/config, which coding agents can read.
  const cloneUrl = `https://github.com/${repository}.git`;
  const askpass=path.join(tempRoot,'git-askpass.sh');
  const askpassBody = '#!/bin/sh\ncase "$1" in\n  *Username*) printf "x-access-token\\n" ;;\n  *Password*) printf "%s\\n" "$DESIGN_ENGINEER_GITHUB_TOKEN" ;;\nesac\n';
  await fs.promises.writeFile(askpass,askpassBody,{mode:0o700});
  const gitAuthEnv = {
    ...process.env,
    GIT_ASKPASS:askpass, GIT_TERMINAL_PROMPT:'0',
    DESIGN_ENGINEER_GITHUB_TOKEN:conn.githubToken
  };
  try {
    await runProcess('git', ['clone', '--depth=1', '--branch', baseBranch, cloneUrl, worktree],
      {env:gitAuthEnv});

    await runProcess('git', ['checkout', '-b', branchName], { cwd: worktree });

    // Preserve a root-owned copy of Git metadata OUTSIDE the agent workspace.
    // This is restored before the privileged Git commit/push, so CLI-generated
    // files cannot swap Git hooks/config/filter definitions for server execution.
    const safeGitDir=path.join(tempRoot,'protected-git');
    await fs.promises.cp(path.join(worktree,'.git'),safeGitDir,{recursive:true});

    console.log(`[Design Engineer] Created implementation branch ${branchName}`);

    await fs.promises.mkdir(contextDir, { recursive: true });

    const contextScreens = [];

    for (let index = 0; index < screens.length; index++) {
      const screen = screens[index];
      const screenFileName = `${sanitizeFileName(screen.name).toLowerCase()}-${index + 1}.json`;

      await fs.promises.writeFile(
        path.join(contextDir, screenFileName),
        JSON.stringify(screen.context, null, 2),
        'utf8'
      );

      contextScreens.push({ name: screen.name, fileName: screenFileName });
    }

    // Restore only this user's credentials into a fresh home, never the shared API home.
    const home=path.join(tempRoot,'agent-home');
    await fs.promises.mkdir(home,{recursive:true,mode:0o700});
    const agentEnv={};
    let directConnection=null;
    if (selection.agent === 'codex') {
      const legacy=await findCodexAccount(auth.user.id,auth.token);
      if (!legacy?.credential_reference) throw new Error('Codex account must be connected first.');
      const data=JSON.parse(decryptText(legacy.credential_reference));
      originalCodexCredential=legacy.credential_reference;
      originalCodexAuth=data.authJson;
      const codexDir=path.join(home,'.codex');
      codexHome=codexDir;
      await fs.promises.mkdir(codexDir,{recursive:true,mode:0o700});
      if(data.authJson)await fs.promises.writeFile(path.join(codexDir,'auth.json'),data.authJson,{mode:0o600});
      if(data.configToml)await fs.promises.writeFile(path.join(codexDir,'config.toml'),data.configToml,{mode:0o600});
    } else if (selection.agent==='gemini-api'||selection.agent==='direct-api') {
      const provider=selection.agent==='gemini-api'?'gemini':selection.provider;
      const connection=await getModelConnection(auth.user.id,provider);
      if(!connection)throw new Error('Connect the selected Direct API provider before implementation.');
      directConnection={provider,apiKey:decryptText(connection.encrypted_credential)};
    } else if (selection.agent==='claude') {
      const provider=selection.agent==='claude'?'anthropic':selection.provider;
      const connection=await getModelConnection(auth.user.id,provider);
      if(!connection)throw new Error('Connect the model provider before implementation.');
      const names={anthropic:'ANTHROPIC_API_KEY',openai:'OPENAI_API_KEY','ollama-cloud':'OLLAMA_API_KEY',
        deepseek:'DEEPSEEK_API_KEY',moonshotai:'MOONSHOT_API_KEY'};
      if(!names[provider])throw new Error('Unsupported model connection.');
      agentEnv[names[provider]]=decryptText(connection.encrypted_credential);
    }
    const runAgent=async(prompt,timeoutMs)=>{
      if(directConnection){
        await directApi.execute({provider:directConnection.provider,workspace:worktree,contextDir,
          model:selection.model,apiKey:directConnection.apiKey,prompt});
      }else{
        await executeCodingAgent({selection,workspace:worktree,home,env:agentEnv,prompt,
          ...(timeoutMs?{timeoutMs}:{})});
      }
    };
    const contract=fidelity.enabled()?fidelity.promptContract(screens,stack):'';
    await runAgent(buildImplementationPrompt(contextScreens,contextDir,baseBranch,branchName,stack,repoCtx,contract));
    console.log('[Design Engineer] '+selection.agent+' completed');

    // Fidelity check: render the result, measure it against Figma, and give
    // the agent one round to fix what's off while the time budget allows.
    // Runs on a copy, never fails the build, and never adds files to the PR.
    let fidelityResult=null;
    if(fidelity.enabled()) try{
      fidelityResult=await fidelity.checkWithRepair({
        worktree,scratchRoot:tempRoot,runAgent,
        screens:screens.map((screen)=>({name:screen.name,context:screen.context,referencePng:screen.referencePng||null})),
        remainingMs:()=>jobBudgetMs-(Date.now()-startedAt),
        checkBudgetMs:FIDELITY_CHECK_BUDGET_MS,reserveMs:FIDELITY_RESERVE_MS,
        repairMinMs:FIDELITY_REPAIR_MIN_MS,repairRounds:FIDELITY_REPAIR_ROUNDS,
      });
      console.log(`[Design Engineer] Fidelity: ${fidelityResult.status==='measured'?fidelityResult.score:fidelityResult.reason}`);
    }catch(error){
      // A fidelity bug must never cost the user their pull request.
      console.error('[Design Engineer] Fidelity check crashed:',error?.message||error);
      fidelityResult={status:'unavailable',reason:'the fidelity check hit an internal error',target:fidelity.target(),rounds:[]};
    }

    await saveRotatedCodex();
    // Replace repository control metadata with the original root-owned copy.
    // Only generated source changes are carried forward to the Git operations.
    await fs.promises.rm(path.join(worktree,'.git'),{recursive:true,force:true});
    await fs.promises.cp(safeGitDir,path.join(worktree,'.git'),{recursive:true});

    await fs.promises.rm(path.join(worktree, '.design-engineer'), {
      recursive: true,
      force: true,
    });

    // Validate agent output before adding the server-generated README section.

    // The agent worktree belongs to its temporary UID. Use Git's explicit
    // safe.directory override, disable hooks, and ignore server global configs.
    const safeGit=['-c',`safe.directory=${worktree}`,'-c','core.hooksPath=/dev/null'];
    const postAgentGitEnv={...gitAuthEnv,GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_CONFIG_NOSYSTEM:'1'};
    await runProcess('git', [...safeGit,'config', 'user.name', 'Design Engineer'],
      { cwd: worktree, env:postAgentGitEnv });
    await runProcess('git', [...safeGit,'config', 'user.email', 'design-engineer[bot]@users.noreply.github.com'],
      { cwd: worktree, env:postAgentGitEnv });
    await runProcess('git', [...safeGit,'add', '-A'], { cwd: worktree, env:postAgentGitEnv });
    const staged = await runProcess('git', [...safeGit,'diff','--cached','--name-only','--diff-filter=AM','-z'], {cwd:worktree,env:postAgentGitEnv});
    if (!staged.stdout.split('\0').some(file => /\.(?:[cm]?[jt]sx?|vue|svelte|html|css|scss|sass|less)$/i.test(file))) {
      throw new Error('Coding agent generated no application source changes. No implementation branch was pushed.');
    }
    await appendTestInstructions(worktree, screenNames, branchName, stack);
    await runProcess('git', [...safeGit,'add','-A'], {cwd:worktree,env:postAgentGitEnv});
    await runProcess('git', [...safeGit,'commit', '-m', `Implement ${screenNames.join(', ')}`],
      { cwd: worktree, env:postAgentGitEnv });
    await runProcess('git', [...safeGit,'push', 'origin', branchName],
      { cwd: worktree, env:postAgentGitEnv });

    const [owner, repo] = getRepositoryParts(repository);

    const pullRequest = await createOrRecoverPullRequest(
      (endpoint, options) => githubRequest(conn, endpoint, options),
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      {
        owner,
        title: `Implement ${screenNames.join(', ')}`,
        head: branchName,
        base: baseBranch,
        body: `## Design Engineer implementation\n\nScreens:\n${screenNames
          .map((screenName) => `- ${screenName}`)
          .join('\n')}\n\n${selection.agent} implemented all selected screens together from the saved Figma design contexts, including navigation. See the README test steps in this branch before merging.${isAdmin(auth.user)?fidelity.report.toMarkdown(fidelityResult):''}`,
      }
    );

    console.log(`[Design Engineer] Pull request created: ${pullRequest.html_url}`);

    return {
      screens: screenNames,
      branch: branchName,
      pullRequestUrl: pullRequest.html_url,
      ...(fidelityResult ? { fidelity: fidelityResult } : {}),
    };
  } finally {
    await saveRotatedCodex();
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
  }
}

// -----------------------------------------------------------------------------
// IMPLEMENTATION PLAN (preview only — never writes code or raises a PR)
// -----------------------------------------------------------------------------

function describeDesignContext(row) {
  const content = row && row.content;
  const ctx =
    content && content.screen && typeof content.screen === 'object'
      ? content.screen
      : content;

  if (!ctx || typeof ctx !== 'object') return null;

  const summary = ctx.summary || {};
  const page = ctx.page && ctx.page.name ? ctx.page.name : null;
  const size =
    typeof ctx.width === 'number' && typeof ctx.height === 'number'
      ? `${Math.round(ctx.width)}×${Math.round(ctx.height)}`
      : null;

  const parts = [];
  if (typeof summary.textNodeCount === 'number')
    parts.push(`${summary.textNodeCount} text`);
  if (typeof summary.imageNodeCount === 'number')
    parts.push(`${summary.imageNodeCount} image${summary.imageNodeCount === 1 ? '' : 's'}`);
  if (typeof summary.componentCount === 'number')
    parts.push(`${summary.componentCount} component${summary.componentCount === 1 ? '' : 's'}`);

  return {
    name: ctx.screen || row.screen_name,
    size,
    page,
    detail: parts.join(', '),
    nodes:
      typeof summary.nodeCount === 'number'
        ? summary.nodeCount
        : Array.isArray(ctx.elements)
          ? ctx.elements.length
          : 0,
  };
}

function buildImplementationPlan(selectedScreens, repository, baseBranch, stack, repoCtx = null) {
  const firstScreen = selectedScreens[0]?.name || 'screens';
  const proposedBranch = `implement/${sanitizeFileName(firstScreen).toLowerCase()}-screens-${Date.now()}`;
  const projectLabel = stackLabel(stack);
  const isReactNative = stack !== 'react-js';

  const orderHint = isReactNative
    ? 'an app entry point, src/screens, src/components, src/navigation, and src/theme or src/styles'
    : 'a Vite entry point (index.html + src/main.jsx/tsx), src/pages, src/components, src/routes, and src/theme or src/styles';

  const startHint = isReactNative
    ? 'the React Native app using the documented package manager command (for example: npm start, npm run android, or npx expo start)'
    : 'the React JS (Vite) app using the documented package manager command (for example: npm run dev)';

  const screenLines = selectedScreens
    .map((screen) => {
      const info = describeDesignContext({ content: screen.context });
      const bits = [];
      if (info) {
        if (info.size) bits.push(info.size);
        if (info.page) bits.push(`page "${info.page}"`);
        if (info.nodes) bits.push(`${info.nodes} nodes`);
        if (info.detail) bits.push(info.detail);
      }
      return `- ${screen.name}${bits.length ? ` — ${bits.join(', ')}` : ''}`;
    })
    .join('\n');

  const prompt = buildImplementationPrompt(
    selectedScreens.map((screen, index) => ({
      name: screen.name,
      fileName: `${sanitizeFileName(screen.name).toLowerCase()}-${index + 1}.json`,
    })),
    '.design-engineer/context',
    baseBranch,
    proposedBranch,
    stack,
    repoCtx,
    fidelity.enabled() ? fidelity.promptContract(selectedScreens, stack) : ''
  );
  const detected = repoCtx && repoCtx.status === 'existing-app' && repoCtx.summary
    ? `\n**Detected in the branch:** ${repoCtx.summary}` : '';

  const plan = `# Implementation plan

**Repository:** \`${repository}\`
**Base branch:** \`${baseBranch}\`
**Stack:** ${projectLabel}${detected}
**Screens (${selectedScreens.length}):**

${screenLines}

## How the selected coding agent will write the code

1. **Clone** \`${repository}\` at branch \`${baseBranch}\` and create a working branch \`${proposedBranch}\`.
2. **Read README.md, package.json, and the existing source** to learn the stack, package manager, and conventions.
3. **Scaffold only if missing** — build ${orderHint} using the documented package manager. If an app already exists, extend it; never create a second app beside it.
4. **Implement every screen above** from its saved Design Context JSON — layout, typography, colors, spacing, images, and interactions.
5. **Wire navigation** — recreate routes, links, transitions, and back behavior between the screens from the extracted JSON.
6. **Share components, styles, and theme tokens** where screens have common structure; do not duplicate whole screen implementations.
7. **Keep lockfiles and dependencies stable** unless a navigation/feature genuinely requires an addition.
8. **Add or update tests** when the repository has a test setup, then run the documented validation commands (including starting ${startHint}).
9. **Check fidelity** — build the app for the web, render every screen at its Figma frame size in Chromium and measure it against the design: layout, visuals, styles, prototype interactions, motion and responsiveness. When the score is under the target, the agent gets one round to fix the reported problems.
10. **Commit, push, and open a pull request** describing the implemented screens, the fidelity score and the README test steps.

Generating this plan writes no code and raises no pull request.
Only when you click "Start implement" will the selected coding agent build the screens and open the PR.

## Coding agent prompt (exact text that will be sent)

${prompt}`;

  return { plan, proposedBranch, prompt };
}

app.post('/api/screens/plan', async (req, res) => {
  const auth = await requireUser(req, res);
  if (!auth) return;

  const { projectId, screens } = req.body || {};

  if (!projectId || !Array.isArray(screens) || screens.length === 0) {
    return res
      .status(400)
      .json({ error: 'projectId and screens[] (non-empty) are required' });
  }

  try {
    const projectRows = await pgQuery('projects', {
      token: auth.token,
      query: `id=eq.${projectId}&select=*&limit=1`,
    });
    const project = Array.isArray(projectRows) ? projectRows[0] : null;

    if (!project) {
      return res.status(404).json({ error: 'Project not found.' });
    }

    const repository = project.repository;
    const baseBranch = project.base_branch;
    if (project.stack !== 'react-js' && project.stack !== 'react-native') {
      return res.status(400).json({ error: 'Choose a technology stack for this project before planning.' });
    }
    const stack = project.stack;

    if (!repository || !baseBranch) {
      return res.status(400).json({
        error: 'This project has no repository/branch selected yet. Fetch screens first.',
      });
    }

    const screenNames = screens
      .filter((screen) => screen && typeof screen === 'object')
      .map((screen, index) => screen.screen || screen.name || `screen-${index + 1}`)
      .map(sanitizeFileName);

    if (screenNames.length === 0) {
      return res.status(400).json({ error: 'No valid screens were supplied.' });
    }

    let contextRows;
    try {
      contextRows = await pgQuery('design_contexts', {
        token: auth.token,
        query: `project_id=eq.${projectId}&select=screen_name,content`,
      });
    } catch (error) {
      // Database without migration 012: no reference images, check still runs.
      contextRows = await pgQuery('design_contexts', {
        token: auth.token,
        query: `project_id=eq.${projectId}&select=screen_name,content`,
      });
    }

    const byName = new Map(
      (Array.isArray(contextRows) ? contextRows : []).map((row) => [
        row.screen_name,
        row,
      ])
    );

    const selectedScreens = screenNames.map((name) => {
      const row = byName.get(name);
      if (!row?.content) {
        throw new Error(
          `Saved Design Context not found for "${name}". Fetch the screens again before generating a plan.`
        );
      }
      return { name, context: row.content };
    });

    const summary = selectedScreens.map((screen) => {
      const info = describeDesignContext({ content: screen.context });
      return {
        name: screen.name,
        size: info?.size || null,
        page: info?.page || null,
        nodeCount: info?.nodes || 0,
        details: info?.detail || '',
      };
    });

    const { plan, proposedBranch, prompt } = buildImplementationPlan(
      selectedScreens,
      repository,
      baseBranch,
      stack,
      project.repo_context
    );

    console.log(
      `[Design Engineer] Generated implementation plan for ${selectedScreens.length} screen(s) on ${repository}`
    );

    res.json({
      success: true,
      plan,
      prompt,
      proposedBranch,
      stack,
      repository,
      baseBranch,
      screens: summary,
    });
  } catch (error) {
    console.error('[Design Engineer] Failed to generate plan:', error);
    res.status(500).json({ error: error.message || 'Failed to generate the plan.' });
  }
});

// Durable job records use RLS for submission/status and service-role for
// atomic claims. Never send encrypted credentials or screen context to Queues.
async function adminJobQuery(query,method='GET',body,prefer='return=representation') {
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  if(!key)throw new Error('Missing SUPABASE_SERVICE_ROLE_KEY for job orchestration.');
  const response=await fetch(SUPABASE_URL+'/rest/v1/implementation_jobs?'+query,{
    method,
    headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',
      Accept:'application/json',Prefer:prefer},
    body:body===undefined?undefined:JSON.stringify(body)
  });
  if(!response.ok)throw new Error('Could not update implementation job state.');
  const payload=await response.text();
  return payload?JSON.parse(payload):[];
}
function validJobId(id) {
  return typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}
function publicJob(job,{admin=false}={}) {
  // Only admins receive the fidelity report; everyone gets the screen preview.
  return {id:job.id,status:job.status,result:fidelity.report.resultForViewer(job.result||null,{admin}),
    error:job.error||null,createdAt:job.created_at,
    startedAt:job.started_at||null,finishedAt:job.finished_at||null};
}
// Same rules the build uses to load credentials (see /api/screens/implement):
// Codex needs a saved ChatGPT sign-in; key-based agents need the provider key.
// OpenCode can run free models without a key, so it is not checked here.
const AGENT_KEY_PROVIDER={claude:()=> 'anthropic','gemini-api':()=> 'gemini','direct-api':(p)=>p};
async function modelConnectionReady(auth,project){
  let selection;
  try{
    selection=validateSelection({agent:project.coding_agent,provider:project.model_provider,model:project.model_id});
  }catch{return false;}
  try{
    if(selection.agent==='codex')return !!(await findCodexAccount(auth.user.id,auth.token))?.credential_reference;
    const provider=AGENT_KEY_PROVIDER[selection.agent]?.(selection.provider);
    if(!provider)return true;
    return !!(await getModelConnection(auth.user.id,provider));
  }catch{
    // A lookup outage must not block paying users; the build reports it if real.
    return true;
  }
}
app.post('/api/jobs',async(req,res)=>{
  const supplied=req.get('x-design-engineer-job-submit')||'';
  const expected=process.env.GATEWAY_SHARED_SECRET||'';
  if(!expected||!crypto.timingSafeEqual(
    crypto.createHash('sha256').update(supplied).digest(),
    crypto.createHash('sha256').update(expected).digest()))
    return res.status(403).json({error:'Submit jobs through the approved implementation endpoint.'});
  const auth=await requireUser(req,res);if(!auth)return;
  const {projectId,screens}=req.body||{};
  if(!validJobId(projectId)||!Array.isArray(screens)||!screens.length)
    return res.status(400).json({error:'Select a project and at least one screen.'});
  const names=screens.map(item=>typeof item?.screen==='string'?item.screen:
    typeof item?.name==='string'?item.name:'').filter(Boolean);
  if(names.length!==screens.length||names.some(name=>name.length>180))
    return res.status(400).json({error:'Every screen must have a valid name.'});
  try{
    // Explicit ownership check: no job is created for an unrelated project.
    const projects=await pgQuery('projects',{token:auth.token,
      query:'id=eq.'+encodeURIComponent(projectId)+'&select=id,repository,base_branch,stack,coding_agent,model_provider,model_id&limit=1'});
    if(!projects?.length||!projects[0].repository||!projects[0].base_branch||
       !['react-js','react-native'].includes(projects[0].stack))
      return res.status(400).json({error:'Choose a valid project, repository, branch and stack first.'});
    // Refuse before a container starts when the build could only fail at sign-in.
    if(!(await modelConnectionReady(auth,projects[0])))
      return res.status(409).json({error:jobErrors.messageFor('MODEL_NOT_CONNECTED'),code:'MODEL_NOT_CONNECTED'});
    const contexts=await pgQuery('design_contexts',{token:auth.token,
      query:'project_id=eq.'+encodeURIComponent(projectId)+'&select=screen_name'});
    const available=new Set((contexts||[]).map(c=>c.screen_name));
    if(!names.every(name=>available.has(sanitizeFileName(name))))
      return res.status(400).json({error:'Fetch and save all selected Figma screens before implementation.'});
    // Atomic Postgres RPC reserves the user's remaining minutes before
    // inserting the job. Multiple concurrent clicks cannot double-spend.
    // The Figma login is hashed before it is stored; Free minutes are tied to
    // one account per Figma login.
    const figmaUser=typeof req.body?.figmaUser==='string'&&/^[A-Za-z0-9:_-]{1,80}$/.test(req.body.figmaUser)?req.body.figmaUser:null;
    const figmaHash=figmaUser?crypto.createHash('sha256').update('figma:'+figmaUser).digest('hex'):null;
    const jobId=await billing.createJob(auth.user.id,projectId,
      names.map(screen=>({screen})),encryptText(auth.token),figmaHash);
    return res.status(201).json({jobId,status:'queued'});
  }catch(error){
    if(/MINUTES_EXHAUSTED/.test(error?.message||''))
      return res.status(402).json({
        error:'Your implementation minutes are exhausted. Upgrade or renew your plan.',
        code:'MINUTES_EXHAUSTED'
      });
    if(/FREE_ALREADY_USED/.test(error?.message||''))
      return res.status(402).json({
        error:'This Figma account already used its Free minutes with another sign-in. Upgrade to keep building.',
        code:'FREE_ALREADY_USED'
      });
    if(/MINUTES_TOO_LOW/.test(error?.message||''))
      return res.status(402).json({
        error:'A build needs at least 10 minutes available. Upgrade or renew your plan.',
        code:'MINUTES_TOO_LOW'
      });
    if(/BUILD_PAUSED/.test(error?.message||''))
      return res.status(429).json({
        error:'Builds are paused for a few hours after 5 failed builds today. Check your AI model and repository, then try again later.',
        code:'BUILD_PAUSED'
      });
    if(/BUILD_LIMIT/.test(error?.message||''))return res.status(429).json({error:'Build limit reached. Finish active builds or retry later.',code:'BUILD_LIMIT'});
    console.error('[Design Engineer] Job submission failed:',error?.dbCode||error?.status||'database');
    return res.status(503).json({error:'Unable to queue implementation. Retry shortly.'});
  }
});
app.get('/api/jobs/:jobId',async(req,res)=>{
  const auth=await requireUser(req,res);if(!auth)return;
  if(!validJobId(req.params.jobId))return res.status(400).json({error:'Invalid job ID.'});
  try{
    // Only a verified user's own job may be read with the service role.
    // Direct authenticated PostgREST access to result is revoked in 014.
    const jobs=await adminJobQuery(
      'id=eq.'+encodeURIComponent(req.params.jobId)+
      '&user_id=eq.'+encodeURIComponent(auth.user.id)+
      '&select=id,status,result,error,created_at,started_at,finished_at&limit=1');
    if(!jobs?.length)return res.status(404).json({error:'Implementation job not found.'});
    return res.json(publicJob(jobs[0],{admin:isAdmin(auth.user)}));
  }catch{return res.status(503).json({error:'Cannot read job status. Retry shortly.'})}
});

const { LIMITS, runBoundedJob } = require('./services/job-lifecycle');

async function clearReferenceImages(job){
  if(!imageStore.enabled||!validJobId(job?.project_id)||!Array.isArray(job?.screens))return;
  const names=job.screens.map((item)=>sanitizeFileName(item?.screen||item?.name||'')).filter(Boolean);
  if(!names.length)return;
  const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  const filter='project_id=eq.'+encodeURIComponent(job.project_id)+'&screen_name=in.('+
    encodeURIComponent(names.map((n)=>'"'+n.replace(/["\\]/g,'')+'"').join(','))+')&reference_path=not.is.null';
  const response=await fetch(SUPABASE_URL+'/rest/v1/design_contexts?'+filter,{method:'PATCH',
    headers:{apikey:key,Authorization:'Bearer '+key,'Content-Type':'application/json',Prefer:'return=minimal'},
    body:JSON.stringify({reference_path:null,reference_png:null})});
  if(!response.ok)throw new Error('Could not clear reference paths');
  // Object paths are derived from project and screen, so no read is needed.
  await imageStore.remove(names.map((name)=>referencePath(job.project_id,name)));
}


// Internal endpoint is unreachable from the public Worker and enabled only
// inside a Cloudflare per-job Container. No user JWT or provider key is passed
// through the Queue or public API response.
let jobDispatchState='idle';
let implementationHandoff;
function exitIdleJob(){
  if(process.env.DESIGN_ENGINEER_ROLE==='job') setTimeout(()=>process.exit(0),1000).unref();
}
app.post('/internal/jobs/execute',async(req,res)=>{
  if(process.env.DESIGN_ENGINEER_ROLE!=='job')
    return res.status(404).json({error:'Not found.'});
  const expected=process.env.GATEWAY_SHARED_SECRET||'';
  const received=req.get('x-design-engineer-internal-job')||'';
  const left=crypto.createHash('sha256').update(expected).digest();
  const right=crypto.createHash('sha256').update(received).digest();
  if(!expected||!crypto.timingSafeEqual(left,right))
    return res.status(403).json({error:'Forbidden.'});
  const jobId=req.body?.jobId;
  if(!validJobId(jobId))return res.status(400).json({error:'Invalid job.'});
  // Duplicate delivery must not terminate an active execution.
  if(jobDispatchState==='claiming')return res.status(503).json({error:'Job claim in progress.'});
  if(jobDispatchState==='running')return res.status(202).json({accepted:false,jobId});
  jobDispatchState='claiming';
  const claimDeadline=setTimeout(()=>process.exit(1),LIMITS.claimMs);
  try{
    const job=await billing.claimJob(jobId);
    if(!job){res.status(200).json({accepted:false});exitIdleJob();return;}
    jobDispatchState='running';
    res.status(202).json({accepted:true,jobId});
    void runBoundedJob({
      execute:async()=>{
        const token=decryptText(job.encrypted_access_token);
        const proof=crypto.randomBytes(32).toString('hex');
        implementationHandoff={job,proof};
        const result=await postLocalJson('http://127.0.0.1:'+PORT+'/api/screens/implement',{
          headers:{'Authorization':'Bearer '+token,'x-design-engineer-gateway':expected,
            'x-design-engineer-build-proof':proof},
          timeoutMs:LIMITS.executionMs+LIMITS.settlementMs
        });
        const body=result.body||{};
        if(!result.ok||!body.implementations?.[0]?.pullRequestUrl){
          const failure=new Error('Implementation failed.');
          failure.code=jobErrors.fromResponse(body).code;
          throw failure;
        }
        return imageStore.storeBuildImages(jobId,body.implementations[0]);
      },
      meter:()=>billing.meterJob(jobId),
      classify:jobErrors.classify,
      settle:async({status,result})=>{
        const settled=await billing.finishJob(jobId,status,result,
          status==='failed'?jobErrors.messageFor(result.errorCode):null);
        // The Figma export is only the fidelity check's answer key: once a build
        // succeeds it is deleted. Failed builds keep it for the retry.
        if(settled&&status==='completed')await clearReferenceImages(job).catch((error)=>
          console.warn('[Design Engineer] Reference images not cleared:',error?.message||'error'));
        return settled;
      },
      exit:exitIdleJob
    }).catch(()=>{
      console.warn('[Design Engineer] Job settlement request failed',jobId);
    });
  }catch(error){
    console.error('[Design Engineer] Could not claim job:',error?.name||'error');
    if(!res.headersSent)res.status(503).json({error:'Job dispatcher unavailable.'});
    exitIdleJob();
  }finally{
    clearTimeout(claimDeadline);
  }
});

// Deployment 05 dispatches implementations through a durable queue to
// dedicated job containers. No global cross-user implementation lock.
app.post('/api/screens/implement', async (req, res) => {
  // Production implementation is reachable only inside the dedicated job
  // Container. Prevent direct calls to the Express API (including localhost)
  // from bypassing the atomic minute reservation and Queue.
  if(process.env.DESIGN_ENGINEER_ROLE!=='job')
    return res.status(409).json({
      error:'Metered implementations must run through Cloudflare job dispatch. The local API supports billing and checkout testing only.',
      code:'JOB_RUNTIME_REQUIRED'
    });
  const handoff = implementationHandoff;
  if (!handoff || req.get('x-design-engineer-build-proof') !== handoff.proof) {
    return res.status(403).json({ error: 'Build authorization is missing.' });
  }
  implementationHandoff = undefined;
  const job = handoff.job;
  const auth = await requireUser(req, res);
  if (!auth) return;
  if (auth.user.id !== job.user_id) return res.status(403).json({ error: 'Build owner mismatch.' });

  const conn = await requireGithubConnection(auth, res);
  if (!conn) return;

  const { project_id: projectId, screens, repository, base_branch: baseBranch, stack } = job;
  if (!validJobId(projectId) || !Array.isArray(screens) || screens.length === 0 ||
      !repository || !baseBranch || !['react-js', 'react-native'].includes(stack)) {
    return res.status(400).json({ error: 'Invalid build configuration. Submit a fresh build.' });
  }

  try {
    const selection = validateSelection({agent:job.coding_agent,
      provider:job.model_provider,model:job.model_id});

    const screenNames = screens
      .filter((screen) => screen && typeof screen === 'object')
      .map((screen, index) => screen.screen || screen.name || `screen-${index + 1}`)
      .map(sanitizeFileName);

    if (screenNames.length === 0) {
      return res.status(400).json({ error: 'No valid screens were supplied.' });
    }

    let contextRows;
    try {
      // Only the screens being built, so other screens' images are never loaded.
      const nameFilter = screenNames.map((n) => '"' + String(n).replace(/["\\]/g, '') + '"').join(',');
      contextRows = await pgQuery('design_contexts', {
        token: auth.token,
        query: `project_id=eq.${projectId}&screen_name=in.(${encodeURIComponent(nameFilter)})&select=screen_name,content,reference_png,reference_path`,
      });
    } catch(error) {
      if(!/reference_png|column|schema cache/i.test(String(error?.message||''))) throw error;
      contextRows = await pgQuery('design_contexts', {
        token: auth.token,
        query: `project_id=eq.${projectId}&select=screen_name,content`,
      });
    }

    const byName = new Map(
      (Array.isArray(contextRows) ? contextRows : []).map((row) => [
        row.screen_name,
        row,
      ])
    );

    const selectedScreens = await Promise.all(screenNames.map(async (name) => {
      const row = byName.get(name);
      if (!row?.content) {
        throw new Error(
          `Saved Design Context not found for "${name}". Fetch the screens again before starting implementation.`
        );
      }
      let referencePng = row.reference_png || null;
      if (!referencePng && row.reference_path && imageStore.enabled) {
        // A missing image only means the visual score is "not measured".
        referencePng = await imageStore.getBase64(row.reference_path).catch(() => null);
      }
      return { name, context: row.content, referencePng, referencePath: row.reference_path || null };
    }));

    console.log(
      `[Design Engineer] Starting one implementation branch for ${selectedScreens.length} screen(s).`
    );

    const implementation = await implementScreensInBranch(
      conn,
      repository,
      baseBranch,
      selectedScreens,
      stack,
      selection,
      auth,
      job.repo_context,
      job.id
    );

    res.json({ success: true, implementations: [implementation] });
  } catch (error) {
    const code = jobErrors.classify(error);
    console.error('[Design Engineer] Failed to implement screens:', job.id, code);
    res.status(500).json({ error: jobErrors.messageFor(code), code });
  }
});

// -----------------------------------------------------------------------------
// HEALTH CHECK (used by Render's health check / to wake the instance)
// -----------------------------------------------------------------------------

app.get('/healthz', (req, res) => {
  res.json({ ok: true, service: 'design-engineer-backend' });
});

// -----------------------------------------------------------------------------
// START SERVER
// -----------------------------------------------------------------------------

app.listen(PORT, () => {
  console.log(`Design Engineer backend listening on ${BACKEND_URL}`);
  console.log(`[Design Engineer] Codex home: ${CODEX_HOME}`);
  console.log(`[Design Engineer] Codex CLI: ${CODEX_CLI_BIN}`);
  console.log(`[Design Engineer] Supabase: ${SUPABASE_URL || '(not configured)'}`);
  console.log('[Design Engineer] Session storage: Supabase (profiles / projects / connections)');
});