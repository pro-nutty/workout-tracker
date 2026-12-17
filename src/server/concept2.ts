import type { ErgonRepository } from './db.ts';
import {
  buildConcept2AuthorizeUrl,
  formatConcept2UpdatedAfter,
  getConcept2BaseUrl,
  mapConcept2ApiResult,
  normalizeConcept2Date,
  parseConcept2Csv,
  parseFormattedDurationTenths,
} from '../shared/concept2.ts';
import type { Concept2ApiResult, UpsertCardioSessionInput } from '../shared/concept2.ts';

export {
  buildConcept2AuthorizeUrl,
  getConcept2BaseUrl,
  mapConcept2ApiResult,
  normalizeConcept2Date,
  parseConcept2Csv,
  parseFormattedDurationTenths,
};
export type { Concept2ApiResult, UpsertCardioSessionInput };

interface Concept2TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

export async function exchangeConcept2Code(params: {
  code: string;
  redirectUri: string;
  repo: ErgonRepository;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const fetchFn = params.fetchImpl ?? fetch;
  const settings = params.repo.getInternalSettings();
  if (!settings.concept2_client_id || !settings.concept2_client_secret) {
    throw new Error('Concept2 Client ID and Client Secret must be configured first.');
  }

  const baseUrl = getConcept2BaseUrl(settings.concept2_environment);
  const body = new URLSearchParams({
    client_id: settings.concept2_client_id,
    client_secret: settings.concept2_client_secret,
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    scope: 'results:read',
  });

  const resp = await fetchFn(`${baseUrl}/oauth/access_token`, {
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
  const expiresAtIso = new Date(
    Date.now() + Math.max(60, (tokenData.expires_in ?? 604800) - 60) * 1000,
  ).toISOString();

  params.repo.saveConcept2Tokens({
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token,
    expiresAtIso,
  });
}

async function getValidConcept2AccessToken(
  repo: ErgonRepository,
  fetchFn: typeof fetch,
): Promise<{ accessToken: string; baseUrl: string }> {
  const settings = repo.getInternalSettings();
  const baseUrl = getConcept2BaseUrl(settings.concept2_environment);

  if (!settings.concept2_access_token && !settings.concept2_refresh_token) {
    throw new Error('Concept2 account is not connected. Open Sync Settings to connect OAuth or import a CSV.');
  }

  const expiresAtMs = settings.concept2_token_expires_at
    ? new Date(settings.concept2_token_expires_at).getTime()
    : 0;

  if (settings.concept2_access_token && expiresAtMs > Date.now() + 30_000) {
    return { accessToken: settings.concept2_access_token, baseUrl };
  }

  if (!settings.concept2_refresh_token) {
    throw new Error('Concept2 session expired. Please reconnect your Concept2 account.');
  }
  if (!settings.concept2_client_id || !settings.concept2_client_secret) {
    throw new Error('Concept2 Client ID and Client Secret are required to refresh OAuth token.');
  }

  const body = new URLSearchParams({
    client_id: settings.concept2_client_id,
    client_secret: settings.concept2_client_secret,
    grant_type: 'refresh_token',
    refresh_token: settings.concept2_refresh_token,
    scope: 'results:read',
  });

  const resp = await fetchFn(`${baseUrl}/oauth/access_token`, {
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
  const expiresAtIso = new Date(
    Date.now() + Math.max(60, (tokenData.expires_in ?? 604800) - 60) * 1000,
  ).toISOString();

  repo.saveConcept2Tokens({
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token,
    expiresAtIso,
  });

  return { accessToken: tokenData.access_token, baseUrl };
}

export async function syncConcept2Workouts(params: {
  repo: ErgonRepository;
  fullBackfill?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{
  fetchedTotal: number;
  importedOrUpdated: number;
  skippedMissingHr: number;
  syncedAt: string;
}> {
  const fetchFn = params.fetchImpl ?? fetch;
  const settings = params.repo.getInternalSettings();
  const { accessToken, baseUrl } = await getValidConcept2AccessToken(params.repo, fetchFn);

  const updatedAfter =
    !params.fullBackfill && settings.concept2_last_synced_at
      ? formatConcept2UpdatedAfter(settings.concept2_last_synced_at)
      : null;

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

    const resp = await fetchFn(url.toString(), {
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

  const counts = params.repo.upsertCardioSessions(allMapped);
  const syncedAt = new Date().toISOString();
  params.repo.markConcept2Synced(syncedAt);

  return {
    fetchedTotal: allMapped.length,
    importedOrUpdated: counts.importedOrUpdated,
    skippedMissingHr: counts.skippedMissingHr,
    syncedAt,
  };
}
