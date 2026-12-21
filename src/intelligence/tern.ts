/**
 * Tern "Trip Approval" notices.
 *
 * Tern (tern.travel) emails the advisor when a guest approves an itinerary.
 * The notice is the only machine-readable signal that a trip moved to
 * `Approved`, so it is parsed into a structured event the CRM can act on.
 * Parsing is deliberately strict: only mail sent from a tern.travel address
 * with a `Trip Approval:` subject counts, so a forwarded or quoted notice
 * never moves a deal.
 */

export interface TernTripApproval {
  tripTitle: string;
  /** Guest names when the notice lists them; empty when it does not. */
  guestNames: string[];
  /** Canonical `https://app.tern.travel/trips/<id>/itineraries`, or null when the body carries no trip link. */
  tripUrl: string | null;
  tripId: string | null;
}

const SUBJECT = /^\s*Trip Approval:\s*(.+?)\s*$/i;
const TRIP_URL = /https?:\/\/app\.tern\.travel\/trips\/([A-Za-z0-9_-]+)(?:\/[^\s"'<>)\]]*)?/i;
const GUEST_LINE = /^\s*(?:travell?ers?|guests?|passengers?|clients?)\s*:\s*(.+)$/im;
const APPROVED_BY = /\bapproved by\s+([^\n.!]+?)\s*(?:[.!\n]|$)/i;

function senderAddress(from: string | null): string | null {
  if (!from) return null;
  const bracketed = /<([^<>]+)>/.exec(from)?.[1];
  const address = (bracketed ?? from).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(address) ? address : null;
}

/** True for `tern.travel` and any of its subdomains, never a look-alike. */
function fromTern(from: string | null): boolean {
  const domain = senderAddress(from)?.split('@')[1];
  return domain === 'tern.travel' || (domain?.endsWith('.tern.travel') ?? false);
}

function splitNames(value: string): string[] {
  return value
    .split(/\s*(?:,|;|&|\band\b)\s*/i)
    .map((name) => name.replace(/\s+/g, ' ').trim())
    .filter((name) => name.length > 1 && name.length <= 80 && !/@|https?:/i.test(name));
}

/** True for a Tern "Trip Approval" notice by sender and subject alone, before its body is read. */
export function isTernTripApprovalNotice(input: { from: string | null; subject: string | null }): boolean {
  return fromTern(input.from) && SUBJECT.test(input.subject ?? '');
}

export function parseTernTripApproval(input: { from: string | null; subject: string | null; body: string | null }): TernTripApproval | null {
  if (!fromTern(input.from)) return null;
  const subject = SUBJECT.exec(input.subject ?? '');
  if (!subject) return null;
  const body = input.body ?? '';
  const url = TRIP_URL.exec(body);
  const tripId = url?.[1] ?? null;
  const guestLine = GUEST_LINE.exec(body)?.[1];
  const approvedBy = APPROVED_BY.exec(body)?.[1];
  const guestNames = [...new Set(guestLine ? splitNames(guestLine) : approvedBy ? splitNames(approvedBy) : [])];
  return {
    tripTitle: subject[1]!,
    guestNames,
    tripId,
    tripUrl: tripId ? `https://app.tern.travel/trips/${tripId}/itineraries` : null,
  };
}
