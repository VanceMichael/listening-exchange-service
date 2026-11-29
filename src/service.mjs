// 排期服务聚合：器材目录、授权台账、领还台账、节目提议、报名与候补、变更要约、现场回报。
// 所有状态变更都从这里进入，保证同一份业务事实只被承诺一次。
import { CustodyLedger, DeviceCatalog, planningInterval } from './custody.mjs';
import { DomainError } from './errors.mjs';
import { evaluatePair, bestSessionEvaluation } from './planning.mjs';
import { RightsLedger } from './rights.mjs';
import { SessionCatalog } from './sessions.mjs';
import { overlaps, toMs } from './time.mjs';

function sortByBusinessTime(records, field) {
  return [...records].sort((a, b) => toMs(a[field]) - toMs(b[field])
    || String(a.notice ?? a.event ?? a.report ?? '').localeCompare(String(b.notice ?? b.event ?? b.report ?? '')));
}

export class SchedulingService {
  constructor(fairId = 'fair') {
    this.fairId = fairId;
    this.catalog = new DeviceCatalog();
    this.rights = new RightsLedger();
    this.custody = new CustodyLedger();
    this.sessions = new SessionCatalog();
    this.reservations = new Map();
    this.offers = new Map();
    this.sessionReports = new Map(); // sessionId -> 按时间排序的现场回报
    this.adjustmentLocks = new Set(); // 正在等待现场证据的调整
    this.sequence = 0;
    this.ingestedEvents = new Set(); // 幂等键
  }

  #context() {
    return {
      catalog: this.catalog,
      custody: this.custody,
      rights: this.rights,
      sessions: this.sessions,
      proposals: this.sessions.list(),
    };
  }

  nextId(prefix) {
    this.sequence += 1;
    return `${prefix}-${String(this.sequence).padStart(4, '0')}`;
  }

  // ---- 资料申报 -----------------------------------------------------------

  registerDevice(entry) {
    return this.catalog.register({ ...entry });
  }

  registerLicense(grant) {
    return this.rights.registerGrant({ event: this.nextId('G'), ...grant });
  }

  registerSession(session) {
    for (const deviceId of [...session.used, ...session.compatible]) {
      this.catalog.get(deviceId); // 未知器材直接报错
    }
    return this.sessions.register(session);
  }

  // ---- 报名与席位 -----------------------------------------------------------

  #soldSeats(pairId) {
    let standard = 0;
    let assist = 0;
    for (const reservation of this.reservations.values()) {
      if (reservation.pair !== pairId || reservation.state === 'cancelled'
        || reservation.state === 'rejected' || reservation.state === 'waitlisted') {
        continue;
      }
      standard += reservation.standard;
      assist += reservation.assist;
    }
    return { standard, assist };
  }

  #fits(pairId, booking) {
    const sold = this.#soldSeats(pairId);
    return this.sessions.byPair(pairId).every((session) =>
      sold.standard + booking.standard <= session.standardSeats
      && sold.assist + booking.assist <= session.assistSeats);
  }

  // 已承诺报名实际选用的器材占用（含预热准备期）。候补/已取消/已拒绝不占器材。
  #committedClaims(excludeReservation = null) {
    const claims = [];
    for (const reservation of this.reservations.values()) {
      if (reservation.reservation === excludeReservation
        || ['waitlisted', 'cancelled', 'rejected'].includes(reservation.state)) {
        continue;
      }
      const overrides = reservation.schedule.overrides ?? {};
      for (const segment of reservation.schedule.segments) {
        const session = this.sessions.proposals.get(segment.session);
        if (!session) {
          continue;
        }
        const window = overrides[session.session]
          ?? { from: session.starts, until: session.ends };
        for (const deviceId of this.#chosenDevices(session)) {
          claims.push({
            device: deviceId,
            interval: planningInterval(this.catalog, deviceId, { ...session, ...window }),
            session: session.session,
            reservation: reservation.reservation,
          });
        }
      }
    }
    return claims;
  }

  // 节目当前可履约的配置；没有可行配置时退回固定器材，交由可行性结果报错
  #chosenDevices(session) {
    const evaluation = bestSessionEvaluation(session, this.#context());
    return evaluation.feasible?.devices ?? session.used;
  }

  // 一个节目是否存在一套可履约配置，其器材占用全部避开既有承诺
  #sessionFitsCommitments(session, existing, overrides = {}) {
    const window = overrides[session.session]
      ?? { from: session.starts, until: session.ends };
    const { evaluations } = bestSessionEvaluation(session, this.#context(), window);
    const workable = evaluations.filter((alt) => alt.feasible);
    const pool = workable.length > 0 ? workable
      : evaluations.filter((alt) => alt.kind === 'fixed');
    const detail = [];
    for (const alt of pool) {
      const clashes = [];
      for (const deviceId of alt.devices) {
        const need = planningInterval(this.catalog, deviceId, { ...session, ...window });
        for (const claim of existing) {
          if (claim.device === deviceId && overlaps(claim.interval, need)) {
            clashes.push({ code: 'device-double-booked', device: deviceId,
              session: session.session, configuration: alt.devices,
              clashesWith: { session: claim.session, reservation: claim.reservation,
                interval: claim.interval } });
          }
        }
      }
      detail.push({ devices: alt.devices, clashes });
      if (clashes.length === 0) {
        return { ok: true, devices: alt.devices, detail };
      }
    }
    return { ok: false, detail };
  }

  // 承诺一笔报名前，检查其两段是否各有一套公告允许的配置能避开其他已承诺报名
  #commitmentConflicts(pairId, reservation, overrides = {}) {
    const conflicts = [];
    const existing = this.#committedClaims(reservation.reservation);
    for (const session of this.sessions.byPair(pairId)) {
      const fit = this.#sessionFitsCommitments(session, existing, overrides);
      if (!fit.ok) {
        conflicts.push({ code: 'session-unplaceable', session: session.session,
          configurationsTried: fit.detail });
      }
    }
    return conflicts;
  }

  #canCommit(pairId, reservation, overrides = {}) {
    const evaluation = evaluatePair(pairId, this.#context(), reservation, { overrides });
    const commitmentConflicts = this.#commitmentConflicts(pairId, reservation, overrides);
    const seatsOk = this.#fitsAgainstOthers(pairId, reservation);
    return {
      feasible: evaluation.feasible && commitmentConflicts.length === 0 && seatsOk,
      evaluation,
      commitmentConflicts,
      seatsOk,
    };
  }

  // 席位复核只与“其他”已承诺报名比较，避免把报名自身算成超额
  #fitsAgainstOthers(pairId, reservation) {
    let standard = 0;
    let assist = 0;
    for (const other of this.reservations.values()) {
      if (other.reservation === reservation.reservation
        || other.pair !== pairId || ['waitlisted', 'cancelled', 'rejected'].includes(other.state)) {
        continue;
      }
      standard += other.standard;
      assist += other.assist;
    }
    return this.sessions.byPair(pairId).every((session) =>
      standard + reservation.standard <= session.standardSeats
      && assist + reservation.assist <= session.assistSeats);
  }

  submitBooking(booking) {
    if (this.reservations.has(booking.reservation)) {
      throw new DomainError('duplicate-booking', `报名 ${booking.reservation} 已存在`, { http: 400 });
    }
    this.sessions.byPair(booking.pair); // pair 不存在会抛出
    const check = this.#canCommit(booking.pair, booking);
    const stored = {
      ...booking,
      state: check.feasible ? 'confirmed' : 'waitlisted',
      schedule: { type: 'pair', pair: booking.pair, segments: this.sessions.byPair(booking.pair)
        .map((s) => ({ session: s.session, venue: s.venue, from: s.starts, until: s.ends })) },
      soldOnce: false,
      waitlistReasons: check.feasible ? [] : [
        ...check.commitmentConflicts,
        ...check.evaluation.invariantViolations,
        ...check.evaluation.segments.flatMap((seg) =>
          seg.feasible ? [] : seg.alternatives.flatMap((alt) => alt.violations)),
        ...(check.seatsOk ? [] : [{ code: 'seats-exhausted' }]),
      ],
      createdAt: booking.submittedAt ?? new Date().toISOString(),
    };
    this.reservations.set(booking.reservation, stored);
    return { reservation: stored, evaluation: check.evaluation,
      commitmentConflicts: check.commitmentConflicts, seatsOk: check.seatsOk };
  }

  // 报名按提交顺序排队；只有完整比较仍可履约且一整笔席位都放得下才确认
  processWaitlist(pairId) {
    const promoted = [];
    const queue = [...this.reservations.values()]
      .filter((r) => r.pair === pairId && r.state === 'waitlisted')
      .sort((a, b) => toMs(a.createdAt) - toMs(b.createdAt));
    for (const reservation of queue) {
      const check = this.#canCommit(pairId, reservation);
      if (check.feasible) {
        reservation.state = 'confirmed';
        reservation.waitlistReasons = [];
        promoted.push({ reservation: reservation.reservation, evaluation: check.evaluation });
      }
    }
    return promoted;
  }

  // ---- 变更要约：只有观众明确接受才会转入新安排 ---------------------------------

  #requireReservation(reservationId) {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) {
      throw new DomainError('unknown-reservation', `没有报名 ${reservationId}`, { http: 404 });
    }
    return reservation;
  }

  #requireLivePair(reservation) {
    if (reservation.state === 'cancelled' || reservation.state === 'rejected') {
      throw new DomainError('reservation-closed', `报名 ${reservation.reservation} 已终止`);
    }
  }

  // 缩短：在原节目内收窄窗口（常见于许可半段撤权），可比条件保持不变
  proposeShorten(reservationId, windows) {
    const reservation = this.#requireReservation(reservationId);
    this.#requireLivePair(reservation);
    const overrides = {};
    for (const segment of reservation.schedule.segments) {
      const window = windows[segment.session];
      if (!window) {
        continue;
      }
      if (toMs(window.from) < toMs(segment.from) || toMs(window.until) > toMs(segment.until)
        || toMs(window.until) <= toMs(window.from)) {
        throw new DomainError('invalid-window', '缩短后的窗口必须落在原节目窗口内', { http: 400 });
      }
      overrides[segment.session] = window;
    }
    const evaluation = evaluatePair(reservation.pair, this.#context(), reservation, { overrides });
    return this.#createOffer(reservation, 'shorten', { overrides }, evaluation);
  }

  // 改场：换到另一组 pair（比较条件以新 pair 的公告为准）
  proposeReschedule(reservationId, targetPairId) {
    const reservation = this.#requireReservation(reservationId);
    this.#requireLivePair(reservation);
    const targetSessions = this.sessions.byPair(targetPairId);
    const evaluation = evaluatePair(targetPairId, this.#context(), reservation);
    return this.#createOffer(reservation, 'reschedule',
      { pair: targetPairId, segments: targetSessions.map((s) => ({
        session: s.session, venue: s.venue, from: s.starts, until: s.ends })) }, evaluation);
  }

  // 拆成单场：只保留其中一段，明确放弃整组比较
  proposeSplit(reservationId, sessionId) {
    const reservation = this.#requireReservation(reservationId);
    this.#requireLivePair(reservation);
    const session = this.sessions.get(sessionId);
    const evaluation = bestSessionEvaluation(session, this.#context());
    return this.#createOffer(reservation, 'split', {
      segments: [{ session: session.session, venue: session.venue,
        from: session.starts, until: session.ends }],
    }, evaluation.feasible ? { feasible: true, segments: [{ session: session.session,
      feasible: evaluation.feasible }] } : { feasible: false,
      segments: [{ session: session.session, feasible: null,
        alternatives: evaluation.evaluations }] });
  }

  // 补听：第二段失效后，按原条件（同 edition/track）补一段新的
  proposeMakeup(reservationId, sessionId) {
    const reservation = this.#requireReservation(reservationId);
    const session = this.sessions.get(sessionId);
    const originalPair = this.sessions.byPair(reservation.pair);
    const referenceEdition = originalPair[0].edition;
    if (session.edition !== referenceEdition) {
      throw new DomainError('conditions-changed',
        '补听必须保持原发行版与曲目，不允许用同名其他发行版顶替', { http: 400 });
    }
    const evaluation = bestSessionEvaluation(session, this.#context());
    return this.#createOffer(reservation, 'makeup', {
      segments: [{ session: session.session, venue: session.venue,
        from: session.starts, until: session.ends }],
    }, { feasible: evaluation.feasible, segments: [{ session: session.session,
      feasible: evaluation.feasible, alternatives: evaluation.evaluations }] });
  }

  #createOffer(reservation, type, change, evaluation) {
    const offer = {
      offer: this.nextId('O'),
      reservation: reservation.reservation,
      type,
      change,
      status: evaluation.feasible ? 'pending' : 'infeasible',
      evaluation,
      createdAt: new Date().toISOString(),
    };
    this.offers.set(offer.offer, offer);
    return offer;
  }

  listOffers(reservationId) {
    return [...this.offers.values()].filter((o) => o.reservation === reservationId);
  }

  acceptOffer(offerId) {
    const offer = this.offers.get(offerId);
    if (!offer) {
      throw new DomainError('unknown-offer', `没有要约 ${offerId}`, { http: 404 });
    }
    if (offer.status === 'accepted' || offer.status === 'declined') {
      throw new DomainError('offer-decided', `要约 ${offerId} 已有决定`);
    }
    if (offer.status === 'infeasible') {
      throw new DomainError('offer-infeasible', '要约当前无法履约，不能接受');
    }
    const reservation = this.#requireReservation(offer.reservation);

    if (offer.type === 'shorten') {
      const check = this.#canCommit(reservation.pair, reservation, offer.change.overrides);
      if (!check.feasible) {
        offer.status = 'infeasible';
        offer.evaluation = check.evaluation;
        throw new DomainError('offer-no-longer-feasible', '接受时复核发现缩短安排已失效',
          { details: { commitmentConflicts: check.commitmentConflicts } });
      }
      reservation.schedule = { ...reservation.schedule, type: 'shortened-pair',
        overrides: offer.change.overrides };
    } else if (offer.type === 'reschedule') {
      const check = this.#canCommit(offer.change.pair, reservation);
      if (!check.feasible) {
        offer.status = 'infeasible';
        offer.evaluation = check.evaluation;
        throw new DomainError('offer-no-longer-feasible', '接受时复核发现改场安排已失效',
          { details: { commitmentConflicts: check.commitmentConflicts, seatsOk: check.seatsOk } });
      }
      reservation.pair = offer.change.pair;
      reservation.schedule = { type: 'pair', pair: offer.change.pair,
        segments: offer.change.segments };
      reservation.state = 'confirmed';
      reservation.waitlistReasons = [];
    } else {
      const [segment] = offer.change.segments;
      const session = this.sessions.get(segment.session);
      const evaluation = bestSessionEvaluation(session, this.#context());
      if (!evaluation.feasible) {
        offer.status = 'infeasible';
        throw new DomainError('offer-no-longer-feasible', '接受时复核发现单场安排已失效');
      }
      reservation.schedule = { type: offer.type, segments: offer.change.segments };
    }
    offer.status = 'accepted';
    offer.acceptedAt = new Date().toISOString();
    return { offer, reservation };
  }

  declineOffer(offerId) {
    const offer = this.offers.get(offerId);
    if (!offer) {
      throw new DomainError('unknown-offer', `没有要约 ${offerId}`, { http: 404 });
    }
    offer.status = 'declined';
    offer.declinedAt = new Date().toISOString();
    return offer;
  }

  // ---- 本地报文接入 -----------------------------------------------------------

  // 器材领还流水：业务时间以 at 为准，按时间排序进入台账
  ingestLendingFeed(records) {
    const applied = [];
    for (const record of sortByBusinessTime(records, 'at')) {
      if (this.ingestedEvents.has(`lending:${record.notice}`)) {
        continue;
      }
      this.ingestedEvents.add(`lending:${record.notice}`);
      this.custody.ingest(record);
      applied.push(record);
    }
    return applied;
  }

  // 撤权流水：只登记同 edition、同场地、对应时段；其他节目不受影响
  ingestRightsFeed(records) {
    const applied = [];
    for (const record of sortByBusinessTime(records, 'reportedAt')) {
      if (this.ingestedEvents.has(`rights:${record.event}`)) {
        continue;
      }
      if (record.state !== 'withdrawn') {
        continue;
      }
      this.ingestedEvents.add(`rights:${record.event}`);
      this.rights.withdraw(record);
      applied.push(record);
    }
    return applied;
  }

  // 现场试听回报：opened/finished/cancelled，区分真实听过什么
  ingestListeningFeed(records) {
    const applied = [];
    for (const record of sortByBusinessTime(records, 'at')) {
      if (this.ingestedEvents.has(`listening:${record.report}`)) {
        continue;
      }
      this.ingestedEvents.add(`listening:${record.report}`);
      const list = this.sessionReports.get(record.session) ?? [];
      list.push(record);
      this.sessionReports.set(record.session, list);
      this.#applyListeningReport(record);
      applied.push(record);
    }
    return applied;
  }

  #applyListeningReport(report) {
    const session = this.sessions.get(report.session);
    if (report.status === 'opened') {
      for (const reservationId of report.reservations) {
        const reservation = this.reservations.get(reservationId);
        if (!reservation || reservation.pair !== session.pair) {
          continue;
        }
        reservation.soldOnce = true;
        reservation.fulfilledSegments = [...new Set([
          ...(reservation.fulfilledSegments ?? []), session.session])];
      }
    } else if (report.status === 'finished') {
      for (const reservationId of report.reservations) {
        const reservation = this.reservations.get(reservationId);
        if (!reservation || reservation.pair !== session.pair) {
          continue;
        }
        reservation.fulfilledSegments = [...new Set([
          ...(reservation.fulfilledSegments ?? []), session.session])];
      }
    } else if (report.status === 'cancelled') {
      // 取消不抹掉已履行的第一段；席位标记为已售出，不得重新出售
      for (const reservation of this.reservations.values()) {
        if (reservation.pair !== session.pair) {
          continue;
        }
        const fulfilled = reservation.fulfilledSegments ?? [];
        if (fulfilled.length > 0 && !fulfilled.includes(session.session)) {
          reservation.state = 'broken'; // 第一段已履行、第二段失效，等观众选择
          reservation.brokenAt = report.at;
        } else if (fulfilled.length === 0 && reservation.state === 'confirmed') {
          // 已承诺但未到场履行：节目取消，报名终止；候补报名保持排队，等待补听/改场
          reservation.state = 'cancelled';
          reservation.cancelledAt = report.at;
        }
      }
    }
  }

  // 厂商调回设备：列出受影响节目，以及未归还前设备仍由哪处占着。
  // 固定配置被打断即计入影响面；若公告名单内还有可履约替代，会单独标明“可替代救场”。
  deviceRecallImpact(deviceId) {
    const device = this.catalog.get(deviceId);
    const recallNotices = this.custody.recallNotices(deviceId);
    const impacted = [];
    for (const session of this.sessions.list()) {
      if (![...session.used, ...session.compatible].includes(deviceId)) {
        continue;
      }
      const evaluation = bestSessionEvaluation(session, this.#context());
      const fixedEvaluation = evaluation.evaluations.find((e) => e.kind === 'fixed');
      const fixedBlockedByDevice = fixedEvaluation.violations
        .some((v) => v.device === deviceId && String(v.code).startsWith('device-'));
      if (!fixedBlockedByDevice) {
        continue;
      }
      impacted.push({
        session: session.session, pair: session.pair, venue: session.venue,
        fixedConfiguration: fixedEvaluation.devices,
        fixedBlocked: true,
        feasibleWithAlternative: evaluation.feasible
          ? { devices: evaluation.feasible.devices, swapped: evaluation.feasible.swapped }
          : null,
        overallFeasible: evaluation.feasible !== null,
        blockingViolations: fixedEvaluation.violations,
      });
    }
    return {
      device: deviceId,
      supplier: device.supplier,
      recallNotices: recallNotices.map((n) => ({ notice: n.notice, at: n.at, session: n.session })),
      currentHolder: this.custody.stateAt(deviceId, '9999-12-31T23:59:59Z'),
      impactedSessions: impacted,
    };
  }

  // 撤权影响：只返回同 edition 同场地且时间相交的节目
  rightsImpact(eventId) {
    const withdrawal = this.rights.withdrawals.find((w) => w.event === eventId);
    if (!withdrawal) {
      throw new DomainError('unknown-event', `没有撤权事件 ${eventId}`, { http: 404 });
    }
    return {
      withdrawal,
      impacted: this.rights.impactedProposals(withdrawal, this.sessions.list())
        .map((session) => ({ session: session.session, pair: session.pair,
          playable: this.rights.isPlayable(session.edition, session.venue,
            { from: session.starts, until: session.ends }) })),
      unaffected: this.sessions.list()
        .filter((s) => !(s.edition === withdrawal.edition && s.venue === withdrawal.venue))
        .map((s) => s.session),
    };
  }

  // ---- 重叠时段调整：查不到现场归还就不能作两份承诺 -----------------------------

  // 向本地对端求证；拿到非 unknown/pending 的现场回执才算数。
  // 锁在求证期间持续持有，直到 commitAdjustment 提交或 releaseAdjustment 放弃。
  async requestAdjustment({ lockId, checks, partnerClient, now }) {
    if (this.adjustmentLocks.has(lockId)) {
      throw new DomainError('adjustment-locked', `调整 ${lockId} 仍在等待现场证据`);
    }
    this.adjustmentLocks.add(lockId);
    const evidence = [];
    for (const check of checks) {
      const reply = await partnerClient.exchange(check.source, check.op, check.ref, check.extra ?? {});
      evidence.push({ check, reply });
      const confirmed = reply.http === 200 && reply.body
        && !['unknown', 'pending'].includes(reply.body.state);
      if (!confirmed) {
        this.adjustmentLocks.delete(lockId);
        return { committed: false, reason: 'no-on-site-evidence', evidence };
      }
    }
    // 全部证据齐备，保持锁定，等待提交
    return { committed: true, locked: true, evidence };
  }

  releaseAdjustment(lockId) {
    return this.adjustmentLocks.delete(lockId);
  }

  // 求证通过后，给受影响的报名挂改场要约；系统不替观众接受，提交后释放锁
  commitAdjustment({ lockId, targetPairId, reservationIds }) {
    if (!this.adjustmentLocks.has(lockId)) {
      throw new DomainError('adjustment-not-locked',
        `调整 ${lockId} 没有处于已求证待提交状态，不能放款`, { http: 409 });
    }
    try {
      if (!targetPairId || !reservationIds) {
        return { lockId, committed: true };
      }
      const offers = reservationIds.map((reservationId) =>
        this.proposeReschedule(reservationId, targetPairId));
      return { lockId, committed: true, targetPair: targetPairId, offers };
    } finally {
      this.adjustmentLocks.delete(lockId);
    }
  }

  // ---- 视图 -----------------------------------------------------------------

  // 观众视角：公告条件 / 受邀替代 / 现场实听三者分开
  visitorView(reservationId) {
    const reservation = this.#requireReservation(reservationId);
    const announced = this.sessions.byPair(reservation.pair).map((s) => ({
      session: s.session, venue: s.venue, from: s.starts, until: s.ends,
      edition: s.edition, track: s.track, used: s.used, compatible: s.compatible,
    }));
    return {
      reservation: {
        reservation: reservation.reservation,
        pair: reservation.pair,
        state: reservation.state,
        standard: reservation.standard,
        assist: reservation.assist,
        soldOnce: reservation.soldOnce,
        fulfilledSegments: reservation.fulfilledSegments ?? [],
      },
      announcedConditions: announced,
      invitedAlternatives: this.listOffers(reservationId)
        .filter((o) => o.status === 'pending' || o.status === 'accepted')
        .map((o) => ({ offer: o.offer, type: o.type, status: o.status, change: o.change,
          feasible: o.evaluation.feasible })),
      actualListening: (reservation.fulfilledSegments ?? []).map((sessionId) => {
        const reports = this.sessionReports.get(sessionId) ?? [];
        const opened = reports.find((r) => r.status === 'opened');
        const finished = reports.find((r) => r.status === 'finished');
        return {
          session: sessionId,
          openedAt: opened?.at ?? null,
          finishedAt: finished?.at ?? null,
          actualEdition: finished?.actualEdition ?? opened?.actualEdition ?? null,
        };
      }),
    };
  }

  // 排片员视角：每组比较当前可行性与候补队列
  plannerView() {
    return [...new Set(this.sessions.list().map((s) => s.pair))].map((pairId) => {
      const waitlist = [...this.reservations.values()]
        .filter((r) => r.pair === pairId && r.state === 'waitlisted')
        .sort((a, b) => toMs(a.createdAt) - toMs(b.createdAt))
        .map((r) => r.reservation);
      return {
        pair: pairId,
        sold: this.#soldSeats(pairId),
        waitlist,
        evaluation: evaluatePair(pairId, this.#context()),
      };
    });
  }

  // 厂商视角：自己的资料与当前占用，供下一个展期复用
  vendorView(supplier) {
    return {
      supplier,
      devices: this.catalog.list().filter((d) => d.supplier === supplier),
      custody: this.catalog.notices
        .filter((n) => this.catalog.devices.get(n.device)?.supplier === supplier)
        .map((n) => ({ ...n })),
    };
  }

  // 厂商资料开放给下一个展期：只带走器材与授权申报，交易状态全部重新开始
  openNextFair(newFairId) {
    const next = new SchedulingService(newFairId);
    for (const device of this.catalog.list()) {
      next.registerDevice(device);
    }
    for (const grant of this.rights.grants) {
      next.registerLicense({ ...grant, event: this.nextId(`G-${newFairId}`) });
    }
    return next;
  }
}
