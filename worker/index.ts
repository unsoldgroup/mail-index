import type { AuthRequest, OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { WebStandardStreamableHTTPServerTransport, createMcpHandler, isJsonContentType, isLegacyRequest } from '@modelcontextprotocol/server';
import { D1Driver, type D1DatabaseBinding } from '../src/index/drivers/d1.js';
import { workerRepository } from './repository.js';
import { getUserVersion, runMigrations } from '../src/index/migrations.js';
import { SCHEMA_VERSION } from '../src/index/schema.js';
import { buildServer } from '../src/mcp/server.js';
import type { ToolContext } from '../src/mcp/tools.js';
import { GmailRestAdapter } from '../src/source/adapters/gmail-rest/index.js';
import { InsufficientScopeError } from '../src/source/index.js';
import { AccountMismatchError, accessTokenProvider, exchangeToken, GMAIL_COMPOSE, GMAIL_MODIFY, GMAIL_READONLY, saveGrant, signPayload, signState, verifyGoogleIdentity, verifyPayload, verifyState } from './google-oauth.js';
import { DEFAULT_JMAP_SESSION_URL, jmapSource, saveJmapAccount } from './jmap-accounts.js';
import { enqueueJob, enqueueScheduledSyncs, enqueueSyncJob, jobStatus, runJob, type JobMessage } from './jobs.js';
import { triggerAdmin } from './triggers.js';
import { agentCard, handleA2a } from './a2a.js';
import { handleCrmRequest } from './crm-api.js';
import { ingestWhatsappBatch, listWhatsappSources, whatsappSource } from './whatsapp.js';
import type { AttachmentBucket } from './attachments.js';
import { instrumentWorkerMcp, type TelemetryEnv } from './telemetry.js';

const VERSION = '1.6.0';
const SESSION_COOKIE = 'mail_index_operator';

interface QueueBinding { send(message: unknown): Promise<void> }
interface QueueMessage<T> { body: T; ack(): void; retry(): void }
interface QueueBatch<T> { messages: QueueMessage<T>[] }
interface WorkerContext { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void; props?: unknown }

export interface Env extends TelemetryEnv {
  DB: D1DatabaseBinding;
  SYNC_QUEUE: QueueBinding;
  // The sweeps ride their OWN Queue so a sync can never starve them. A sync Job
  // holds its consumer slot for 8-15 minutes (it is O(mailbox)), and with one
  // slot per connected mailbox that meant every slot was a sync for most of the
  // hour: the sweeps sat queued until their 50-minute lease expired and were
  // reaped as "queued Job was never delivered" (UNS-1335). Two Queues means two
  // concurrency budgets. Routing lives in `queueFor` (job-state.ts).
  SWEEP_QUEUE: QueueBinding;
  OAUTH_KV: unknown;
  OAUTH_PROVIDER?: OAuthHelpers;
  TOKEN_ENC_KEY: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  OPERATOR_EMAILS: string;
  SYNC_INTERVAL: string;
  SYNC_LOOKBACK_MONTHS?: string;
  CRM_WEBHOOK_URL?: string;
  CRM_WEBHOOK_SECRET?: string;
  /** Comma-separated mailboxes allowed to reach the CRM; unset means all. */
  CRM_ACCOUNTS?: string;
  /** Comma-separated Account labels/addresses the InboxArchive RPC may archive in; unset means disabled (EXP-5030). */
  INBOX_ARCHIVE_ACCOUNTS?: string;
  ATTACHMENTS?: AttachmentBucket;
  /**
   * Comma-separated Accounts that see copies of the same mail (a Stalwart
   * mailbox and the Gmail it forwards to). A message already published to the
   * CRM by one of them, by RFC Message-ID, is not published again by another.
   */
  CRM_DEDUPE_ACCOUNTS?: string;
  /** HMAC secret wa-mcp signs `/whatsapp/v1/ingest` batches with; unset refuses every batch. */
  WHATSAPP_INGEST_SECRET?: string;
  /** Comma-separated wa-mcp account ids (e.g. `ca-ua`) allowed to push; unset refuses every batch. */
  WHATSAPP_INGEST_ACCOUNTS?: string;
}

function assertBindings(env: Partial<Env>): asserts env is Env {
  for (const name of ['DB', 'SYNC_QUEUE', 'SWEEP_QUEUE', 'OAUTH_KV', 'TOKEN_ENC_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'OPERATOR_EMAILS', 'SYNC_INTERVAL'] as const) {
    if (!env[name]) throw new Error(`Missing required Worker binding: ${name}`);
  }
}

async function storage(env: Env) { const driver = new D1Driver(env.DB); await runMigrations(driver); return { driver, repo: workerRepository(driver) }; }

/** Serve both protocol versions per request because Workers have no isolate affinity. */
async function handleMcp(request: Request, env: Env, fetchImpl: typeof fetch = fetch, ctx?: WorkerContext): Promise<Response> {
  const telemetry = Boolean(env.POSTHOG_PROJECT_TOKEN && ctx);
  const build = async () => {
    const server = buildServer(await buildWorkerToolContext(env, fetchImpl, new URL(request.url).origin), { telemetry });
    if (telemetry) instrumentWorkerMcp(server, request, env, ctx);
    return server;
  };
  // Keep JSON responses for existing stateless clients. The SDK's built-in
  // legacy fallback can stream responses and does not expose this option.
  if (request.method !== 'POST' || !isJsonContentType(request.headers.get('content-type')) || !await isLegacyRequest(request)) {
    return createMcpHandler(build, { legacy: 'reject' }).fetch(request);
  }
  const server = await build();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

export async function buildWorkerToolContext(env: Env, fetchImpl: typeof fetch = fetch, origin?: string): Promise<ToolContext> {
  const { driver, repo } = await storage(env);
  const connected = await driver.prepare('SELECT account,scopes FROM google_tokens ORDER BY account').all() as { account: string; scopes: string }[];
  const jmap = new Map((await driver.prepare('SELECT account,session_url,username FROM jmap_accounts').all() as { account: string; session_url: string; username: string }[]).map((row) => [row.account, row]));
  const whatsapp = new Map((await listWhatsappSources(driver)).map((row) => [row.account, row]));
  const labels = connected.length || jmap.size || whatsapp.size ? [...connected.map((row) => row.account), ...jmap.keys(), ...whatsapp.keys()] : ['default'];
  const adapterFor = (account: string) => (jmap.has(account) ? 'jmap' as const : whatsapp.has(account) ? 'whatsapp' as const : 'gmail-rest' as const);
  const accounts = Object.fromEntries(labels.map((account) => [account, { adapter: adapterFor(account), account }]));
  const scopes = new Map(connected.map((row) => [row.account, row.scopes]));
  return { repo, config: { accounts }, buildSource: (account) => {
    const label = account.account ?? '';
    // JMAP Accounts are read-only: no modify/createDraft, so the write tools
    // answer "the jmap adapter is read-only" / "drafts are not supported".
    const stored = jmap.get(label);
    if (stored) return jmapSource(driver, stored, env.TOKEN_ENC_KEY, fetchImpl);
    const chat = whatsapp.get(label);
    if (chat) return whatsappSource(driver, chat);
    const source = new GmailRestAdapter({ fetchImpl, tokenProvider: accessTokenProvider(driver, label, env, fetchImpl) });
    if (!scopes.get(label)?.includes(GMAIL_MODIFY)) Object.defineProperty(source, 'modify', { value: async () => { throw new InsufficientScopeError('gmail-rest', `/setup?account=${encodeURIComponent(label)}&writes=1`, 'Reconnect this Account with mailbox writes enabled.'); } });
    if (!scopes.get(label)?.split(' ').includes(GMAIL_COMPOSE)) Object.defineProperty(source, 'createDraft', { value: async () => { throw new InsufficientScopeError('gmail-rest', `/setup/google/start?account=${encodeURIComponent(label)}&drafts=1`, 'Reconnect this Account with drafts enabled.'); } });
    return source;
  }, jobStatus: (account) => jobStatus(env, account), enqueueJob: (kind, account, params) => enqueueJob(env, kind, account, params),
    // The exact link a human must open to repair a rejected grant. Keeping the
    // `account=` label verbatim matters: consenting a different mailbox under an
    // existing label is refused (AccountMismatchError), by design.
    reauthUrl: origin ? (account: string) => `${origin}/setup/google/start?account=${encodeURIComponent(account)}` : undefined,
    triggerAdmin: triggerAdmin(driver) };
}

export interface WorkerDependencies { fetchImpl?: typeof fetch }

/** wa-mcp pushes archived chats here; each accepted batch queues that source's sync. */
async function handleWhatsappIngest(request: Request, env: Env): Promise<Response> {
  const { driver } = await storage(env);
  const result = await ingestWhatsappBatch(driver, env, {
    body: await request.text(),
    timestamp: request.headers.get('x-mail-index-timestamp') ?? '',
    signature: request.headers.get('x-mail-index-signature') ?? '',
  });
  // Reach back to the oldest message in the batch: a backfill pushes history
  // older than the lookback window, and the default sync would never see it.
  if (result.account && result.oldestTs !== undefined) {
    result.body['jobId'] = await enqueueSyncJob(env, result.account, new Date((result.oldestTs - 1) * 1000).toISOString());
  }
  return Response.json(result.body, { status: result.status });
}

export async function handleAuthorizedRequest(request: Request, env: Partial<Env>, dependencies: WorkerDependencies = {}, ctx?: WorkerContext): Promise<Response> {
  assertBindings(env);
  const url = new URL(request.url);
  if (url.pathname === '/mcp' && ['GET', 'POST', 'DELETE'].includes(request.method)) return handleMcp(request, env, dependencies.fetchImpl, ctx);
  if (url.pathname === '/a2a' && request.method === 'POST') return handleA2a(request, await buildWorkerToolContext(env));
  if (url.pathname.startsWith('/crm/v1/')) return handleCrmRequest(request, env);
  return Response.json({ error: 'not_found' }, { status: 404 });
}

function cookie(request: Request, name: string): string | undefined {
  return request.headers.get('cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

async function operatorEmail(request: Request, env: Env): Promise<string | undefined> {
  const value = cookie(request, SESSION_COOKIE); if (!value) return undefined;
  try { const session = await verifyPayload<{ email: string; expiresAt: number }>(value, env.TOKEN_ENC_KEY); return session.email; }
  catch { return undefined; }
}

function allowed(email: string, env: Env): boolean { return env.OPERATOR_EMAILS.split(',').map((v) => v.trim().toLowerCase()).includes(email.toLowerCase()); }

/** Resolve an OIDC access token to an ALLOWLISTED operator address, else undefined. */
async function operatorIdentity(fetchImpl: typeof fetch, accessToken: string, env: Env): Promise<string | undefined> {
  const user = await fetchImpl('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${accessToken}` } });
  const identity = await user.json() as { email?: string; email_verified?: boolean };
  if (!user.ok || !identity.email || identity.email_verified === false || !allowed(identity.email, env)) return undefined;
  return identity.email;
}

/** The 8-hour operator session cookie minted after a verified allowlisted sign-in. */
async function sessionCookie(email: string, env: Env): Promise<string> {
  const session = await signPayload({ email, expiresAt: Date.now() + 8 * 60 * 60_000 }, env.TOKEN_ENC_KEY);
  return `${SESSION_COOKIE}=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800`;
}

export async function handlePublicRequest(request: Request, env: Partial<Env>, ctx: WorkerContext, dependencies: WorkerDependencies = {}): Promise<Response> {
  assertBindings(env); const url = new URL(request.url); const fetchImpl = dependencies.fetchImpl ?? fetch;
  if (request.method === 'GET' && url.pathname === '/.well-known/agent-card.json') return Response.json(agentCard(url.origin));
  // Machine-to-machine, so outside OAuth: the HMAC over the exact body is the credential.
  if (request.method === 'POST' && url.pathname === '/whatsapp/v1/ingest') return handleWhatsappIngest(request, env);
  if (request.method === 'GET' && url.pathname === '/healthz') { const { driver } = await storage(env); const schemaVersion = await getUserVersion(driver); return Response.json({ ok: true, name: 'mail-index', version: VERSION, schema_version: schemaVersion, migration_state: schemaVersion === SCHEMA_VERSION ? 'current' : 'pending' }); }
  if (url.pathname === '/authorize') {
    if (!env.OAUTH_PROVIDER) throw new Error('Missing OAuth provider helpers');
    const auth = await env.OAUTH_PROVIDER.parseAuthRequest(request);
    const redirectUri = `${url.origin}/oauth/google/callback`;
    const state = await signPayload({ auth, redirectUri, expiresAt: Date.now() + 10 * 60_000 }, env.TOKEN_ENC_KEY);
    const google = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    google.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email', state, prompt: 'select_account' }).toString();
    return Response.redirect(google.toString(), 302);
  }
  if (url.pathname === '/oauth/google/callback') {
    if (!env.OAUTH_PROVIDER) throw new Error('Missing OAuth provider helpers');
    const stateValue = url.searchParams.get('state'); const code = url.searchParams.get('code');
    if (!stateValue || !code) return Response.json({ error: 'missing_identity_callback_parameters' }, { status: 400 });
    const state = await verifyPayload<{ auth: AuthRequest; redirectUri: string }>(stateValue, env.TOKEN_ENC_KEY);
    const token = await exchangeToken(fetchImpl, { code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: state.redirectUri, grant_type: 'authorization_code' });
    const email = await operatorIdentity(fetchImpl, String(token['access_token'] ?? ''), env);
    if (!email) return new Response('<h1>Access denied</h1>', { status: 403, headers: { 'content-type': 'text/html' } });
    // `revokeExistingGrants` defaults to TRUE, which assumes one grant per
    // operator per client. Several CRM workspaces share this client, so the
    // default made the newest connection silently kill every earlier one: the
    // workspace connected two minutes ago starts answering 401 invalid_token.
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({ request: state.auth, userId: email.toLowerCase(), metadata: { email }, scope: state.auth.scope, props: { email }, revokeExistingGrants: false });
    return new Response(null, { status: 302, headers: { location: redirectTo, 'set-cookie': await sessionCookie(email, env) } });
  }
  if (url.pathname === '/setup/google/callback') {
    const stateValue = url.searchParams.get('state'); const code = url.searchParams.get('code');
    if (!stateValue || !code) return Response.json({ error: 'missing_oauth_callback_parameters' }, { status: 400 });
    const state = await verifyState(stateValue, env.TOKEN_ENC_KEY);
    const token = await exchangeToken(fetchImpl, { code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: state.redirectUri, grant_type: 'authorization_code' });
    const accessToken = String(token['access_token'] ?? '');
    // Identity-only sign-in (/setup/login): mint the operator session and stop.
    // No mailbox scope was requested, so there is no grant to save here.
    if (state.login) {
      if (!accessToken) throw new Error('Google callback returned no access token');
      const email = await operatorIdentity(fetchImpl, accessToken, env);
      if (!email) return new Response('<h1>Access denied</h1>', { status: 403, headers: { 'content-type': 'text/html' } });
      return new Response(null, { status: 302, headers: { location: '/setup', 'set-cookie': await sessionCookie(email, env) } });
    }
    const refreshToken = String(token['refresh_token'] ?? '');
    if (!accessToken || !refreshToken) throw new Error('Google callback returned incomplete tokens');
    const address = await verifyGoogleIdentity(fetchImpl, accessToken); const { driver } = await storage(env);
    try {
      await saveGrant(driver, { account: state.account, address, scopes: mailboxScopes(state.writes, state.drafts), refreshToken, key: env.TOKEN_ENC_KEY });
    } catch (err) {
      if (!(err instanceof AccountMismatchError)) throw err;
      return new Response(`<h1>Wrong account label</h1><p>${escapeHtml(err.message)}</p><p><a href="/setup/google/start?account=${encodeURIComponent(address.split('@')[0] ?? 'account')}">Connect ${escapeHtml(address)} under its own label</a></p>`, { status: 409, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return new Response(`<h1>Connected ${escapeHtml(state.account)}</h1><p>${escapeHtml(address)}</p>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  }
  // Identity-only sign-in, reachable WITHOUT a session — this is how a browser
  // that never ran the MCP /authorize flow gets an operator cookie for /setup.
  if (url.pathname === '/setup/login') {
    const redirectUri = `${url.origin}/setup/google/callback`;
    const state = await signState({ account: '', writes: false, login: true, redirectUri, expiresAt: Date.now() + 10 * 60_000 }, env.TOKEN_ENC_KEY);
    const consent = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    consent.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email', state, prompt: 'select_account' }).toString();
    return Response.redirect(consent.toString(), 302);
  }
  if (url.pathname.startsWith('/setup')) {
    const email = await operatorEmail(request, env); if (!email || !allowed(email, env)) return new Response(`<h1>mail-index</h1><p><a href="/setup/login">Sign in as an operator</a> to continue.</p>`, { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } });
    if (url.pathname === '/setup/google/start') {
      const account = url.searchParams.get('account')?.trim(); if (!account) return Response.json({ error: 'account_required' }, { status: 400 });
      const writes = url.searchParams.get('writes') === '1'; const drafts = url.searchParams.get('drafts') === '1'; const redirectUri = `${url.origin}/setup/google/callback`;
      const state = await signState({ account, writes, drafts, redirectUri, expiresAt: Date.now() + 10 * 60_000 }, env.TOKEN_ENC_KEY);
      const consent = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      consent.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code', access_type: 'offline', prompt: 'consent', scope: mailboxScopes(writes, drafts).join(' '), state }).toString();
      return Response.redirect(consent.toString(), 302);
    }
    const { driver } = await storage(env);
    const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
    // Stalwart (JMAP) mailboxes: read-only, HTTP Basic with a per-mailbox app password.
    if (url.pathname === '/setup/jmap' && request.method === 'POST') {
      const form = await request.formData(); const field = (name: string) => String(form.get(name) ?? '').trim();
      const account = field('account'); const address = field('address'); const password = String(form.get('password') ?? '');
      if (!account || !address || !password) return html('<h1>Missing field</h1><p>Label, address and app password are required.</p><p><a href="/setup">Back</a></p>', 400);
      const saved = await saveJmapAccount(driver, { account, address, sessionUrl: field('session_url') || DEFAULT_JMAP_SESSION_URL, password, key: env.TOKEN_ENC_KEY }, fetchImpl);
      if (!saved.ok) return html(`<h1>Not saved</h1><p>${escapeHtml(saved.reason)}</p><p><a href="/setup">Back</a></p>`, 400);
      return new Response(null, { status: 303, headers: { location: '/setup' } });
    }
    if (url.pathname === '/setup/jmap/remove' && request.method === 'POST') {
      await driver.prepare('DELETE FROM jmap_accounts WHERE account=?').run(String((await request.formData()).get('account') ?? ''));
      return new Response(null, { status: 303, headers: { location: '/setup' } });
    }
    const accounts = await driver.prepare('SELECT account,address,scopes FROM google_tokens ORDER BY account').all() as { account: string; address: string; scopes: string }[];
    const jmapAccounts = await driver.prepare('SELECT account,address,session_url,auth_error FROM jmap_accounts ORDER BY account').all() as { account: string; address: string; session_url: string; auth_error: string | null }[];
    return html(`<h1>mail-index setup</h1><p>Operator: ${escapeHtml(email)}</p><p>Register callbacks: ${escapeHtml(`${url.origin}/oauth/google/callback`)} and ${escapeHtml(`${url.origin}/setup/google/callback`)}</p><ul>${accounts.map((a) => `<li>${escapeHtml(a.account)} — ${escapeHtml(a.address)} — ${escapeHtml(a.scopes)}</li>`).join('')}</ul>`
      + `<h2>Stalwart (JMAP) mailboxes</h2><ul>${jmapAccounts.map((a) => `<li>${escapeHtml(a.account)} — ${escapeHtml(a.address)} — ${escapeHtml(a.session_url)}${a.auth_error ? ` — <strong>auth error: ${escapeHtml(a.auth_error)}</strong>` : ''} <form method="post" action="/setup/jmap/remove" style="display:inline"><input type="hidden" name="account" value="${escapeHtml(a.account)}"><button>Remove</button></form></li>`).join('')}</ul>`
      + `<form method="post" action="/setup/jmap"><label>Label <input name="account" required></label> <label>Address <input name="address" type="email" required></label> <label>App password <input name="password" type="password" autocomplete="off" required></label> <label>Session URL <input name="session_url" type="url" value="${escapeHtml(DEFAULT_JMAP_SESSION_URL)}"></label> <button>Add mailbox</button></form>`);
  }
  return Response.json({ error: 'not_found' }, { status: 404 });
}

/** `openid email` lets staff identity checks read the immutable OIDC subject (EXP-4599). */
function mailboxScopes(writes: boolean, drafts = false): string[] { return ['openid', 'email', GMAIL_READONLY, ...(writes ? [GMAIL_MODIFY] : []), ...(drafts ? [GMAIL_COMPOSE] : [])]; }

function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!); }

export const apiHandler = { fetch: (request: Request, env: Env, ctx: WorkerContext) => handleAuthorizedRequest(request, env, {}, ctx) };
export const defaultHandler = { fetch: (request: Request, env: Env, ctx: WorkerContext) => handlePublicRequest(request, env, ctx) };

export default {
  fetch(request: Request, env: Env, ctx: WorkerContext) { return handlePublicRequest(request, env, ctx); },
  // An unobserved rejection here loses the whole hour's fan-out for EVERY
  // Account silently — a single D1 hiccup would look identical to a healthy
  // quiet tick. Log it so a missed cycle is visible in Workers logs.
  scheduled(_controller: unknown, env: Env, ctx: WorkerContext) {
    ctx.waitUntil(enqueueScheduledSyncs(env).then((ids) => {
      // The count is what distinguishes a fan-out that finished from one whose
      // isolate died partway. A tick with no cron_ok at all, or one whose count
      // is below the number of `jobs` rows that tick created, stranded the rest.
      console.log(JSON.stringify({ event: 'cron_ok', enqueued: ids.length }));
    }).catch((error: unknown) => {
      console.log(JSON.stringify({ event: 'cron_fail', error_name: error instanceof Error ? error.name : 'Error' }));
    }));
  },
  async queue(batch: QueueBatch<JobMessage>, env: Env) { for (const message of batch.messages) { try { await runJob(env, message.body); message.ack(); } catch { message.retry(); } } },
};
