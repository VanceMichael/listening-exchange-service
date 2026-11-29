import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createPartner } from '../src/partner.mjs';
import { createApp } from '../src/server.mjs';
import { seedService } from '../src/seed.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function start(t) {
  const partner = await createPartner();
  const partnerBase = await listen(partner);
  const service = await seedService();
  const app = createApp(service, { partnerBase });
  const appBase = await listen(app);
  t.after(() => {
    app.closeAllConnections();
    partner.closeAllConnections();
    return Promise.all([
      new Promise((r) => app.close(r)),
      new Promise((r) => partner.close(r)),
    ]);
  });
  return { partnerBase, appBase, service };
}

async function post(base, path, body) {
  const response = await fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

async function get(base, path) {
  const response = await fetch(base + path);
  return { status: response.status, body: await response.json() };
}

test('健康检查与种子数据：BR-1 确认、BR-2/BR-3 候补', async (t) => {
  const { appBase } = await start(t);
  const health = await get(appBase, '/health');
  assert.equal(health.status, 200);
  const bookings = await get(appBase, '/bookings');
  const states = Object.fromEntries(bookings.body.reservations.map((r) => [r.reservation, r.state]));
  assert.equal(states['BR-1'], 'confirmed');
  assert.equal(states['BR-2'], 'waitlisted');
});

test('一次 /admin/sync 拉齐三类报文：领还、撤权、现场回报按业务时间入账', async (t) => {
  const { appBase, service } = await start(t);
  const sync = await post(appBase, '/admin/sync', {});
  assert.equal(sync.status, 200);
  assert.deepEqual(sync.body.ingested.lending, ['L1', 'L3', 'L2']);
  assert.deepEqual(sync.body.ingested['rights-alerts'], ['A1']);
  assert.deepEqual(sync.body.ingested.listening, ['Q1', 'Q2', 'Q3']);

  // 同步是幂等的：再拉一次不会重复入账
  const again = await post(appBase, '/admin/sync', {});
  assert.deepEqual(again.body.ingested.lending, []);

  // B-10 撤权 + TT-12 召回后，已签到的 BR-1/BR-2 进入 broken
  assert.equal(service.reservations.get('BR-1').state, 'broken');
  const view = await get(appBase, '/reservations/BR-1/view');
  assert.equal(view.body.actualListening[0].session, 'A-10');
  assert.equal(view.body.actualListening[0].actualEdition, 'V10');
});

test('重叠时段调整：第一次求证拿到 unknown 时不放款；对端出现归还/取消回执后才承诺', async (t) => {
  const { appBase } = await start(t);
  const checks = [
    { source: 'lender', op: 'status', ref: 'TT-10:A-10' },
    { source: 'floor', op: 'status', ref: 'B-10' },
  ];
  // 第一次请求：lender 回 in-room、floor 回 unknown（202），系统不能作两份承诺
  const first = await post(appBase, '/admin/adjustments', { lockId: 'ADJ-1', checks });
  assert.equal(first.status, 409);
  assert.equal(first.body.committed, false);
  assert.equal(first.body.reason, 'no-on-site-evidence');

  // 第二次请求：两条流水都走到最终回执（returned / cancelled），求证通过
  const second = await post(appBase, '/admin/adjustments', { lockId: 'ADJ-2', checks });
  assert.equal(second.status, 200);
  assert.equal(second.body.committed, true);
  const evidenceStates = second.body.evidence.map((e) => e.reply.body.state);
  assert.deepEqual(evidenceStates, ['returned', 'cancelled']);
});

test('调整锁在求证通过到提交之间持续持有，重复 lockId 被拒，提交后释放', async (t) => {
  const { service } = await start(t);
  const checks = [{ source: 'lender', op: 'status', ref: 'TT-10:A-10' }];
  const confirmingClient = {
    exchange: async () => ({ http: 200, body: { state: 'returned' } }),
  };
  const held = await service.requestAdjustment({
    lockId: 'HELD', checks, partnerClient: confirmingClient });
  assert.equal(held.committed, true);
  assert.equal(held.locked, true);

  // 锁未释放前，同一 lockId 再请求被拒
  await assert.rejects(
    service.requestAdjustment({
      lockId: 'HELD', checks, partnerClient: confirmingClient }),
    (error) => error.code === 'adjustment-locked',
  );

  // 提交后锁释放
  const committed = service.commitAdjustment({ lockId: 'HELD' });
  assert.equal(committed.committed, true);
  assert.equal(service.adjustmentLocks.has('HELD'), false);

  // 证据不足时锁会立即释放，允许排片员修正后重试
  const blocked = await service.requestAdjustment({
    lockId: 'RETRY', checks,
    partnerClient: { exchange: async () => ({ http: 202, body: { state: 'unknown' } }) } });
  assert.equal(blocked.committed, false);
  assert.equal(service.adjustmentLocks.has('RETRY'), false);
});

test('求证通过后的改场只生成待观众接受的要约，系统不替观众确认', async (t) => {
  const { appBase, service } = await start(t);
  const checks = [
    { source: 'lender', op: 'status', ref: 'TT-10:A-10' },
    { source: 'floor', op: 'status', ref: 'B-10' },
  ];
  // 直接走两次 HTTP 把对端回放位置推到末尾
  await post(appBase, '/admin/adjustments', { lockId: 'ADJ-1', checks });
  const committed = await post(appBase, '/admin/adjustments', {
    lockId: 'ADJ-2', checks, targetPair: 'DUO-1', reservationIds: ['BR-1'],
  });
  assert.equal(committed.status, 200);
  assert.equal(committed.body.offers[0].status, 'pending');
  assert.equal(committed.body.targetPair, 'DUO-1');
  // 系统只挂要约，不替观众接受，报名状态不变
  assert.equal(service.reservations.get('BR-1').state, 'confirmed');
});

test('观众视图接口同时给出公告条件、受邀替代与现场实听三段', async (t) => {
  const { appBase } = await start(t);
  await post(appBase, '/admin/sync', {});
  const view = await get(appBase, '/reservations/BR-1/view');
  assert.equal(view.status, 200);
  assert.ok(view.body.announcedConditions.length >= 2);
  assert.ok(Array.isArray(view.body.invitedAlternatives));
  assert.equal(view.body.actualListening[0].actualEdition, 'V10');
});

test('厂商资料可开放给下一展期，交易状态不带走', async (t) => {
  const { appBase } = await start(t);
  const next = await post(appBase, '/fairs/next', { fairId: 'fair-2028' });
  assert.equal(next.status, 200);
  assert.equal(next.body.fairId, 'fair-2028');
  assert.ok(next.body.devices >= 4);
  assert.equal(next.body.licenses, 3);
});

test('撤权影响面接口只点到同 edition 同场地的节目', async (t) => {
  const { appBase } = await start(t);
  const impact = await get(appBase, '/admin/rights-impact/A1');
  // 撤权报文尚未入账时查不到事件
  assert.equal(impact.status, 404);
  await post(appBase, '/admin/ingest/rights-alerts', { records: [{
    event: 'A1', edition: 'V10', venue: 'hall-b',
    from: '2027-03-03T11:18:00Z', until: '2027-03-03T12:30:00Z',
    state: 'withdrawn', reportedAt: '2027-03-03T10:54:00Z',
  }] });
  const after = await get(appBase, '/admin/rights-impact/A1');
  assert.deepEqual(after.body.impacted.map((x) => x.session), ['B-10']);
  assert.ok(after.body.unaffected.includes('A-10'));
});
