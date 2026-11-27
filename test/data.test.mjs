import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

async function source(name) {
  return JSON.parse(await readFile(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
}

test('试听报文指向实际展房，样片和器材拥有独立标识', async () => {
  const [sessions, records, equipment, bookings, partner] = await Promise.all(
    ['sessions', 'records', 'equipment', 'bookings', 'partner'].map(source));
  assert.equal(records.find((x) => x.edition === 'V10').title, records.find((x) => x.edition === 'V11').title);
  for (const session of sessions) {
    assert.ok(records.some((x) => x.edition === session.edition && x.venue === session.venue));
    assert.ok([...session.used, ...session.compatible].every((id) => equipment.some((x) => x.device === id)));
  }
  for (const report of partner.feeds.listening) {
    const session = sessions.find((x) => x.session === report.session);
    assert.ok(session);
    assert.ok(report.reservations.every((id) => bookings.some((x) => x.reservation === id && x.pair === session.pair)));
  }
});
