import { D1Driver } from '../src/index/drivers/d1.js';
import { runMigrations } from '../src/index/migrations.js';
import { CrmChangeFeed, crmAccountAllowed } from './crm-feed.js';
import { enqueueCrmBackfillJob, enqueueSyncJob, jobStatus } from './jobs.js';
import type { Env } from './index.js';

function jsonError(error: string, status: number): Response {
  return Response.json({ error }, { status });
}

/**
 * Every source the CRM may select: Google grants, JMAP mailboxes (Stalwart)
 * and pushed WhatsApp sessions. `channel` tells the CRM which matching rules
 * apply; `scopes` stays Google-only because only a grant has them.
 */
export async function crmSources(driver: D1Driver): Promise<Array<{ key: string; address: string; scopes: string[]; channel: 'email' | 'whatsapp' }>> {
  const google = await driver.prepare('SELECT account,address,scopes FROM google_tokens').all() as Array<{ account: string; address: string; scopes: string }>;
  const jmap = await driver.prepare('SELECT account,address FROM jmap_accounts').all() as Array<{ account: string; address: string }>;
  const whatsapp = await driver.prepare('SELECT account,address FROM whatsapp_sources').all() as Array<{ account: string; address: string | null }>;
  return [
    ...google.map((row) => ({ key: row.account, address: row.address, scopes: row.scopes.split(/\s+/).filter(Boolean), channel: 'email' as const })),
    ...jmap.map((row) => ({ key: row.account, address: row.address, scopes: [], channel: 'email' as const })),
    ...whatsapp.map((row) => ({ key: row.account, address: row.address ?? '', scopes: [], channel: 'whatsapp' as const })),
  ].sort((a, b) => a.key.localeCompare(b.key));
}

async function sourceExists(driver: D1Driver, account: string): Promise<boolean> {
  return (await crmSources(driver)).some((source) => source.key === account);
}

export async function handleCrmRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const driver = new D1Driver(env.DB);
  await runMigrations(driver);

  const attachmentPath = /^\/crm\/v1\/attachments\/(.+)$/.exec(url.pathname);
  if (request.method === 'GET' && attachmentPath) {
    if (!env.ATTACHMENTS?.get) return jsonError('attachments_not_configured', 503);
    const storageKey = decodeURIComponent(attachmentPath[1]!);
    const object = await env.ATTACHMENTS.get(storageKey);
    if (!object) return jsonError('attachment_not_found', 404);
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('etag', object.httpEtag);
    headers.set('cache-control', 'private, max-age=300');
    return new Response(object.body, { headers });
  }

  if (request.method === 'GET' && url.pathname === '/crm/v1/sources') {
    return Response.json({ sources: (await crmSources(driver)).filter((source) => crmAccountAllowed(env, source.key)) });
  }

  if (request.method === 'GET' && url.pathname === '/crm/v1/changes') {
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit == null ? undefined : Number(rawLimit);
    if (limit != null && (!Number.isInteger(limit) || limit < 1)) return jsonError('invalid_limit', 400);
    try {
      return Response.json(await new CrmChangeFeed(driver).read({
        ...(url.searchParams.get('after') ? { after: url.searchParams.get('after')! } : {}),
        ...(limit == null ? {} : { limit }),
        accounts: (env.CRM_ACCOUNTS ?? '').split(',').map((entry) => entry.trim()).filter(Boolean),
      }));
    } catch (error) {
      if (error instanceof Error && error.message === 'invalid CRM cursor') {
        return jsonError('invalid_cursor', 400);
      }
      throw error;
    }
  }

  const refresh = /^\/crm\/v1\/sources\/([^/]+)\/refresh$/.exec(url.pathname);
  if (request.method === 'POST' && refresh) {
    const account = decodeURIComponent(refresh[1]!);
    if (!await sourceExists(driver, account) || !crmAccountAllowed(env, account)) return jsonError('source_not_found', 404);
    const jobId = await enqueueSyncJob(env, account);
    return Response.json({ jobId, account, status: 'queued' }, { status: 202 });
  }

  const backfill = /^\/crm\/v1\/sources\/([^/]+)\/backfill$/.exec(url.pathname);
  if (request.method === 'POST' && backfill) {
    const account = decodeURIComponent(backfill[1]!);
    if (!await sourceExists(driver, account) || !crmAccountAllowed(env, account)) return jsonError('source_not_found', 404);
    const jobId = await enqueueCrmBackfillJob(env, account);
    return Response.json({ jobId, account, status: 'queued' }, { status: 202 });
  }

  const status = /^\/crm\/v1\/sources\/([^/]+)\/status$/.exec(url.pathname);
  if (request.method === 'GET' && status) {
    return Response.json(await jobStatus(env, decodeURIComponent(status[1]!)));
  }

  return jsonError('not_found', 404);
}
