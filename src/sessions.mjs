// 展房节目提议与“有条件可比”规则。
// 一个 pair 是同一次比较的两段；必须一致的项（edition、track、主听位置/席别结构）固定，
// 只有节目公告 compatible 名单内的器材允许替换，且替换后插口仍要兼容。
import { DomainError } from './errors.mjs';
import { minutesBetween, toMs } from './time.mjs';

export class SessionCatalog {
  constructor() {
    this.proposals = new Map();
  }

  register(session) {
    if (this.proposals.has(session.session)) {
      throw new DomainError('duplicate-session', `节目 ${session.session} 已存在`, { http: 400 });
    }
    const stored = { ...session, used: [...session.used], compatible: [...session.compatible] };
    this.proposals.set(session.session, stored);
    return stored;
  }

  get(sessionId) {
    const found = this.proposals.get(sessionId);
    if (!found) {
      throw new DomainError('unknown-session', `没有节目 ${sessionId}`, { http: 404 });
    }
    return found;
  }

  list() {
    return [...this.proposals.values()];
  }

  byPair(pairId) {
    return this.list()
      .filter((s) => s.pair === pairId)
      .sort((a, b) => toMs(a.starts) - toMs(b.starts));
  }
}

export function buildConfigurations(session, catalog) {
  const options = [{ devices: [...session.used], kind: 'fixed', swapped: null }];
  for (const replacementId of session.compatible) {
    const replacement = catalog.get(replacementId);
    const devices = [...session.used];
    const swapIndex = devices.findIndex((id) => catalog.get(id).kind === replacement.kind);
    if (swapIndex >= 0) {
      devices.splice(swapIndex, 1, replacementId);
    } else {
      devices.push(replacementId);
    }
    options.push({ devices, kind: 'compatible', swapped: replacementId });
  }
  return options;
}

// 同一次比较的两段必须共用同一张发行版与同一曲目；这是“可比”的硬条件
export function checkPairInvariants(first, second) {
  const violations = [];
  if (first.edition !== second.edition) {
    violations.push({ code: 'edition-mismatch', expected: first.edition, actual: second.edition });
  }
  if (first.track !== second.track) {
    violations.push({ code: 'track-mismatch', expected: first.track, actual: second.track });
  }
  return violations;
}

export function transferGap(first, second) {
  return minutesBetween(first.ends, second.starts);
}

// 观众申报的移动下限/上限：两段既要连得上，也不能超过观众接受的间隔
export function transferSatisfies(first, second, booking) {
  const gap = transferGap(first, second);
  return gap >= booking.minTransferMinutes && gap <= booking.maxTransferMinutes;
}
