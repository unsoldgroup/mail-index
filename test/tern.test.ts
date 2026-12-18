import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTernTripApproval } from '../dist/intelligence/tern.js';

const from = 'Tern <notifications@tern.travel>';

test('a Tern Trip Approval notice yields title, guests and the canonical itinerary URL', () => {
  const parsed = parseTernTripApproval({
    from,
    subject: 'Trip Approval: Smith Family Antarctica 2027',
    body: 'Good news!\nTravelers: Pat Smith, Jordan Smith and Sam Smith\nView the trip: https://app.tern.travel/trips/trp_8Hk2Lm/itineraries/itn_99?tab=approval\n',
  });
  assert.deepEqual(parsed, {
    tripTitle: 'Smith Family Antarctica 2027',
    guestNames: ['Pat Smith', 'Jordan Smith', 'Sam Smith'],
    tripId: 'trp_8Hk2Lm',
    tripUrl: 'https://app.tern.travel/trips/trp_8Hk2Lm/itineraries',
  });
});

test('guest names fall back to "approved by", and are empty when absent', () => {
  assert.deepEqual(parseTernTripApproval({ from: 'trips@mail.tern.travel', subject: 'Trip Approval: Falklands', body: 'The itinerary was approved by Robin Lee. https://app.tern.travel/trips/abc123' })?.guestNames, ['Robin Lee']);
  const bare = parseTernTripApproval({ from, subject: 'Trip Approval: Falklands', body: 'Approved. https://app.tern.travel/trips/abc123/itineraries' });
  assert.deepEqual(bare?.guestNames, []);
  assert.equal(bare?.tripUrl, 'https://app.tern.travel/trips/abc123/itineraries');
});

test('a notice without a trip link still parses, with a null URL', () => {
  const parsed = parseTernTripApproval({ from, subject: 'Trip Approval: South Georgia', body: null });
  assert.equal(parsed?.tripTitle, 'South Georgia');
  assert.equal(parsed?.tripUrl, null);
  assert.equal(parsed?.tripId, null);
});

test('only tern.travel senders and the Trip Approval subject count', () => {
  const body = 'https://app.tern.travel/trips/abc123/itineraries';
  assert.equal(parseTernTripApproval({ from: 'Al <al@unsoldantarctica.com>', subject: 'Fwd: Trip Approval: X', body }), null);
  assert.equal(parseTernTripApproval({ from: 'x@nottern.travel', subject: 'Trip Approval: X', body }), null);
  assert.equal(parseTernTripApproval({ from: 'x@tern.travel.evil.com', subject: 'Trip Approval: X', body }), null);
  assert.equal(parseTernTripApproval({ from, subject: 'Re: Trip Approval: X', body }), null);
  assert.equal(parseTernTripApproval({ from, subject: 'Trip update: X', body }), null);
});
