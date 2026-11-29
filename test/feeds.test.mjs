import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SchedulingService } from '../src/service.mjs';
import { DomainError } from '../src/errors.mjs';
import { evaluatePair } from '../src/planning.mjs';

const DAY = '2027-03-03';

function buildService() {
  const s = new SchedulingService('fair-test');
  s.registerDevice({ device: 'TT-10', supplier: 'dealer-one', kind: 'turntable',
    ports: ['MM'], setupMinutes: 20, from: `${DAY}T09:30:00Z`, until: `${DAY}T13:00:00Z` });
  s.registerDevice({ device: 'TT-12', supplier: 'dealer-two', kind: 'turntable',
    ports: ['MM'], setupMinutes: 10, from: `${DAY}T09:30:00Z`, until: `${DAY}T12:30:00Z` });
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
  return s;
}

function booking(id, overrides = {}) {
  return { reservation: id, pair: 'DUO-1', visitor: `visitor-${id}`,
    standard: 1, assist: 1, minTransferMinutes: 8, maxTransferMinutes: 14,
    submittedAt: `${DAY}T08:0${id.slice(-1)}:00Z`, ...overrides };
}

test('报文按业务时间排序进入；重复流水幂等；调回未归还前仍显示占用方', () => {
  const s = buildService();
  // 故意乱序报送，L2 的时间最早
  const applied = s.ingestLendingFeed([
    { notice: 'L2', device: 'TT-10', session: 'A-10', status: 'returned', at: `${DAY}T11:02:00Z` },
    { notice: 'L1', device: 'TT-10', session: 'A-10', status: 'handed-over', at: `${DAY}T10:10:00Z` },
  ]);
  assert.deepEqual(applied.map((x) => x.notice), ['L1', 'L2']);
  assert.deepEqual(s.ingestLendingFeed([
    { notice: 'L1', device: 'TT-10', session: 'A-10', status: 'handed-over', at: `${DAY}T10:10:00Z` },
  ]), []);

  s.ingestLendingFeed([
    { notice: 'L3', device: 'TT-12', session: 'B-10', status: 'recalled', at: `${DAY}T10:52:00Z` },
  ]);
  const impact = s.deviceRecallImpact('TT-12');
  assert.equal(impact.currentHolder.heldBy, 'B-10');
  assert.equal(impact.currentHolder.recalled, true);
  const b10 = impact.impactedSessions.find((x) => x.session === 'B-10');
  assert.ok(b10);
  assert.equal(b10.fixedBlocked, true);
  // TT-10 在公告的 compatible 名单内，可以替代救场
  assert.equal(b10.feasibleWithAlternative.swapped, 'TT-10');
});

test('只撤第二展房半段时段：B-10 失效，同名 V11 不能顶替，A-10 与其他节目不受影响', () => {
  const s = buildService();
  s.ingestRightsFeed([{ event: 'A1', edition: 'V10', venue: 'hall-b',
    from: `${DAY}T11:18:00Z`, until: `${DAY}T12:30:00Z`, state: 'withdrawn',
    reportedAt: `${DAY}T10:54:00Z` }]);

  const impact = s.rightsImpact('A1');
  assert.deepEqual(impact.impacted.map((x) => x.session), ['B-10']);
  assert.ok(impact.unaffected.includes('A-10'));
  assert.equal(impact.impacted[0].playable, false);

  // B-10 的违规必须指向 V10 撤权，而不是允许换成 V11
  const evaluation = evaluatePair('DUO-1', {
    catalog: s.catalog, custody: s.custody, rights: s.rights, sessions: s.sessions,
    proposals: s.sessions.list() }, booking('BR-9'));
  const b10 = evaluation.segments.find((x) => x.session === 'B-10');
  assert.ok(b10.alternatives.every((alt) =>
    alt.violations.some((v) => v.code === 'license-withdrawn')));
  assert.ok(b10.alternatives.every((alt) => !alt.devices.includes('V11')));
});

test('第一段真实签到并完成后第二段取消：已履行记录保留、报名 broken、席位不得重售', () => {
  const s = buildService();
  s.submitBooking(booking('BR-1'));
  s.submitBooking(booking('BR-2', { assist: 0, submittedAt: `${DAY}T08:03:00Z` }));
  s.ingestListeningFeed([
    { report: 'Q1', session: 'A-10', status: 'opened', at: `${DAY}T10:30:00Z`,
      reservations: ['BR-1', 'BR-2'], actualEdition: 'V10' },
    { report: 'Q2', session: 'A-10', status: 'finished', at: `${DAY}T10:55:00Z`,
      reservations: ['BR-1', 'BR-2'], actualEdition: 'V10' },
    { report: 'Q3', session: 'B-10', status: 'cancelled', at: `${DAY}T11:04:00Z`,
      reservations: [], actualEdition: null },
  ]);
  for (const id of ['BR-1', 'BR-2']) {
    const r = s.reservations.get(id);
    assert.equal(r.state, 'broken');
    assert.deepEqual(r.fulfilledSegments, ['A-10']);
    assert.equal(r.soldOnce, true);
  }
  // 已用过的席位仍计入售出，候补不能重新出售
  const sold = s.plannerView().find((p) => p.pair === 'DUO-1').sold;
  assert.equal(sold.standard, 2);
  assert.equal(sold.assist, 1);

  const view = s.visitorView('BR-1');
  assert.equal(view.actualListening[0].session, 'A-10');
  assert.equal(view.actualListening[0].actualEdition, 'V10');
});

test('broken 报名可选择补听原条件；换别的发行版会被拒绝', () => {
  const s = buildService();
  s.submitBooking(booking('BR-1'));
  s.ingestListeningFeed([
    { report: 'Q1', session: 'A-10', status: 'finished', at: `${DAY}T10:55:00Z`,
      reservations: ['BR-1'], actualEdition: 'V10' },
    { report: 'Q3', session: 'B-10', status: 'cancelled', at: `${DAY}T11:04:00Z`,
      reservations: [], actualEdition: null },
  ]);
  // 新增一个保持原条件的补听节目（同 edition、同 track）
  s.registerLicense({ edition: 'V10', title: '走在雨里', licensor: 'label-one',
    venue: 'hall-b', from: `${DAY}T12:00:00Z`, until: `${DAY}T12:30:00Z` });
  s.registerSession({ session: 'B-11', pair: 'DUO-3', venue: 'hall-b',
    starts: `${DAY}T12:05:00Z`, ends: `${DAY}T12:20:00Z`, edition: 'V10', track: 'sideA-1',
    used: ['TT-10'], compatible: [], standardSeats: 3, assistSeats: 1 });
  const makeup = s.proposeMakeup('BR-1', 'B-11');
  assert.equal(makeup.status, 'pending');
  s.acceptOffer(makeup.offer);
  assert.equal(s.reservations.get('BR-1').schedule.type, 'makeup');

  // 用同名不同 edition（V11）补听必须被拒绝
  s.registerSession({ session: 'B-12', pair: 'DUO-4', venue: 'hall-b',
    starts: `${DAY}T12:25:00Z`, ends: `${DAY}T12:40:00Z`, edition: 'V11', track: 'sideA-1',
    used: ['TT-10'], compatible: [], standardSeats: 3, assistSeats: 1 });
  assert.throws(() => s.proposeMakeup('BR-1', 'B-12'), (error) =>
    error instanceof DomainError && error.code === 'conditions-changed');
});

test('候补递补只使用实际空出且还能履约的一整笔席位', () => {
  const s = buildService();
  s.submitBooking(booking('BR-1', { standard: 3, assist: 1 })); // 占满 3 普通+1 辅助
  const second = s.submitBooking(booking('BR-2', { standard: 1, assist: 1,
    submittedAt: `${DAY}T08:03:00Z` }));
  assert.equal(second.reservation.state, 'waitlisted');
  // 第一笔取消（未签到），席位整笔空出且 DUO-1 仍可履约
  s.reservations.get('BR-1').state = 'cancelled';
  const promoted = s.processWaitlist('DUO-1');
  assert.deepEqual(promoted.map((x) => x.reservation), ['BR-2']);
  assert.equal(s.reservations.get('BR-2').state, 'confirmed');
});

test('观众视图区分公告条件、受邀替代与现场实听', () => {
  const s = buildService();
  s.submitBooking(booking('BR-1'));
  const offer = s.proposeSplit('BR-1', 'A-10');
  const view = s.visitorView('BR-1');
  assert.equal(view.announcedConditions[0].edition, 'V10');
  assert.deepEqual(view.invitedAlternatives.map((x) => x.offer), [offer.offer]);
  assert.equal(view.invitedAlternatives[0].type, 'split');
  assert.deepEqual(view.actualListening, []);
});

test('厂商资料可开放给下一个展期：器材与授权带走，报名与领还状态不带走', () => {
  const s = buildService();
  s.submitBooking(booking('BR-1'));
  s.ingestLendingFeed([
    { notice: 'L1', device: 'TT-10', session: 'A-10', status: 'handed-over', at: `${DAY}T10:10:00Z` },
  ]);
  const next = s.openNextFair('fair-2028');
  assert.equal(next.catalog.list().length, s.catalog.list().length);
  assert.equal(next.rights.grants.length, s.rights.grants.length);
  assert.equal(next.reservations.size, 0);
  assert.equal(next.custody.notices.length, 0);
  // 新展期仍可继续申报新节目与报名
  next.registerSession({ session: 'A-10', pair: 'DUO-1', venue: 'hall-a',
    starts: '2028-03-01T10:30:00Z', ends: '2028-03-01T10:55:00Z', edition: 'V10',
    track: 'sideA-1', used: ['TT-10', 'AMP-1'], compatible: ['TT-12'],
    standardSeats: 3, assistSeats: 1 });
});
