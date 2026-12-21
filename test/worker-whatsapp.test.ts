import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';

import { D1Driver } from '../dist/index/drivers/d1.js';
import { runMigrations } from '../dist/index/migrations.js';
import { WHATSAPP_FIXTURE_MESSAGES } from '../dist/source/adapters/whatsapp/fixtures.js';
import { signCrmWebhook } from '../dist-worker/worker/crm-webhook.js';
import { CrmChangeFeed, crmPublishOptions, publishMessageChanges } from '../dist-worker/worker/crm-feed.js';
import { crmSources } from '../dist-worker/worker/crm-api.js';
import { runJob } from '../dist-worker/worker/jobs.js';
import { handlePublicRequest } from '../dist-worker/worker/index.js';
import { workerRepository } from '../dist-worker/worker/repository.js';

const SECRET = 'whatsapp-test-secret';

async function fixture(extra: Record<string, string> = {}) {
  const mf = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok") } }', d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'] });
  const sent: unknown[] = [];
  const queue = { send: async (m: unknown) => { sent.push(m); } };
  const env = {
    DB: await mf.getD1Database('DB'), OAUTH_KV: await mf.getKVNamespace('OAUTH_KV'), SYNC_QUEUE: queue, SWEEP_QUEUE: queue,
    TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString('base64'), GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret',
    OPERATOR_EMAILS: 'operator@example.com', SYNC_INTERVAL: '15m', WHATSAPP_INGEST_SECRET: SECRET, WHATSAPP_INGEST_ACCOUNTS: 'ca-ua', ...extra,
  };
  const driver = new D1Driver(env.DB); await runMigrations(driver);
  return { mf, env, driver, sent };
}

async function signed(body: string, { secret = SECRET, at = Math.floor(Date.now() / 1000) } = {}) {
  const timestamp = String(at);
  return new Request('https://mail-index.example/whatsapp/v1/ingest', {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-mail-index-timestamp': timestamp, 'x-mail-index-signature': await signCrmWebhook(secret, timestamp, body) },
  });
}

// Fixture chats are a year old, older than the default lookback: the ingest must reach back for them.
const batch = (account = 'ca-ua') => JSON.stringify({ account, address: 'wa:+15550001111', messages: WHATSAPP_FIXTURE_MESSAGES });

test('WhatsApp ingest refuses unsigned, stale, wrongly signed and unlisted batches', async () => {
  const { mf, env, driver } = await fixture();
  try {
    const call = (request: Request, e: Record<string, unknown> = env) => handlePublicRequest(request, e as never, { waitUntil() {}, passThroughOnException() {} });
    assert.equal((await call(new Request('https://mail-index.example/whatsapp/v1/ingest', { method: 'POST', body: batch() }))).status, 401);
    assert.equal((await call(await signed(batch(), { secret: 'wrong' }))).status, 401);
    assert.equal((await call(await signed(batch(), { at: Math.floor(Date.now() / 1000) - 3600 }))).status, 401);
    assert.equal((await call(await signed(batch('ca-personal')))).status, 403);
    assert.equal((await call(await signed(batch()), { ...env, WHATSAPP_INGEST_SECRET: '' })).status, 503);
    assert.equal(await driver.prepare('SELECT 1 FROM whatsapp_messages').get() ?? null, null);
  } finally { await mf.dispose(); }
});

test('a signed batch is stored once, syncs through the adapter and reaches the CRM feed as whatsapp', async () => {
  const { mf, env, driver, sent } = await fixture();
  try {
    const call = async () => handlePublicRequest(await signed(batch()), env as never, { waitUntil() {}, passThroughOnException() {} });
    const first = await call();
    assert.equal(first.status, 202);
    const body = await first.json() as { account: string; stored: number; rejected: number; jobId: string };
    assert.equal(body.account, 'whatsapp-ca-ua');
    assert.equal(body.stored, 4);
    assert.ok(body.jobId);
    assert.equal((await call()).status, 202, 're-delivery is accepted');
    assert.equal((await driver.prepare('SELECT COUNT(*) AS n FROM whatsapp_messages').get() as { n: number }).n, 4, 're-delivery stores nothing twice');

    const sources = await crmSources(driver);
    assert.deepEqual(sources, [{ key: 'whatsapp-ca-ua', address: 'wa:+15550001111', scopes: [], channel: 'whatsapp' }]);

    const sync = sent.find((m) => (m as { kind: string }).kind === 'sync');
    await runJob(env as never, sync as never);
    const rows = await driver.prepare('SELECT gmail_message_id, direction FROM messages WHERE account=? ORDER BY gmail_message_id').all('whatsapp-ca-ua') as { gmail_message_id: string; direction: string }[];
    assert.equal(rows.length, 4);

    const backfill = sent.find((m) => (m as { kind: string }).kind === 'crm_backfill');
    assert.ok(backfill, 'the sync hands publication to a crm_backfill job');
    await runJob(env as never, backfill as never);
    const page = await new CrmChangeFeed(driver).read({ limit: 50 });
    type WaPayload = { channel?: string; direction?: string; whatsapp: { chatPhoneE164: string | null; lidOnly: boolean } };
    const byKey = new Map(page.events.map((e) => [e.entityKey, e.payload as WaPayload]));
    const phone = byKey.get('15551234567@s.whatsapp.net/MSG-PHONE-1');
    assert.equal(phone?.['channel'], 'whatsapp');
    assert.equal(phone?.['whatsapp']['chatPhoneE164'], '+15551234567');
    assert.equal(phone?.['whatsapp']['lidOnly'], false);
    assert.equal(byKey.get('201234567890123@lid/MSG-LID-1')?.['whatsapp']['lidOnly'], true);
    assert.equal(byKey.get('120363000000000000@g.us/MSG-GROUP-1')?.['whatsapp']['lidOnly'], false);
    assert.equal(byKey.get('15551234567@s.whatsapp.net/MSG-PHONE-2')?.['direction'], 'sent');
  } finally { await mf.dispose(); }
});

async function seed(driver: D1Driver, account: string, id: string, input: { rfc: string; from?: string; subject?: string; body?: string | null }) {
  await workerRepository(driver).upsertMessage({
    account, gmailMessageId: id, rfcMessageId: input.rfc, threadId: `t-${id}`, internalDate: 1_765_000_000_000,
    fromAddr: input.from ?? 'Guest <guest@example.org>', toAddr: 'al@example.com', ccAddr: null, subject: input.subject ?? 'Deposit',
    direction: 'received', isList: false, category: null, unread: false, starred: false, important: false, snippet: 'snippet',
    bodyState: input.body ? 'full' : 'meta', ...(input.body ? { bodyText: input.body } : {}),
  });
}

test('a Message-ID already published by a sibling mailbox is not published again, whichever syncs first', async () => {
  const { mf, driver } = await fixture();
  try {
    const repo = workerRepository(driver);
    const feed = new CrmChangeFeed(driver);
    const options = crmPublishOptions(driver, { CRM_DEDUPE_ACCOUNTS: 'unsold-group, stalwart-ua' });
    await seed(driver, 'stalwart-ua', 'jmap-1', { rfc: '<same@example.org>' });
    await seed(driver, 'unsold-group', 'gmail-1', { rfc: '<same@example.org>' });
    await seed(driver, 'unsold-group', 'gmail-2', { rfc: '<only-gmail@example.org>' });
    await seed(driver, 'personal', 'p-1', { rfc: '<same@example.org>' });

    await publishMessageChanges(feed, repo, 'stalwart-ua', ['jmap-1'], 'job', options);
    await publishMessageChanges(feed, repo, 'unsold-group', ['gmail-1', 'gmail-2'], 'job', options);
    await publishMessageChanges(feed, repo, 'stalwart-ua', ['jmap-1'], 'job', options);
    await publishMessageChanges(feed, repo, 'personal', ['p-1'], 'job', options);
    const events = (await feed.read({ limit: 50 })).events.map((e) => `${e.account}:${e.entityKey}`);
    assert.deepEqual(events, ['stalwart-ua:jmap-1', 'unsold-group:gmail-2', 'personal:p-1'], 'outside the group, nothing is deduped');
  } finally { await mf.dispose(); }
});

test('a Tern Trip Approval publishes one trip_approval event per Message-ID, only once its body is indexed', async () => {
  const { mf, driver } = await fixture();
  try {
    const repo = workerRepository(driver);
    const feed = new CrmChangeFeed(driver);
    const tern = { rfc: '<tern-1@tern.travel>', from: 'Tern <notifications@tern.travel>', subject: 'Trip Approval: Smith Family Antarctica' };
    await seed(driver, 'stalwart-ua', 'meta-only', { ...tern, body: null });
    await publishMessageChanges(feed, repo, 'stalwart-ua', ['meta-only'], 'job');
    assert.equal((await feed.read({ limit: 50 })).events.filter((e) => e.entityType === 'trip_approval').length, 0);

    await seed(driver, 'stalwart-ua', 'meta-only', { ...tern, body: 'Travelers: Pat Smith\nhttps://app.tern.travel/trips/trp_1/itineraries/itn_2' });
    await publishMessageChanges(feed, repo, 'stalwart-ua', ['meta-only'], 'job');
    await publishMessageChanges(feed, repo, 'stalwart-ua', ['meta-only'], 'job');
    const approvals = (await feed.read({ limit: 50 })).events.filter((e) => e.entityType === 'trip_approval');
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.entityKey, 'tern:<tern-1@tern.travel>');
    assert.deepEqual(
      { ...approvals[0]?.payload, occurredAt: undefined },
      { provider: 'tern', tripTitle: 'Smith Family Antarctica', guestNames: ['Pat Smith'], tripId: 'trp_1', tripUrl: 'https://app.tern.travel/trips/trp_1/itineraries', providerMessageKey: 'meta-only', rfcMessageId: '<tern-1@tern.travel>', subject: 'Trip Approval: Smith Family Antarctica', occurredAt: undefined },
    );
  } finally { await mf.dispose(); }
});

test('a Tern notice published before its body is indexed reads the body from the source', async () => {
  const { mf, driver } = await fixture();
  try {
    const repo = workerRepository(driver);
    const feed = new CrmChangeFeed(driver);
    const tern = { rfc: '<tern-2@tern.travel>', from: 'Tern <notifications@tern.travel>', subject: 'Trip Approval: Jones Falklands' };
    await seed(driver, 'stalwart-ua', 'meta-tern', { ...tern, body: null });
    await seed(driver, 'stalwart-ua', 'meta-other', { rfc: '<other@example.org>', body: null });
    const asked: string[] = [];
    const bodyFor = async (_account: string, id: string) => { asked.push(id); return '<a href="https://app.tern.travel/trips/trp_9/itineraries/itn_1">View</a>'; };
    await publishMessageChanges(feed, repo, 'stalwart-ua', ['meta-tern', 'meta-other'], 'job', { bodyFor });
    await publishMessageChanges(feed, repo, 'stalwart-ua', ['meta-tern'], 'job', { bodyFor });
    const approvals = (await feed.read({ limit: 50 })).events.filter((e) => e.entityType === 'trip_approval');
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.payload['tripId'], 'trp_9');
    assert.deepEqual([...new Set(asked)], ['meta-tern'], 'only a Tern notice costs a provider read');
  } finally { await mf.dispose(); }
});

