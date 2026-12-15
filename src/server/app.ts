import { Hono } from 'hono';
import type { WorkoutJournalEvent } from '../shared/journal.ts';
import {
  CreateMindSessionSchema,
  CreateStrengthSessionSchema,
  UpdateSessionNotesSchema,
  UpdateSettingsSchema,
  UpdateWorkoutTemplateSchema,
} from '../shared/types.ts';
import type { TemplateId } from '../shared/types.ts';
import {
  buildConcept2AuthorizeUrl,
  exchangeConcept2Code,
  parseConcept2Csv,
  syncConcept2Workouts,
} from './concept2.ts';
import type { ErgonRepository } from './db.ts';
import { WorkoutJournalStore } from './journal.ts';

export function createApiApp(
  repo: ErgonRepository,
  opts?: { fetchImpl?: typeof fetch; journalStore?: WorkoutJournalStore },
): Hono {
  const app = new Hono();
  const journalStore = opts?.journalStore ?? WorkoutJournalStore.forDatabasePath(repo.dbPath);
  let lastOAuthRedirectUri: string | null = null;

  const resolveRedirectUri = (reqUrl: string, explicitOrigin?: string | null): string => {
    if (explicitOrigin) {
      return `${explicitOrigin.replace(/\/$/, '')}/api/concept2/callback`;
    }
    const u = new URL(reqUrl);
    return `${u.origin}/api/concept2/callback`;
  };

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.get('/api/bootstrap', (c) => {
    return c.json({
      settings: repo.getPublicSettings(),
      templates: repo.getTemplates(),
      strengthSessions: repo.listStrengthSessions(),
      cardioSessions: repo.listCardioSessions(),
      mindSessions: repo.listMindSessions(),
      pendingJournals: journalStore.listRecoveredSessions(),
    });
  });

  // Raw Workout Event Journals (append-only NDJSON WAL for zero data loss)
  app.get('/api/journals', (c) => {
    return c.json(journalStore.listRecoveredSessions());
  });

  app.post('/api/journals/:journalId/events', async (c) => {
    const journalId = c.req.param('journalId');
    if (!journalStore.isValidJournalId(journalId)) {
      return c.json({ error: 'Invalid journalId' }, 400);
    }
    let body: unknown;
    try {
      const rawText = await c.req.text();
      body = JSON.parse(rawText);
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }
    const events = (body as { events?: unknown })?.events;
    if (!Array.isArray(events)) {
      return c.json({ error: 'events array is required' }, 400);
    }
    const validEvents = events.filter(
      (e): e is WorkoutJournalEvent =>
        Boolean(e) && typeof e === 'object' && typeof (e as { type?: unknown }).type === 'string',
    );
    const appended = journalStore.appendEvents(journalId, validEvents);
    return c.json({ ok: true, appended });
  });

  app.get('/api/journals/:journalId/raw', (c) => {
    const journalId = c.req.param('journalId');
    if (!journalStore.isValidJournalId(journalId)) {
      return c.json({ error: 'Invalid journalId' }, 400);
    }
    const raw = journalStore.readRawNdjson(journalId);
    if (raw === null) {
      return c.json({ error: 'Journal not found' }, 404);
    }
    return new Response(raw, {
      status: 200,
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="${journalId}.ndjson"`,
      },
    });
  });

  app.delete('/api/journals/:journalId', (c) => {
    const journalId = c.req.param('journalId');
    if (!journalStore.isValidJournalId(journalId)) {
      return c.json({ error: 'Invalid journalId' }, 400);
    }
    const deleted = journalStore.deleteJournal(journalId);
    return c.json({ deleted });
  });

  app.get('/api/settings', (c) => c.json(repo.getPublicSettings()));

  app.patch('/api/settings', async (c) => {
    const body = await c.req.json();
    const parsed = UpdateSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid settings payload' }, 400);
    }
    return c.json(repo.updateSettings(parsed.data));
  });

  app.get('/api/templates', (c) => c.json(repo.getTemplates()));

  app.put('/api/templates/:id', async (c) => {
    const id = c.req.param('id');
    if (id !== 'A' && id !== 'B') {
      return c.json({ error: 'Ergon strictly supports only templates A and B.' }, 400);
    }
    const body = await c.req.json();
    const parsed = UpdateWorkoutTemplateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? 'Invalid template payload' }, 400);
    }
    const updated = repo.updateTemplate(id as TemplateId, parsed.data);
    return c.json(updated);
  });

  app.get('/api/strength/sessions', (c) => c.json(repo.listStrengthSessions()));

  app.get('/api/strength/sessions/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'Invalid session ID' }, 400);
    const session = repo.getStrengthSessionDetail(id);
    if (!session) return c.json({ error: 'Strength session not found' }, 404);
    return c.json(session);
  });

  app.post('/api/strength/sessions', async (c) => {
    const body = await c.req.json();
    const parsed = CreateStrengthSessionSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const msg = issue
        ? issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message
        : 'Invalid strength session payload';
      return c.json({ error: msg }, 400);
    }
    const created = repo.createStrengthSession(parsed.data);
    // Only clean up the raw event journal AFTER verifying the session exists in SQLite
    if (parsed.data.journalId) {
      const verified = repo.getStrengthSessionDetail(created.id);
      if (verified && verified.id === created.id) {
        journalStore.deleteJournal(parsed.data.journalId);
      }
    }
    return c.json(created, 201);
  });

  app.patch('/api/strength/sessions/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'Invalid session ID' }, 400);
    const body = await c.req.json();
    const parsed = UpdateSessionNotesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid notes payload' }, 400);
    }
    const updated = repo.updateStrengthSessionNotes(id, parsed.data.notes);
    if (!updated) return c.json({ error: 'Strength session not found' }, 404);
    return c.json(updated);
  });

  app.delete('/api/strength/sessions/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'Invalid session ID' }, 400);
    const deleted = repo.deleteStrengthSession(id);
    if (!deleted) return c.json({ error: 'Strength session not found' }, 404);
    return c.json({ deleted: true });
  });

  app.get('/api/cardio/sessions', (c) => c.json(repo.listCardioSessions()));

  app.patch('/api/cardio/sessions/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'Invalid session ID' }, 400);
    const body = await c.req.json();
    const parsed = UpdateSessionNotesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid notes payload' }, 400);
    }
    const updated = repo.updateCardioSessionNotes(id, parsed.data.notes);
    if (!updated) return c.json({ error: 'Cardio session not found' }, 404);
    return c.json(updated);
  });

  app.delete('/api/cardio/sessions/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'Invalid session ID' }, 400);
    const deleted = repo.deleteCardioSession(id);
    if (!deleted) return c.json({ error: 'Cardio session not found' }, 404);
    return c.json({ deleted: true });
  });

  // Mind & Breath (Meditation & HRV Coherence)
  app.get('/api/mind/sessions', (c) => c.json(repo.listMindSessions()));

  app.get('/api/mind/sessions/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'Invalid session ID' }, 400);
    const detail = repo.getMindSessionDetail(id);
    if (!detail) return c.json({ error: 'Mind session not found' }, 404);
    return c.json(detail);
  });

  app.post('/api/mind/sessions', async (c) => {
    const body = await c.req.json();
    const parsed = CreateMindSessionSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const msg = issue
        ? issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message
        : 'Invalid mind session payload';
      return c.json({ error: msg }, 400);
    }
    const created = repo.createMindSession(parsed.data);
    // Only clean up the raw event journal AFTER verifying the session exists in SQLite
    if (parsed.data.journalId) {
      const verified = repo.getMindSessionDetail(created.id);
      if (verified && verified.id === created.id) {
        journalStore.deleteJournal(parsed.data.journalId);
      }
    }
    return c.json(created, 201);
  });

  app.patch('/api/mind/sessions/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'Invalid session ID' }, 400);
    const body = await c.req.json();
    const parsed = UpdateSessionNotesSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid notes payload' }, 400);
    }
    const updated = repo.updateMindSessionNotes(id, parsed.data.notes);
    if (!updated) return c.json({ error: 'Mind session not found' }, 404);
    return c.json(updated);
  });

  app.delete('/api/mind/sessions/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) return c.json({ error: 'Invalid session ID' }, 400);
    const deleted = repo.deleteMindSession(id);
    if (!deleted) return c.json({ error: 'Mind session not found' }, 404);
    return c.json({ deleted: true });
  });

  // Concept2 OAuth & Sync
  app.get('/api/concept2/auth-url', (c) => {
    const settings = repo.getInternalSettings();
    if (!settings.concept2_client_id || !settings.concept2_client_secret) {
      return c.json(
        {
          error:
            'Save your Concept2 Client ID and Client Secret in Concept2 Settings before connecting.',
        },
        400,
      );
    }
    const originHeader = c.req.query('origin') || c.req.header('origin') || null;
    const redirectUri = resolveRedirectUri(c.req.url, originHeader);
    lastOAuthRedirectUri = redirectUri;

    const authorizeUrl = buildConcept2AuthorizeUrl({
      clientId: settings.concept2_client_id,
      redirectUri,
      environment: settings.concept2_environment,
    });

    return c.json({ authorizeUrl, redirectUri });
  });

  app.get('/api/concept2/callback', async (c) => {
    const code = c.req.query('code');
    const error = c.req.query('error');
    if (error || !code) {
      return c.redirect(`/?concept2_error=${encodeURIComponent(error || 'missing_code')}`);
    }

    try {
      const redirectUri = lastOAuthRedirectUri ?? resolveRedirectUri(c.req.url);
      await exchangeConcept2Code({
        code,
        redirectUri,
        repo,
        fetchImpl: opts?.fetchImpl,
      });
      return c.redirect('/?concept2=connected');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OAuth callback failed';
      return c.redirect(`/?concept2_error=${encodeURIComponent(msg)}`);
    }
  });

  app.post('/api/concept2/disconnect', (c) => {
    return c.json(repo.disconnectConcept2());
  });

  app.post('/api/concept2/sync', async (c) => {
    try {
      const fullBackfill = c.req.query('full') === '1';
      const syncResult = await syncConcept2Workouts({
        repo,
        fullBackfill,
        fetchImpl: opts?.fetchImpl,
      });
      return c.json({
        ...syncResult,
        settings: repo.getPublicSettings(),
        cardioSessions: repo.listCardioSessions(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Concept2 sync failed';
      return c.json({ error: msg }, 400);
    }
  });

  app.post('/api/concept2/import-csv', async (c) => {
    try {
      const body = (await c.req.json()) as { csvText?: string };
      if (!body.csvText || typeof body.csvText !== 'string') {
        return c.json({ error: 'csvText is required' }, 400);
      }
      const parsedRows = parseConcept2Csv(body.csvText);
      const counts = repo.upsertCardioSessions(parsedRows);
      return c.json({
        parsedTotal: parsedRows.length,
        ...counts,
        settings: repo.getPublicSettings(),
        cardioSessions: repo.listCardioSessions(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to parse Concept2 CSV';
      return c.json({ error: msg }, 400);
    }
  });

  return app;
}
