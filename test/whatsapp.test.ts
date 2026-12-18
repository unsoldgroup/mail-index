import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runMailSourceContract } from '../dist/source/contract.js';
import { MemoryWhatsappStore, WhatsappAdapter, e164FromJid, parseWhatsappMessage, participantAddress } from '../dist/source/adapters/whatsapp/index.js';
import { WHATSAPP_CONTRACT_FIXTURES, WHATSAPP_FIXTURE_MESSAGES, WHATSAPP_OWN_ADDRESS } from '../dist/source/adapters/whatsapp/fixtures.js';

const source = () => new WhatsappAdapter({ store: new MemoryWhatsappStore(WHATSAPP_FIXTURE_MESSAGES), address: WHATSAPP_OWN_ADDRESS });

runMailSourceContract(test, source, WHATSAPP_CONTRACT_FIXTURES);

test('E.164 comes only from phone-number jids, never from a LID or a group', () => {
  assert.equal(e164FromJid('15551234567@s.whatsapp.net'), '+15551234567');
  assert.equal(e164FromJid('15551234567:12@s.whatsapp.net'), '+15551234567');
  assert.equal(e164FromJid('15551234567@c.us'), '+15551234567');
  assert.equal(e164FromJid('201234567890123@lid'), null);
  assert.equal(e164FromJid('120363000000000000@g.us'), null);
  assert.equal(participantAddress('201234567890123@lid', null), 'wa-lid:201234567890123');
  assert.equal(participantAddress('15551234567@s.whatsapp.net', 'Jamie Guest'), 'Jamie Guest <wa:+15551234567>');
});

test('a chat is one thread; direction comes from fromMe; phones ride the headers', async () => {
  const [inbound, outbound, lid, group] = await source().getMetadata(WHATSAPP_FIXTURE_MESSAGES.map((m) => `${m.chatJid}/${m.msgId}`));
  assert.equal(inbound?.threadId, 'wa:15551234567@s.whatsapp.net');
  assert.equal(outbound?.threadId, inbound?.threadId);
  assert.deepEqual(inbound?.labels, ['INBOX']);
  assert.deepEqual(outbound?.labels, ['SENT']);
  assert.equal(inbound?.from, 'Jamie <wa:+15551234567>');
  assert.equal(outbound?.from, WHATSAPP_OWN_ADDRESS);
  assert.equal(outbound?.to, 'Jamie Guest <wa:+15551234567>');
  assert.equal(inbound?.headers?.['X-WhatsApp-Phone'], '+15551234567');
  assert.equal(inbound?.internalDate, 1_765_000_000_000);
  assert.equal(inbound?.messageId, null);
  assert.equal(lid?.from, 'Robin <wa-lid:201234567890123>');
  assert.equal(lid?.headers?.['X-WhatsApp-Phone'], undefined);
  assert.equal(group?.headers?.['X-WhatsApp-Phone'], undefined, 'a group jid is not a phone');
  assert.equal(group?.headers?.['X-WhatsApp-Sender-Phone'], '+447700900123');
});

test('listIds is newest-first, honours since and refuses Gmail query syntax', async () => {
  const ids: string[] = [];
  for await (const id of source().listIds({ since: new Date(1_765_000_500_000).toISOString() })) ids.push(id);
  assert.deepEqual(ids, ['120363000000000000@g.us/MSG-GROUP-1', '201234567890123@lid/MSG-LID-1', '15551234567@s.whatsapp.net/MSG-PHONE-2']);
  const queried: string[] = [];
  for await (const id of source().listIds({ query: 'in:sent' })) queried.push(id);
  assert.deepEqual(queried, []);
});

test('pushed payloads are validated row by row', () => {
  assert.equal(parseWhatsappMessage({ chatJid: 'status@broadcast', msgId: 'x', ts: 1 }), null);
  assert.equal(parseWhatsappMessage({ chatJid: '1@s.whatsapp.net', ts: 1 }), null);
  assert.equal(parseWhatsappMessage({ chatJid: '1@s.whatsapp.net', msgId: 'x', ts: 'soon' }), null);
  assert.deepEqual(parseWhatsappMessage({ chatJid: '120363@g.us', msgId: 'x', ts: 10.7, fromMe: 'yes', text: 'hi' }), {
    chatJid: '120363@g.us', msgId: 'x', chatName: null, isGroup: true, fromMe: false, senderJid: null, senderName: null, ts: 10, type: null, text: 'hi',
  });
});

test('the WhatsApp adapter is read-only', () => {
  const adapter = source();
  assert.equal('modify' in adapter, false);
  assert.equal('createDraft' in adapter, false);
});
