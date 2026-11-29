// 可行性评估：单个节目、整组比较（pair）以及席位占用。
// 承诺一次完整比较要求：两段都连得上、席位足够、每段器材（含预热准备期）可履约、播放许可覆盖整段。
import { DomainError } from './errors.mjs';
import { buildConfigurations, checkPairInvariants, transferSatisfies } from './sessions.mjs';
import { toMs } from './time.mjs';

function portViolations(devices, catalog) {
  const violations = [];
  const byKind = new Map();
  for (const id of devices) {
    const device = catalog.get(id);
    if (!byKind.has(device.kind)) {
      byKind.set(device.kind, []);
    }
    byKind.get(device.kind).push(device);
  }
  const turntables = byKind.get('turntable') ?? [];
  const amps = byKind.get('amplifier') ?? [];
  for (const turntable of turntables) {
    for (const port of turntable.ports) {
      const accepted = amps.length === 0 || amps.some((amp) => amp.ports.includes(port));
      if (!accepted) {
        violations.push({ code: 'port-incompatible', device: turntable.device, port });
      }
    }
  }
  return violations;
}

// 评估单个节目在某套器材配置下是否可履约，返回所有不通过原因而不是只报第一个。
// 这里只核查器材与授权本身（插口、可借窗口、领还台账、播放许可）；
// 两个节目能否共用同一台器材，由服务层在承诺报名时按实际选用配置做跨节目冲突检查。
// intervalOverride 用于“缩短”类变更：许可与器材占用按缩短后的窗口重新核算。
export function evaluateSession(session, config, context, intervalOverride = null) {
  const { catalog, custody, rights } = context;
  const violations = [];
  const window = intervalOverride ?? { from: session.starts, until: session.ends };

  if (!rights.isPlayable(session.edition, session.venue, window)) {
    const withdrawals = rights.withdrawalsTouching(session.edition, session.venue, window);
    if (withdrawals.length > 0) {
      violations.push({ code: 'license-withdrawn', edition: session.edition, venue: session.venue,
        withdrawals: withdrawals.map((w) => w.event) });
    } else {
      violations.push({ code: 'license-missing', edition: session.edition, venue: session.venue });
    }
  }

  for (const portViolation of portViolations(config.devices, catalog)) {
    violations.push(portViolation);
  }

  for (const deviceId of config.devices) {
    const device = catalog.get(deviceId);
    const need = {
      from: new Date(toMs(window.from) - device.setupMinutes * 60_000).toISOString(),
      until: window.until,
    };

    if (!catalog.isLendable(deviceId, { from: window.from, until: window.until })) {
      violations.push({ code: 'outside-loan-window', device: deviceId,
        loan: { from: device.from, until: device.until }, required: need });
    }

    const custodyConflict = custody.conflict(deviceId, need, { ignoreSession: session.session, catalog });
    if (custodyConflict) {
      violations.push({ code: `device-${custodyConflict.reason}`, device: deviceId, ...custodyConflict });
    }
  }

  return {
    session: session.session,
    feasible: violations.length === 0,
    kind: config.kind,
    swapped: config.swapped ?? null,
    devices: config.devices,
    window,
    violations,
  };
}

// 枚举节目所有公告允许的配置，挑出第一个可履约的
export function bestSessionEvaluation(session, context, intervalOverride = null) {
  const evaluations = buildConfigurations(session, context.catalog)
    .map((config) => evaluateSession(session, config, context, intervalOverride));
  const feasible = evaluations.find((e) => e.feasible) ?? null;
  return { feasible, evaluations };
}

// 评估整组比较：两段都要可履约，比较不变量成立，且观众的转场时间约束满足。
// overrides 以 sessionId 给出缩短/改场后的窗口；segments 可给出替代节目（改场/拆场用）。
export function evaluatePair(pairId, context, booking = null, { overrides = {}, segments = null } = {}) {
  const sessions = segments ?? context.sessions.byPair(pairId);
  if (sessions.length !== 2) {
    throw new DomainError('invalid-pair', `比较 ${pairId} 需要恰好两段，现有 ${sessions.length} 段`);
  }
  const [first, second] = sessions;
  const invariantViolations = checkPairInvariants(first, second);
  const segmentResults = sessions.map((session) =>
    bestSessionEvaluation(session, context, overrides[session.session] ?? null));
  const firstEnd = overrides[first.session]?.until ?? first.ends;
  const secondStart = overrides[second.session]?.from ?? second.starts;
  const transfer = {
    gapMinutes: (toMs(secondStart) - toMs(firstEnd)) / 60_000,
    bookingAccepted: booking ? transferSatisfies(
      { ends: firstEnd }, { starts: secondStart }, booking) : null,
  };
  if (booking && !transfer.bookingAccepted) {
    invariantViolations.push({ code: 'transfer-out-of-range', ...transfer,
      accepted: { min: booking.minTransferMinutes, max: booking.maxTransferMinutes } });
  }
  const feasible = invariantViolations.length === 0
    && segmentResults.every((r) => r.feasible !== null);
  return {
    pair: pairId,
    feasible,
    transfer,
    invariantViolations,
    segments: segmentResults.map((r, i) => ({
      session: sessions[i].session,
      venue: sessions[i].venue,
      feasible: r.feasible,
      window: overrides[sessions[i].session] ?? { from: sessions[i].starts, until: sessions[i].ends },
      alternatives: r.evaluations,
    })),
  };
}
