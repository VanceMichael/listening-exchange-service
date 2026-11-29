import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedService } from '../src/seed.mjs';
import { evaluatePair } from '../src/planning.mjs';

// 用仓库 fixtures 复现题目描述的当天叙事：
// 两间展房共用唱盘/样片；TT-12 被调回、V10 在 hall-b 半段撤权；
// A-10 真实签到完成，B-10 取消；已履行记录保留、席位不重售、候补不递补。
test('fixture 叙事：调回与半段撤权后，只承诺可兑现的部分，已履行记录与席位保留', async () => {
  const s = await seedService();

  // 报文到达前：DUO-1 可承诺，BR-1 已确认；BR-2/BR-3 因器材争用/席位在候补
  assert.equal(s.reservations.get('BR-1').state, 'confirmed');
  assert.deepEqual(['BR-2', 'BR-3'].map((id) => s.reservations.get(id).state),
    ['waitlisted', 'waitlisted']);

  s.ingestLendingFeed([
    { notice: 'L1', device: 'TT-10', session: 'A-10', status: 'handed-over', at: '2027-03-03T10:10:00Z' },
    { notice: 'L3', device: 'TT-12', session: 'B-10', status: 'recalled', at: '2027-03-03T10:52:00Z' },
    { notice: 'L2', device: 'TT-10', session: 'A-10', status: 'returned', at: '2027-03-03T11:02:00Z' },
  ]);
  s.ingestRightsFeed([{
    event: 'A1', edition: 'V10', venue: 'hall-b',
    from: '2027-03-03T11:18:00Z', until: '2027-03-03T12:30:00Z',
    state: 'withdrawn', reportedAt: '2027-03-03T10:54:00Z',
  }]);
  s.ingestListeningFeed([
    { report: 'Q1', session: 'A-10', status: 'opened', at: '2027-03-03T10:30:00Z',
      reservations: ['BR-1', 'BR-2'], actualEdition: 'V10' },
    { report: 'Q2', session: 'A-10', status: 'finished', at: '2027-03-03T10:55:00Z',
      reservations: ['BR-1', 'BR-2'], actualEdition: 'V10' },
    { report: 'Q3', session: 'B-10', status: 'cancelled', at: '2027-03-03T11:04:00Z',
      reservations: [], actualEdition: null },
  ]);

  // B-10 的每条公告配置都不可行，且违规同时包含调回与撤权，不允许换同名 V11
  const evaluation = evaluatePair('DUO-1', {
    catalog: s.catalog, custody: s.custody, rights: s.rights,
    sessions: s.sessions, proposals: s.sessions.list(),
  }, s.reservations.get('BR-1'));
  const b10 = evaluation.segments.find((x) => x.session === 'B-10');
  assert.equal(b10.feasible, null);
  const codes = new Set(b10.alternatives.flatMap((a) => a.violations.map((v) => v.code)));
  assert.ok(codes.has('license-withdrawn'));
  assert.ok([...codes].some((c) => c.startsWith('device-')));
  assert.ok(b10.alternatives.every((a) => a.devices.every((d) => d !== 'V11')));

  // A-10 的授权与已履行记录不受 hall-b 撤权影响
  const a10 = evaluation.segments.find((x) => x.session === 'A-10');
  assert.notEqual(a10.feasible, null);
  for (const id of ['BR-1', 'BR-2']) {
    const r = s.reservations.get(id);
    assert.equal(r.state, 'broken');
    assert.deepEqual(r.fulfilledSegments, ['A-10']);
  }

  // 已用过的席位不能重新出售：候补递补拿不到一整笔可履约席位
  assert.deepEqual(s.processWaitlist('DUO-1'), []);
  assert.equal(s.reservations.get('BR-3').state, 'waitlisted');
  const sold = s.plannerView().find((p) => p.pair === 'DUO-1').sold;
  // BR-1 普通席 1 + BR-2 普通席 2，签到后都计入已售
  assert.equal(sold.standard, 3);
  assert.equal(sold.assist, 1);

  // 器材调回影响面：未归还前仍能看到 B-10 占着 TT-12
  const recall = s.deviceRecallImpact('TT-12');
  assert.equal(recall.currentHolder.heldBy, 'B-10');
  assert.equal(recall.currentHolder.recalled, true);

  // 撤权影响面：只点 hall-b 的 V10 节目，A-10 与其他节目保持不动
  const rights = s.rightsImpact('A1');
  assert.deepEqual(rights.impacted.map((x) => x.session), ['B-10']);
  assert.ok(rights.unaffected.includes('A-10'));
});
