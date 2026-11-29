// 器材目录与借用领还台账。
// 目录记录器材商申报的实例、插口、准备时间（setupMinutes）与可借时段。
// 台账独立保存领还流水：handed-over 占用，returned 释放，recalled 表示厂商调回；
// 在没有现场归还确认前，调回不释放占用，排期员仍可看到设备被谁占着。
import { toMs } from './time.mjs';
import { DomainError } from './errors.mjs';

export class DeviceCatalog {
  constructor() {
    this.devices = new Map();
  }

  register(entry) {
    if (this.devices.has(entry.device)) {
      throw new DomainError('duplicate-device', `器材 ${entry.device} 已申报`, { http: 400 });
    }
    this.devices.set(entry.device, { ...entry, ports: [...entry.ports] });
    return this.devices.get(entry.device);
  }

  get(device) {
    const found = this.devices.get(device);
    if (!found) {
      throw new DomainError('unknown-device', `没有器材实例 ${device} 的申报`, { http: 404 });
    }
    return found;
  }

  list() {
    return [...this.devices.values()];
  }

  // 可借时段必须完整覆盖“提前 setupMinutes 领用 → 节目结束”
  isLendable(deviceId, interval) {
    const device = this.get(deviceId);
    return toMs(device.from) <= toMs(interval.from) - device.setupMinutes * 60_000
      && toMs(device.until) >= toMs(interval.until);
  }

  // 插口兼容：唱头（turntable）输出口要能对上放大器/前级的输入口
  acceptsPort(deviceId, port) {
    return this.get(deviceId).ports.includes(port);
  }
}

export class CustodyLedger {
  constructor() {
    this.notices = []; // 原始流水，按处理顺序留存
  }

  ingest(notice) {
    this.notices.push({ ...notice });
    return notice;
  }

  noticesFor(device, session) {
    return this.notices
      .filter((n) => n.device === device && (session === undefined || n.session === session))
      .sort((a, b) => toMs(a.at) - toMs(b.at));
  }

  // 截至 at（不含 at 之后）器材的占用状态
  stateAt(device, at) {
    const point = toMs(at);
    let current = null;
    for (const n of this.notices.filter((x) => x.device === device && toMs(x.at) <= point)
      .sort((a, b) => toMs(a.at) - toMs(b.at))) {
      if (n.status === 'handed-over') {
        current = { heldBy: n.session, since: n.at, notice: n.notice, recalled: false };
      } else if (n.status === 'recalled') {
        // 即便缺少领用流水，调回通知本身点名了占用展房，归还前仍算它占着
        current = current
          ? { ...current, recalled: true, recallNotice: n.notice, recalledAt: n.at }
          : { heldBy: n.session, since: n.at, notice: null, recalled: true,
              recallNotice: n.notice, recalledAt: n.at };
      } else if (n.status === 'returned') {
        current = null;
      }
    }
    return current;
  }

  latestReturn(device, session) {
    return this.noticesFor(device, session)
      .filter((n) => n.status === 'returned')
      .at(-1) ?? null;
  }

  // 召回是否仍未解除：召回之后没有任何归还流水，即设备仍被占着
  isRecallOpen(recallNotice) {
    const recallAt = toMs(recallNotice.at);
    return !this.notices.some((n) => n.device === recallNotice.device
      && n.status === 'returned' && toMs(n.at) > recallAt);
  }

  recallNotices(device) {
    return this.notices.filter((n) => n.device === device && n.status === 'recalled');
  }

  // 该器材在目标区间是否仍被某展房占着（已 handed-over 且未 returned）
  currentHoldOverlapping(device, interval) {
    for (const n of this.notices.filter((x) => x.device === device)
      .sort((a, b) => toMs(a.at) - toMs(b.at))) {
      if (n.status !== 'handed-over') {
        continue;
      }
      const returned = this.notices.some((r) => r.device === device && r.session === n.session
        && r.status === 'returned' && toMs(r.at) > toMs(n.at));
      if (!returned && toMs(n.at) < toMs(interval.until)) {
        // 领用时刻早于区间结束即与准备/演出窗口冲突
        return { heldBy: n.session, notice: n.notice, handedOverAt: n.at };
      }
    }
    return null;
  }

  // 规划占用（含准备期）与实际领还占用之间的冲突检查
  conflict(deviceId, interval, { ignoreSession = null, catalog = null } = {}) {
    const device = catalog?.devices.get(deviceId);
    if (device && !catalog.isLendable(deviceId, interval)) {
      return { reason: 'outside-loan-window', loan: { from: device.from, until: device.until } };
    }
    const recalledBeforeEnd = this.notices
      .find((n) => n.device === deviceId && n.status === 'recalled' && toMs(n.at) < toMs(interval.until)
        && this.isRecallOpen(n));
    if (recalledBeforeEnd) {
      const state = this.stateAt(deviceId, interval.from);
      return {
        reason: 'recalled',
        notice: recalledBeforeEnd.notice,
        recalledAt: recalledBeforeEnd.at,
        stillHeldBy: state?.heldBy ?? recalledBeforeEnd.session,
      };
    }
    const hold = this.currentHoldOverlapping(deviceId, interval);
    if (hold && hold.heldBy !== ignoreSession) {
      return { reason: 'custody-hold', ...hold };
    }
    return null;
  }
}

// 规划层占用（节目声明的器材+准备期）之间的硬冲突：同一台器材不能在重叠时间服务两个节目
export function planningInterval(catalog, deviceId, session) {
  const device = catalog.get(deviceId);
  return {
    from: new Date(toMs(session.starts) - device.setupMinutes * 60_000).toISOString(),
    until: session.ends,
  };
}
