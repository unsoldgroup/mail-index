import type { D1Driver } from '../src/index/drivers/d1.js';
import { parseWhatsappMessage, toWhatsappRow, WhatsappAdapter, type WhatsappRow, type WhatsappStore } from '../src/source/adapters/whatsapp/index.js';
import { signCrmWebhook } from './crm-webhook.js';

/** wa-mcp's `ca-ua` session lands under the Account label `whatsapp-ca-ua`. */
export function whatsappAccountLabel(waAccount: string): string {
  return `whatsapp-${waAccount}`;
}

/** Signed requests older or newer than this are refused, so a captured body cannot be replayed later. */
export const WHATSAPP_INGEST_SKEW_SECONDS = 300;
export const WHATSAPP_INGEST_MAX_BYTES = 1024 * 1024;
export const WHATSAPP_INGEST_MAX_MESSAGES = 500;

export interface WhatsappSourceRow { account: string; wa_account: string; address: string | null }

export async function readWhatsappSource(driver: D1Driver, account: string): Promise<WhatsappSourceRow | undefined> {
  return await driver.prepare('SELECT account,wa_account,address FROM whatsapp_sources WHERE account=?').get(account) as WhatsappSourceRow | undefined;
}

export async function listWhatsappSources(driver: D1Driver): Promise<WhatsappSourceRow[]> {
  return await driver.prepare('SELECT account,wa_account,address FROM whatsapp_sources ORDER BY account').all() as unknown as WhatsappSourceRow[];
}

interface StoredRow {
  message_key: string; chat_jid: string; msg_id: string; chat_name: string | null; is_group: number; from_me: number;
  sender_jid: string | null; sender_name: string | null; chat_phone_e164: string | null; sender_phone_e164: string | null;
  ts: number; type: string | null; text: string | null;
}

function fromStored(row: StoredRow): WhatsappRow {
  return {
    key: row.message_key, chatJid: row.chat_jid, msgId: row.msg_id, chatName: row.chat_name, isGroup: row.is_group === 1,
    fromMe: row.from_me === 1, senderJid: row.sender_jid, senderName: row.sender_name, chatPhoneE164: row.chat_phone_e164,
    senderPhoneE164: row.sender_phone_e164, ts: Number(row.ts), type: row.type, text: row.text,
  };
}

export class D1WhatsappStore implements WhatsappStore {
  constructor(private readonly driver: D1Driver, private readonly account: string) {}

  async listKeys(scope: { sinceTs?: number; untilTs?: number; limit?: number; includeSent?: boolean }): Promise<string[]> {
    const rows = await this.driver.prepare(
      `SELECT message_key FROM whatsapp_messages WHERE account=? AND ts>=? AND ts<?${scope.includeSent === false ? ' AND from_me=0' : ''}
        ORDER BY ts DESC, message_key LIMIT ?`,
    ).all(this.account, scope.sinceTs ?? 0, scope.untilTs ?? Number.MAX_SAFE_INTEGER, scope.limit ?? -1) as { message_key: string }[];
    return rows.map((row) => row.message_key);
  }

  async getRows(keys: readonly string[]): Promise<WhatsappRow[]> {
    const out: WhatsappRow[] = [];
    for (let i = 0; i < keys.length; i += 50) {
      const batch = keys.slice(i, i + 50);
      const rows = await this.driver.prepare(
        `SELECT * FROM whatsapp_messages WHERE account=? AND message_key IN (${batch.map(() => '?').join(',')})`,
      ).all(this.account, ...batch) as unknown as StoredRow[];
      out.push(...rows.map(fromStored));
    }
    return out;
  }

  async getRow(key: string): Promise<WhatsappRow | undefined> {
    return (await this.getRows([key]))[0];
  }
}

export function whatsappSource(driver: D1Driver, row: WhatsappSourceRow): WhatsappAdapter {
  return new WhatsappAdapter({ store: new D1WhatsappStore(driver, row.account), address: row.address });
}

/** Constant-time compare of two hex signatures. */
function sameSignature(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyWhatsappSignature(input: { secret: string; timestamp: string; signature: string; body: string; now?: number }): Promise<boolean> {
  const seconds = Number(input.timestamp);
  if (!/^\d+$/.test(input.timestamp) || !Number.isSafeInteger(seconds)) return false;
  if (Math.abs(Math.floor((input.now ?? Date.now()) / 1000) - seconds) > WHATSAPP_INGEST_SKEW_SECONDS) return false;
  return sameSignature(await signCrmWebhook(input.secret, input.timestamp, input.body), input.signature);
}

export interface WhatsappIngestEnv { WHATSAPP_INGEST_SECRET?: string; WHATSAPP_INGEST_ACCOUNTS?: string }

/**
 * Store one signed batch from wa-mcp. Re-deliveries are idempotent: a message
 * is keyed by (chat, id), and a later copy only refreshes its text and names.
 * Returns the Account label so the caller can queue its sync.
 */
export async function ingestWhatsappBatch(
  driver: D1Driver,
  env: WhatsappIngestEnv,
  request: { body: string; timestamp: string; signature: string; now?: number },
): Promise<{ status: number; body: Record<string, unknown>; account?: string; stored?: number; oldestTs?: number }> {
  if (!env.WHATSAPP_INGEST_SECRET) return { status: 503, body: { error: 'whatsapp_ingest_not_configured' } };
  if (new TextEncoder().encode(request.body).byteLength > WHATSAPP_INGEST_MAX_BYTES) return { status: 413, body: { error: 'payload_too_large' } };
  if (!await verifyWhatsappSignature({ secret: env.WHATSAPP_INGEST_SECRET, ...request })) return { status: 401, body: { error: 'invalid_signature' } };
  let parsed: { account?: unknown; address?: unknown; messages?: unknown };
  try { parsed = JSON.parse(request.body) as typeof parsed; } catch { return { status: 400, body: { error: 'invalid_json' } }; }
  const waAccount = typeof parsed.account === 'string' ? parsed.account.trim() : '';
  const allowed = (env.WHATSAPP_INGEST_ACCOUNTS ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  if (!waAccount || !allowed.includes(waAccount)) return { status: 403, body: { error: 'account_not_allowed' } };
  if (!Array.isArray(parsed.messages)) return { status: 400, body: { error: 'messages_required' } };
  if (parsed.messages.length > WHATSAPP_INGEST_MAX_MESSAGES) return { status: 413, body: { error: 'too_many_messages' } };

  const account = whatsappAccountLabel(waAccount);
  const address = typeof parsed.address === 'string' && /^wa:\+\d{6,15}$/.test(parsed.address) ? parsed.address : null;
  const now = new Date().toISOString();
  await driver.prepare(
    `INSERT INTO whatsapp_sources(account,wa_account,address,created_at) VALUES(?,?,?,?)
     ON CONFLICT(account) DO UPDATE SET address=COALESCE(excluded.address,whatsapp_sources.address)`,
  ).run(account, waAccount, address, now);

  let stored = 0;
  let rejected = 0;
  let oldestTs = Number.POSITIVE_INFINITY;
  for (const raw of parsed.messages) {
    const message = parseWhatsappMessage(raw);
    if (!message) { rejected += 1; continue; }
    const row = toWhatsappRow(message);
    await driver.prepare(
      `INSERT INTO whatsapp_messages AS w(account,message_key,chat_jid,msg_id,chat_name,is_group,from_me,sender_jid,sender_name,
         chat_phone_e164,sender_phone_e164,ts,type,text,received_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(account,message_key) DO UPDATE SET text=COALESCE(excluded.text,w.text),
         chat_name=COALESCE(excluded.chat_name,w.chat_name),
         sender_name=COALESCE(excluded.sender_name,w.sender_name),
         chat_phone_e164=COALESCE(excluded.chat_phone_e164,w.chat_phone_e164),
         sender_phone_e164=COALESCE(excluded.sender_phone_e164,w.sender_phone_e164)`,
    ).run(account, row.key, row.chatJid, row.msgId, row.chatName, row.isGroup ? 1 : 0, row.fromMe ? 1 : 0, row.senderJid,
      row.senderName, row.chatPhoneE164, row.senderPhoneE164, row.ts, row.type, row.text, now);
    stored += 1;
    oldestTs = Math.min(oldestTs, row.ts);
  }
  return { status: 202, account, stored, ...(stored > 0 ? { oldestTs } : {}), body: { accepted: true, account, stored, rejected } };
}
