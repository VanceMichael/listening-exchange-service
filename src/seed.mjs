// 用仓库内合成业务资料播种一个展期。
import { readFile } from 'node:fs/promises';
import { SchedulingService } from './service.mjs';

async function loadFixture(name) {
  const url = new URL(`../fixtures/${name}.json`, import.meta.url);
  return JSON.parse(await readFile(url, 'utf8'));
}

export async function seedService(fairId = 'fair-2027') {
  const [equipment, records, sessions, bookings] = await Promise.all([
    loadFixture('equipment'), loadFixture('records'),
    loadFixture('sessions'), loadFixture('bookings'),
  ]);
  const service = new SchedulingService(fairId);
  for (const device of equipment) {
    service.registerDevice(device);
  }
  for (const grant of records) {
    service.registerLicense({ ...grant, event: `G-${grant.edition}-${grant.venue}` });
  }
  for (const session of sessions) {
    service.registerSession(session);
  }
  for (const booking of bookings) {
    service.submitBooking(booking);
  }
  return service;
}
