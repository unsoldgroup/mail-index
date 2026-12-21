/** Recorded-shape WhatsApp fixtures: a phone chat, a LID-only chat, a group and an outbound reply. */
import type { MailSourceFixtures } from '../../fixtures/index.js';
import type { WhatsappMessage } from './index.js';

export const WHATSAPP_OWN_ADDRESS = 'wa:+15550001111';

export const WHATSAPP_FIXTURE_MESSAGES: readonly WhatsappMessage[] = [
  { chatJid: '15551234567@s.whatsapp.net', msgId: 'MSG-PHONE-1', chatName: 'Jamie Guest', isGroup: false, fromMe: false, senderJid: '15551234567@s.whatsapp.net', senderName: 'Jamie', ts: 1_765_000_000, type: 'conversation', text: 'Hi, is the January departure still available?' },
  { chatJid: '15551234567@s.whatsapp.net', msgId: 'MSG-PHONE-2', chatName: 'Jamie Guest', isGroup: false, fromMe: true, senderJid: null, senderName: null, ts: 1_765_000_600, type: 'conversation', text: 'Yes, two cabins left.' },
  { chatJid: '201234567890123@lid', msgId: 'MSG-LID-1', chatName: null, isGroup: false, fromMe: false, senderJid: '201234567890123@lid', senderName: 'Robin', ts: 1_765_001_000, type: 'conversation', text: 'Saw your ad, how much is the Falklands trip?' },
  { chatJid: '120363000000000000@g.us', msgId: 'MSG-GROUP-1', chatName: 'Smith family trip', isGroup: true, fromMe: false, senderJid: '447700900123@s.whatsapp.net', senderName: 'Pat Smith', ts: 1_765_002_000, type: 'conversation', text: 'Passports sent!' },
];

/** The shape `runMailSourceContract` needs; ids follow `<chatJid>/<msgId>`. */
export const WHATSAPP_CONTRACT_FIXTURES = {
  address: WHATSAPP_OWN_ADDRESS,
  messages: WHATSAPP_FIXTURE_MESSAGES.map((m) => ({ id: `${m.chatJid}/${m.msgId}` })),
} as unknown as MailSourceFixtures;
