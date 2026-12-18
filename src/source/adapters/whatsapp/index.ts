/**
 * WhatsApp MailSource adapter, read-only.
 *
 * WhatsApp has no pull API we own: wa-mcp archives a linked session's messages
 * and pushes them to the Deployment over an HMAC-signed webhook. The Worker
 * stages each pushed message in a store, and this adapter reads that store
 * through the same `MailSource` contract every mailbox uses, so sync, the
 * index and the CRM feed treat a chat like any other mailbox.
 *
 * One chat is one thread. Participants are written as `wa:+<E.164>` when the
 * phone is known, or `wa-lid:<id>` when WhatsApp only exposes a linked-device
 * id (LID): a LID is not a phone number and must never be matched as one.
 */
import type { MailScope, MailSource, MessageFull, MessageMetadata, SourceIdentity } from '../../index.js';

/** One archived WhatsApp message as wa-mcp sends it. */
export interface WhatsappMessage {
  chatJid: string;
  msgId: string;
  chatName: string | null;
  isGroup: boolean;
  fromMe: boolean;
  senderJid: string | null;
  senderName: string | null;
  /** Unix seconds. */
  ts: number;
  type: string | null;
  text: string | null;
}

/** A staged message plus the identity fields derived from its jids. */
export interface WhatsappRow extends WhatsappMessage {
  /** `<chatJid>/<msgId>`: the provider message id inside the source. */
  key: string;
  chatPhoneE164: string | null;
  senderPhoneE164: string | null;
}

export interface WhatsappStore {
  /** Keys newest-first, optionally bounded by unix-second timestamps. */
  listKeys(scope: { sinceTs?: number; untilTs?: number; limit?: number; includeSent?: boolean }): Promise<string[]>;
  getRows(keys: readonly string[]): Promise<WhatsappRow[]>;
}

const PN_JID = /^(\d{6,15})(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/;

/** `+15551234567` for a phone-number jid; null for LIDs, groups and anything else. */
export function e164FromJid(jid: string | null | undefined): string | null {
  const match = jid ? PN_JID.exec(jid.trim()) : null;
  return match ? `+${match[1]}` : null;
}

export function whatsappKey(chatJid: string, msgId: string): string {
  return `${chatJid}/${msgId}`;
}

export function toWhatsappRow(message: WhatsappMessage): WhatsappRow {
  return {
    ...message,
    key: whatsappKey(message.chatJid, message.msgId),
    // A group's jid is not a person; its participants are identified per message.
    chatPhoneE164: message.isGroup ? null : e164FromJid(message.chatJid),
    senderPhoneE164: e164FromJid(message.senderJid),
  };
}

const str = (value: unknown, max: number): string | null => (typeof value === 'string' && value.trim() !== '' ? value.slice(0, max) : null);

/**
 * Validate one pushed message. Returns null for anything that is not a usable
 * message so a single bad row never rejects the whole batch.
 */
export function parseWhatsappMessage(value: unknown): WhatsappMessage | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const chatJid = str(v['chatJid'], 128);
  const msgId = str(v['msgId'], 128);
  const ts = Number(v['ts']);
  if (!chatJid || !msgId || !Number.isFinite(ts) || ts <= 0) return null;
  if (/@(broadcast|newsletter)$/.test(chatJid)) return null;
  return {
    chatJid,
    msgId,
    chatName: str(v['chatName'], 256),
    isGroup: v['isGroup'] === true || chatJid.endsWith('@g.us'),
    fromMe: v['fromMe'] === true,
    senderJid: str(v['senderJid'], 128),
    senderName: str(v['senderName'], 256),
    ts: Math.floor(ts),
    type: str(v['type'], 64),
    text: typeof v['text'] === 'string' ? v['text'].slice(0, 64_000) : null,
  };
}

/** The participant address mail-index records for a jid. */
export function participantAddress(jid: string | null, name: string | null): string | null {
  if (!jid) return null;
  const phone = e164FromJid(jid);
  const address = phone ? `wa:${phone}` : `wa-lid:${jid.split('@')[0]}`;
  return name ? `${/[",;<>@]/.test(name) ? JSON.stringify(name) : name} <${address}>` : address;
}

export interface WhatsappAdapterOptions {
  store: WhatsappStore;
  /** The operator's own WhatsApp identity, e.g. `wa:+15550001111`, shown as the sender of outbound rows. */
  address: string | null;
}

export class WhatsappAdapter implements MailSource {
  readonly provider = 'whatsapp';
  readonly #store: WhatsappStore;
  readonly #address: string | null;

  constructor(options: WhatsappAdapterOptions) {
    this.#store = options.store;
    this.#address = options.address;
  }

  async check(): Promise<SourceIdentity> {
    return { ok: true, address: this.#address };
  }

  async *listIds(scope: MailScope = {}): AsyncIterable<string> {
    const bound = (token: string | undefined) => {
      if (!token) return undefined;
      const rel = /^(\d+)\s*(d|w|mo|m|y)$/i.exec(token.trim());
      const days = rel ? Number(rel[1]) * ({ d: 1, w: 7, m: 30, mo: 30, y: 365 } as Record<string, number>)[rel[2]!.toLowerCase()]! : null;
      const ms = days !== null ? Date.now() - days * 86_400_000 : Date.parse(token);
      return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
    };
    // Provider-native queries (`in:sent`, `from:{…}`) are Gmail syntax; a chat
    // archive has no equivalent, so a query scope matches nothing rather than
    // everything (the backfill slice passes these).
    if (scope.query) return;
    const keys = await this.#store.listKeys({
      ...(bound(scope.since) !== undefined ? { sinceTs: bound(scope.since)! } : {}),
      ...(bound(scope.until) !== undefined ? { untilTs: bound(scope.until)! } : {}),
      ...(scope.limit !== undefined ? { limit: scope.limit } : {}),
      ...(scope.includeSent === false ? { includeSent: false } : {}),
    });
    for (const key of keys) yield key;
  }

  #toMetadata(row: WhatsappRow): MessageMetadata {
    const chatLabel = row.chatName ?? row.chatPhoneE164 ?? row.chatJid.split('@')[0]!;
    const own = this.#address;
    const counterpart = participantAddress(row.chatJid, row.chatName);
    const sender = row.fromMe ? own : participantAddress(row.senderJid ?? row.chatJid, row.senderName ?? (row.isGroup ? null : row.chatName));
    const headers: Record<string, string> = { 'X-WhatsApp-Chat': row.chatJid };
    if (row.chatPhoneE164) headers['X-WhatsApp-Phone'] = row.chatPhoneE164;
    if (row.senderPhoneE164) headers['X-WhatsApp-Sender-Phone'] = row.senderPhoneE164;
    return {
      id: row.key,
      messageId: null,
      threadId: `wa:${row.chatJid}`,
      internalDate: row.ts * 1000,
      dateHeader: null,
      from: sender,
      to: row.fromMe ? counterpart : own,
      cc: null,
      subject: `WhatsApp: ${chatLabel}`,
      labels: row.fromMe ? ['SENT'] : ['INBOX'],
      snippet: row.text ? row.text.slice(0, 200) : row.type ? `[${row.type}]` : null,
      sizeEstimate: row.text?.length ?? 0,
      headers,
    };
  }

  async getMetadata(ids: readonly string[]): Promise<MessageMetadata[]> {
    if (ids.length === 0) return [];
    const byKey = new Map((await this.#store.getRows(ids)).map((row) => [row.key, row]));
    return ids.flatMap((id) => { const row = byKey.get(id); return row ? [this.#toMetadata(row)] : []; });
  }

  async getFull(id: string): Promise<MessageFull | null> {
    const [row] = await this.#store.getRows([id]);
    if (!row) return null;
    const bodyText = row.text ?? (row.type ? `[${row.type}]` : null);
    return { ...this.#toMetadata(row), bodyText, bodyHtml: null, mimeType: bodyText !== null ? 'text/plain' : null };
  }
}

/** In-memory store, for tests and the contract fixtures. */
export class MemoryWhatsappStore implements WhatsappStore {
  readonly rows = new Map<string, WhatsappRow>();

  constructor(messages: readonly WhatsappMessage[] = []) {
    for (const message of messages) this.put(message);
  }

  put(message: WhatsappMessage): WhatsappRow {
    const row = toWhatsappRow(message);
    this.rows.set(row.key, row);
    return row;
  }

  async listKeys(scope: { sinceTs?: number; untilTs?: number; limit?: number; includeSent?: boolean }): Promise<string[]> {
    return [...this.rows.values()]
      .filter((row) => (scope.sinceTs === undefined || row.ts >= scope.sinceTs) && (scope.untilTs === undefined || row.ts < scope.untilTs))
      .filter((row) => scope.includeSent !== false || !row.fromMe)
      .sort((a, b) => b.ts - a.ts || a.key.localeCompare(b.key))
      .slice(0, scope.limit ?? Number.POSITIVE_INFINITY)
      .map((row) => row.key);
  }

  async getRows(keys: readonly string[]): Promise<WhatsappRow[]> {
    return keys.flatMap((key) => this.rows.get(key) ?? []);
  }
}
