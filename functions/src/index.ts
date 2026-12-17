import crypto from 'node:crypto';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { defineSecret } from 'firebase-functions/params';
import { onRequest } from 'firebase-functions/v2/https';
import { Hono } from 'hono';
import {
  buildConcept2AuthorizeUrl,
  formatConcept2UpdatedAfter,
  getConcept2BaseUrl,
  mapConcept2ApiResult,
} from '../../src/shared/concept2.ts';
import type { Concept2ApiResult, UpsertCardioSessionInput } from '../../src/shared/concept2.ts';

const CONCEPT2_CLIENT_ID = defineSecret('CONCEPT2_CLIENT_ID');
const CONCEPT2_CLIENT_SECRET = defineSecret('CONCEPT2_CLIENT_SECRET');
const OAUTH_STATE_SECRET = defineSecret('OAUTH_STATE_SECRET');

const FIRESTORE_DB_ID = process.env.ERGON_FIRESTORE_DB || 'ergon-db';

if (getApps().length === 0) {
  initializeApp();
}

const adminAuth = getAuth();
const db = getFirestore(FIRESTORE_DB_ID);

interface Concept2TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

interface Concept2PrivateTokensDoc {
  accessToken: string;
  refreshToken: string;
  expiresAtIso: string;
  environment: 'production' | 'development';
  updatedAt: string;
}

interface SignedOAuthStatePayload {
  uid: string;
  nonce: string;
  exp: number;
  redirectUri: string;
  returnUrl: string;
  environment: 'production' | 'development';
}

function getSecretTrimmed(secret: ReturnType<typeof defineSecret>, envKey: string): string {
  return (secret.value() || process.env[envKey] || '').trim();
}

function getStateSecret(): string {
  return (
    getSecretTrimmed(OAUTH_STATE_SECRET, 'OAUTH_STATE_SECRET') ||
    'dev-ergon-emulator-oauth-state-secret'
  );
}

function signState(payload: SignedOAuthStatePayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getStateSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyState(state: string): SignedOAuthStatePayload {
  const parts = state.split('.');
  if (parts.length !== 2) {
    throw new Error('Malformed OAuth state parameter');
  }
  const [encoded, sig] = parts;
  const expected = crypto
    .createHmac('sha256', getStateSecret())
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error('Invalid OAuth state signature');
  }

  const parsed = JSON.parse(
    Buffer.from(encoded, 'base64url').toString('utf8'),
  ) as SignedOAuthStatePayload;
  if (!parsed.uid || !parsed.exp || Date.now() > parsed.exp) {
    throw new Error('OAuth state expired; please try connecting again');
  }
  return parsed;
}

function isAllowedReturnUrl(rawUrl: string): boolean {
  if (rawUrl.startsWith('/')) return true;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'ergon:') return true; // Mobile deep link (React Native Expo)
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
    if (u.hostname === 'ergon-fitness.web.app' || u.hostname === 'ergon-fitness.firebaseapp.com') {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function appendQueryParam(baseUrl: string, key: string, value: string): string {
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

async function verifyBearerUid(authHeader: string | undefined): Promise<string | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    return decoded.uid;
  } catch {
    return null;
  }
}

async function getValidConcept2AccessToken(uid: string): Promise<{
  accessToken: string;
  baseUrl: string;
  environment: 'production' | 'development';
}> {
  const privRef = db.doc(`users/${uid}/private/concept2`);
  const privSnap = await privRef.get();
  if (!privSnap.exists) {
    throw new Error('Concept2 account is not connected. Click Connect Concept2 first.');
  }

  const data = privSnap.data() as Concept2PrivateTokensDoc;
  const environment = data.environment ?? 'production';
  const baseUrl = getConcept2BaseUrl(environment);
  const expiresAtMs = data.expiresAtIso ? new Date(data.expiresAtIso).getTime() : 0;

  if (data.accessToken && expiresAtMs > Date.now() + 30_000) {
    return { accessToken: data.accessToken, baseUrl, environment };
  }

  if (!data.refreshToken) {
    throw new Error('Concept2 session expired. Please reconnect your Concept2 account.');
  }

  const clientId = getSecretTrimmed(CONCEPT2_CLIENT_ID, 'CONCEPT2_CLIENT_ID');
  const clientSecret = getSecretTrimmed(CONCEPT2_CLIENT_SECRET, 'CONCEPT2_CLIENT_SECRET');
  if (!clientId || !clientSecret) {
    throw new Error('Concept2 OAuth app secrets are not configured on the server.');
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
    refresh_token: data.refreshToken,
    scope: 'results:read',
  });

  const resp = await fetch(`${baseUrl}/oauth/access_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Concept2 token refresh failed (${resp.status}): ${text}`);
  }

  const tokenData = (await resp.json()) as Concept2TokenResponse;
  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(
    Date.now() + Math.max(60, (tokenData.expires_in ?? 604800) - 60) * 1000,
  ).toISOString();

  await privRef.set(
    {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAtIso,
      environment,
      updatedAt: nowIso,
    } satisfies Concept2PrivateTokensDoc,
    { merge: true },
  );

  return { accessToken: tokenData.access_token, baseUrl, environment };
}

async function upsertCardioSessionsBatch(
  uid: string,
  items: UpsertCardioSessionInput[],
): Promise<{ importedOrUpdated: number; skippedMissingHr: number }> {
  let importedOrUpdated = 0;
  let skippedMissingHr = 0;

  // Firestore WriteBatch supports up to 500 ops per commit
  const CHUNK_SIZE = 400;
  for (let i = 0; i < items.length; i += CHUNK_SIZE) {
    const chunk = items.slice(i, i + CHUNK_SIZE);
    const batch = db.batch();

    for (const item of chunk) {
      const docRef = db.doc(`users/${uid}/cardioSessions/${item.concept2ResultId}`);
      batch.set(
        docRef,
        {
          concept2ResultId: item.concept2ResultId,
          performedAt: item.performedAt,
          workoutType: item.workoutType,
          category: item.category,
          workDistanceM: item.workDistanceM,
          workTimeTenths: item.workTimeTenths,
          restTimeTenths: item.restTimeTenths,
          avgHr: item.avgHr,
          maxHr: item.maxHr,
          totalHeartbeats: item.totalHeartbeats,
          yieldMPerBeat: item.yieldMPerBeat,
          missingHr: item.missingHr,
          source: item.source,
          notes: item.notes,
        },
        { merge: true },
      );

      if (item.missingHr) {
        skippedMissingHr++;
      } else {
        importedOrUpdated++;
      }
    }

    await batch.commit();
  }

  return { importedOrUpdated, skippedMissingHr };
}

const app = new Hono();

app.use('*', async (c, next) => {
  const start = Date.now();
  await next();
  console.log(
    JSON.stringify({
      event: 'http_request',
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Date.now() - start,
    }),
  );
});

app.notFound((c) => {
  console.warn(
    JSON.stringify({
      event: 'route_not_found',
      method: c.req.method,
      path: c.req.path,
      url: c.req.url,
    }),
  );
  return c.json(
    {
      error: `API route not found: ${c.req.method} ${c.req.path}`,
    },
    404,
  );
});

app.get('/api/health', (c) =>
  c.json({ ok: true, service: 'ergon-functions', database: FIRESTORE_DB_ID }),
);

// Concept2 OAuth 2.0 — Step 1: Generate signed authorize URL
app.get('/api/concept2/auth-url', async (c) => {
  const uid = await verifyBearerUid(c.req.header('authorization'));
  if (!uid) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const rawClientId = CONCEPT2_CLIENT_ID.value() || process.env.CONCEPT2_CLIENT_ID || '';
  const rawClientSecret =
    CONCEPT2_CLIENT_SECRET.value() || process.env.CONCEPT2_CLIENT_SECRET || '';
  const clientId = rawClientId.trim();
  const clientSecret = rawClientSecret.trim();

  if (!clientId || !clientSecret) {
    return c.json(
      {
        error:
          'Concept2 OAuth is not yet configured on the server. Set CONCEPT2_CLIENT_ID and CONCEPT2_CLIENT_SECRET in Firebase Secret Manager, or import a Concept2 CSV export.',
      },
      503,
    );
  }

  const originParam = c.req.query('origin') || c.req.header('origin') || new URL(c.req.url).origin;
  const cleanOrigin = originParam.replace(/\/$/, '');
  const redirectUri = `${cleanOrigin}/api/concept2/callback`;

  const requestedReturnUrl = c.req.query('returnUrl') || `${cleanOrigin}/`;
  const returnUrl = isAllowedReturnUrl(requestedReturnUrl)
    ? requestedReturnUrl
    : `${cleanOrigin}/`;

  const environment: 'production' | 'development' =
    c.req.query('env') === 'development' ? 'development' : 'production';

  const state = signState({
    uid,
    nonce: crypto.randomBytes(12).toString('hex'),
    exp: Date.now() + 15 * 60 * 1000,
    redirectUri,
    returnUrl,
    environment,
  });

  const authorizeUrl = buildConcept2AuthorizeUrl({
    clientId,
    redirectUri,
    environment,
    state,
  });

  console.log(
    JSON.stringify({
      event: 'concept2_auth_url_generated',
      uid,
      environment,
      redirectUri,
      returnUrl,
      clientIdLength: clientId.length,
      clientIdHadWhitespace: rawClientId !== clientId,
      clientSecretHadWhitespace: rawClientSecret !== clientSecret,
    }),
  );

  return c.json({ authorizeUrl, redirectUri });
});

// Concept2 OAuth 2.0 — Step 2: Callback from log.concept2.com
app.get('/api/concept2/callback', async (c) => {
  const code = c.req.query('code');
  const error = c.req.query('error');
  const rawState = c.req.query('state');

  if (!rawState) {
    return c.redirect(`/?concept2_error=${encodeURIComponent(error || 'missing_state')}`);
  }

  let verified: SignedOAuthStatePayload;
  try {
    verified = verifyState(rawState);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'invalid_state';
    return c.redirect(`/?concept2_error=${encodeURIComponent(msg)}`);
  }

  if (error || !code) {
    return c.redirect(
      appendQueryParam(verified.returnUrl, 'concept2_error', error || 'missing_code'),
    );
  }

  try {
    const clientId = getSecretTrimmed(CONCEPT2_CLIENT_ID, 'CONCEPT2_CLIENT_ID');
    const clientSecret = getSecretTrimmed(CONCEPT2_CLIENT_SECRET, 'CONCEPT2_CLIENT_SECRET');
    const baseUrl = getConcept2BaseUrl(verified.environment);

    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: verified.redirectUri,
      scope: 'results:read',
    });

    const resp = await fetch(`${baseUrl}/oauth/access_token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Concept2 token exchange failed (${resp.status}): ${text}`);
    }

    const tokenData = (await resp.json()) as Concept2TokenResponse;
    const nowIso = new Date().toISOString();
    const expiresAtIso = new Date(
      Date.now() + Math.max(60, (tokenData.expires_in ?? 604800) - 60) * 1000,
    ).toISOString();

    await db.doc(`users/${verified.uid}/private/concept2`).set({
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAtIso,
      environment: verified.environment,
      updatedAt: nowIso,
    } satisfies Concept2PrivateTokensDoc);

    await db.doc(`users/${verified.uid}`).set(
      {
        concept2Connected: true,
        concept2Environment: verified.environment,
        updatedAt: nowIso,
      },
      { merge: true },
    );

    return c.redirect(appendQueryParam(verified.returnUrl, 'concept2', 'connected'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'OAuth callback failed';
    console.error(
      JSON.stringify({
        event: 'concept2_callback_error',
        uid: verified.uid,
        redirectUri: verified.redirectUri,
        error: msg,
      }),
    );
    return c.redirect(appendQueryParam(verified.returnUrl, 'concept2_error', msg));
  }
});

// Concept2 Disconnect
app.post('/api/concept2/disconnect', async (c) => {
  const uid = await verifyBearerUid(c.req.header('authorization'));
  if (!uid) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const nowIso = new Date().toISOString();
  await db.doc(`users/${uid}/private/concept2`).delete();
  await db.doc(`users/${uid}`).set(
    {
      concept2Connected: false,
      updatedAt: nowIso,
    },
    { merge: true },
  );

  return c.json({ disconnected: true });
});

// Concept2 Incremental or Full Backfill Sync
app.post('/api/concept2/sync', async (c) => {
  const uid = await verifyBearerUid(c.req.header('authorization'));
  if (!uid) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  try {
    const fullBackfill = c.req.query('full') === '1';
    const userRef = db.doc(`users/${uid}`);
    const userSnap = await userRef.get();
    const lastSyncedAt = (userSnap.data()?.concept2LastSyncedAt as string | null) ?? null;

    const { accessToken, baseUrl } = await getValidConcept2AccessToken(uid);
    const updatedAfter =
      !fullBackfill && lastSyncedAt ? formatConcept2UpdatedAfter(lastSyncedAt) : null;

    const allMapped: UpsertCardioSessionInput[] = [];
    let page = 1;
    let totalPages = 1;

    while (page <= totalPages) {
      const url = new URL('/api/users/me/results', baseUrl);
      url.searchParams.set('type', 'rower');
      url.searchParams.set('number', '250');
      url.searchParams.set('page', String(page));
      if (updatedAfter) {
        url.searchParams.set('updated_after', updatedAfter);
      }

      const resp = await fetch(url.toString(), {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.c2logbook.v1+json, application/json',
        },
      });

      if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Concept2 API results fetch failed (${resp.status}): ${text}`);
      }

      const payload = (await resp.json()) as {
        data?: Concept2ApiResult[];
        meta?: { pagination?: { total_pages?: number } };
      };

      const items = payload.data ?? [];
      for (const item of items) {
        if (!item.type || item.type === 'rower') {
          allMapped.push(mapConcept2ApiResult(item));
        }
      }

      totalPages = payload.meta?.pagination?.total_pages ?? 1;
      page++;
    }

    const counts = await upsertCardioSessionsBatch(uid, allMapped);
    const syncedAt = new Date().toISOString();
    await userRef.set(
      {
        concept2LastSyncedAt: syncedAt,
        updatedAt: syncedAt,
      },
      { merge: true },
    );

    return c.json({
      fetchedTotal: allMapped.length,
      importedOrUpdated: counts.importedOrUpdated,
      skippedMissingHr: counts.skippedMissingHr,
      syncedAt,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Concept2 sync failed';
    console.error(JSON.stringify({ event: 'concept2_sync_error', uid, error: msg }));
    return c.json({ error: msg }, 400);
  }
});

// Account Deletion (App Store Guideline 5.1.1(v) compliant)
app.post('/api/account/delete', async (c) => {
  const uid = await verifyBearerUid(c.req.header('authorization'));
  if (!uid) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  try {
    await db.recursiveDelete(db.doc(`users/${uid}`));
    await adminAuth.deleteUser(uid);
    return c.json({ deleted: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Account deletion failed';
    return c.json({ error: msg }, 500);
  }
});

export const api = onRequest(
  {
    region: 'us-west1',
    cors: true,
    secrets: [CONCEPT2_CLIENT_ID, CONCEPT2_CLIENT_SECRET, OAUTH_STATE_SECRET],
    maxInstances: 10,
  },
  async (req, res) => {
    const protocol = (req.headers['x-forwarded-proto'] as string) || 'https';
    const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || 'localhost';
    const url = `${protocol}://${host}${req.originalUrl || req.url}`;

    const headers = new Headers();
    for (const [key, val] of Object.entries(req.headers)) {
      if (Array.isArray(val)) {
        val.forEach((v) => headers.append(key, v));
      } else if (val !== undefined) {
        headers.set(key, val);
      }
    }

    const method = req.method || 'GET';
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const body = hasBody && req.rawBody ? new Uint8Array(req.rawBody) : undefined;

    const webReq = new Request(url, { method, headers, body });
    const webRes = await app.fetch(webReq);

    res.status(webRes.status);
    webRes.headers.forEach((val, key) => {
      res.setHeader(key, val);
    });

    const buf = Buffer.from(await webRes.arrayBuffer());
    res.send(buf);
  },
);
