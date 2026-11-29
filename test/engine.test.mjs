import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SchedulingService } from '../src/service.mjs';
import { DomainError } from '../src/errors.mjs';
import { bestSessionEvaluation } from '../src/planning.mjs';

const DAY = '2027-03-03';

// 构造一套最小但能覆盖规则的展期资料
function buildService() {
  const s = new SchedulingService('fair-test');
  s.registerDevice({ device: 'TT-10', supplier: 'dealer-one', kind: 'turntable',
    ports: ['MM'], setupMinutes: 20, from: `${DAY}T09:30:00Z`, until: `${DAY}T13:00:00Z` });
  s.registerDevice({ device: 'TT-12', supplier: 'dealer-two', kind: 'turntable',
    ports: ['MM'], setupMinutes: 10, from: `${DAY}T10:30:00Z`, until: `${DAY}T12:30:00Z` });
  s.registerDevice({ device: 'TT-13', supplier: 'dealer-two', kind: 'turntable',
    ports: ['MC'], setupMinutes: 10, from: `${DAY}T09:30:00Z`, until: `${DAY}T13:00:00Z` });
  s.registerDevice({ device: 'AMP-1', supplier: 'dealer-one', kind: 'amplifier',
    ports: ['MM', 'line'], setupMinutes: 10, from: `${DAY}T09:30:00Z`, until: `${DAY}T13:00:00Z` });

  s.registerLicense({ edition: 'V10', title: '走在雨里', licensor: 'label-one',
    venue: 'hall-a', from: `${DAY}T09:50:00Z`, until: `${DAY}T12:30:00Z` });
  s.registerLicense({ edition: 'V10', title: '走在雨里', licensor: 'label-one',
    venue: 'hall-b', from: `${DAY}T09:50:00Z`, until: `${DAY}T12:30:00Z` });
  s.registerLicense({ edition: 'V11', title: '走在雨里', licensor: 'label-two',
    venue: 'hall-b', from: `${DAY}T10:30:00Z`, until: `${DAY}T13:00:00Z` });

  s.registerSession({ session: 'A-10', pair: 'DUO-1', venue: 'hall-a',
    starts: `${DAY}T10:30:00Z`, ends: `${DAY}T10:55:00Z`, edition: 'V10', track: 'sideA-1',
    used: ['TT-10', 'AMP-1'], compatible: ['TT-12'], standardSeats: 3, assistSeats: 1 });
  s.registerSession({ session: 'B-10', pair: 'DUO-1', venue: 'hall-b',
    starts: `${DAY}T11:05:00Z`, ends: `${DAY}T11:25:00Z`, edition: 'V10', track: 'sideA-1',
    used: ['TT-12'], compatible: ['TT-10'], standardSeats: 3, assistSeats: 1 });
  s.registerSession({ session: 'B-20', pair: 'DUO-2', venue: 'hall-b',
    starts: `${DAY}T10:20:00Z`, ends: `${DAY}T10:50:00Z`, edition: 'V10', track: 'sideA-1',
    used: ['TT-10'], compatible: [], standardSeats: 3, assistSeats: 1 });
  s.registerSession({ session: 'A-20', pair: 'DUO-2', venue: 'hall-a',
    starts: `${DAY}T11:00:00Z`, ends: `${DAY}T11:30:00Z`, edition: 'V10', track: 'sideA-1',
    used: ['TT-10', 'AMP-1'], compatible: [], standardSeats: 3, assistSeats: 1 });
  return s;
}

function booking(overrides = {}) {
  return { reservation: 'BR-1', pair: 'DUO-1', visitor: 'visitor-a',
    standard: 1, assist: 1, minTransferMinutes: 8, maxTransferMinutes: 14,
    submittedAt: `${DAY}T08:02:00Z`, ...overrides };
}

test('完整比较只有在两段都可履约、转场合规、席位足够时才确认', () => {
  const s = buildService();
  const result = s.submitBooking(booking());
  assert.equal(result.reservation.state, 'confirmed');
  assert.deepEqual(result.evaluation.segments.map((x) => x.feasible !== null), [true, true]);
  assert.equal(result.evaluation.transfer.gapMinutes, 10);
});

test('转场时间超出观众接受范围的报名不能确认，进入候补', () => {
  const s = buildService();
  const result = s.submitBooking(booking({
    reservation: 'BR-X', maxTransferMinutes: 9 }));
  assert.equal(result.reservation.state, 'waitlisted');
  assert.ok(result.evaluation.invariantViolations.some((v) => v.code === 'transfer-out-of-range'));
});

test('普通席与辅助席必须同场；席位不足时一整笔进入候补，不会部分确认', () => {
  const s = buildService();
  s.submitBooking(booking({ reservation: 'BR-1', standard: 2, assist: 1 }));
  const second = s.submitBooking(booking({ reservation: 'BR-2', standard: 2, assist: 1,
    submittedAt: `${DAY}T08:03:00Z` }));
  assert.equal(second.reservation.state, 'waitlisted');
  assert.ok(second.reservation.waitlistReasons.some((r) => r.code === 'seats-exhausted'));
  // 不会先确认普通席再把辅助席踢掉
  assert.equal(second.reservation.standard, 2);
  assert.equal(second.reservation.assist, 1);
});

test('两台唱机被同一时间的两笔报名争用时，第二笔进候补；候补只按整笔递补', () => {
  const s = buildService();
  const first = s.submitBooking(booking({ reservation: 'BR-1', standard: 1, assist: 0 }));
  assert.equal(first.reservation.state, 'confirmed');
  // DUO-2 与 DUO-1 争抢 TT-10（含预热期），且没有 compatible 可换
  const other = s.submitBooking(booking({ reservation: 'BR-2', pair: 'DUO-2',
    visitor: 'visitor-b', standard: 1, assist: 0, submittedAt: `${DAY}T08:03:00Z` }));
  assert.equal(other.reservation.state, 'waitlisted');
  // DUO-2 没有任何空出，候补不能被递补
  assert.deepEqual(s.processWaitlist('DUO-2'), []);
  assert.equal(s.reservations.get('BR-2').state, 'waitlisted');
});

test('预热时段拿走器材会阻断节目：准备期与可借窗口按 setupMinutes 校验', () => {
  const s = buildService();
  // TT-12 从 10:30 才可借，A-10 用它替换需要 10:20 到场，窗口不覆盖准备期
  const evalA10 = bestSessionEvaluation(s.sessions.get('A-10'), {
    catalog: s.catalog, custody: s.custody, rights: s.rights, sessions: s.sessions,
    proposals: s.sessions.list() });
  const swapped = evalA10.evaluations.find((e) => e.swapped === 'TT-12');
  assert.ok(swapped.violations.some((v) => v.code === 'outside-loan-window'));
});

test('插口不兼容的器材组合不可履约', () => {
  const s = buildService();
  s.registerSession({ session: 'A-99', pair: 'DUO-9', venue: 'hall-a',
    starts: `${DAY}T12:00:00Z`, ends: `${DAY}T12:20:00Z`, edition: 'V10', track: 'sideA-1',
    used: ['TT-13', 'AMP-1'], compatible: [], standardSeats: 2, assistSeats: 1 });
  const result = bestSessionEvaluation(s.sessions.get('A-99'), {
    catalog: s.catalog, custody: s.custody, rights: s.rights, sessions: s.sessions,
    proposals: s.sessions.list() });
  assert.equal(result.feasible, null);
  assert.ok(result.evaluations[0].violations.some((v) => v.code === 'port-incompatible'));
});

test('变更要约在未接受前不改变安排；只有明确接受才转入新安排', () => {
  const s = buildService();
  s.submitBooking(booking());
  // 缩短 B-10 的开始，保持两段间隔仍在 8–14 分钟内
  const offer = s.proposeShorten('BR-1', {
    'B-10': { from: `${DAY}T11:07:00Z`, until: `${DAY}T11:25:00Z` },
  });
  assert.equal(offer.status, 'pending');
  assert.equal(s.reservations.get('BR-1').schedule.type, 'pair');
  const accepted = s.acceptOffer(offer.offer);
  assert.equal(accepted.offer.status, 'accepted');
  assert.equal(s.reservations.get('BR-1').schedule.type, 'shortened-pair');
});

test('拆成单场的要约接受后，报名只保留一段，不再是整组比较', () => {
  const s = buildService();
  s.submitBooking(booking());
  const offer = s.proposeSplit('BR-1', 'A-10');
  assert.equal(offer.status, 'pending');
  s.acceptOffer(offer.offer);
  assert.equal(s.reservations.get('BR-1').schedule.type, 'split');
  assert.deepEqual(s.reservations.get('BR-1').schedule.segments.map((x) => x.session), ['A-10']);
});

test('观众拒绝要约后原安排保持不变，已决定的要约不能再接受', () => {
  const s = buildService();
  s.submitBooking(booking());
  const offer = s.proposeSplit('BR-1', 'A-10');
  s.declineOffer(offer.offer);
  assert.equal(s.reservations.get('BR-1').schedule.type, 'pair');
  assert.throws(() => s.acceptOffer(offer.offer), (error) =>
    error instanceof DomainError && error.code === 'offer-decided');
});

test('要约在提出后变得不可履约时，接受会被拒绝', () => {
  const s = buildService();
  s.submitBooking(booking());
  const offer = s.proposeSplit('BR-1', 'B-10');
  // 随后 B-10 的授权被撤
  s.ingestRightsFeed([{ event: 'A9', edition: 'V10', venue: 'hall-b',
    from: `${DAY}T11:00:00Z`, until: `${DAY}T12:30:00Z`, state: 'withdrawn',
    reportedAt: `${DAY}T10:00:00Z` }]);
  assert.throws(() => s.acceptOffer(offer.offer), (error) =>
    error instanceof DomainError && error.code === 'offer-no-longer-feasible');
});
