// 演播授权台账：发行商按 edition（具体发行版）申报授权，撤权也只影响同 edition、同场地、对应时段。
// 同名但不同 edition 的授权彼此独立，撤权后不能用另一同名发行版顶替。
import { covers, intersect, mergeIntervals, subtractIntervals, toMs } from './time.mjs';

export class RightsLedger {
  constructor() {
    this.grants = []; // {event, edition, title, licensor, venue, from, until}
    this.withdrawals = []; // {event, edition, venue, from, until, reportedAt}
    this.titles = new Map(); // edition -> title
  }

  registerGrant({ event, edition, title, licensor, venue, from, until }) {
    if (this.titles.has(edition) && this.titles.get(edition) !== title) {
      throw new Error(`发行版 ${edition} 的题名与已登记的 ${this.titles.get(edition)} 不一致`);
    }
    this.titles.set(edition, title);
    const record = { event, edition, title, licensor, venue, from, until };
    this.grants.push(record);
    return record;
  }

  withdraw({ event, edition, venue, from, until, reportedAt }) {
    const record = { event, edition, venue, from, until, reportedAt };
    this.withdrawals.push(record);
    return record;
  }

  titleOf(edition) {
    return this.titles.get(edition);
  }

  #grantsFor(edition, venue) {
    return this.grants
      .filter((g) => g.edition === edition && g.venue === venue)
      .map((g) => ({ from: g.from, until: g.until }));
  }

  #withdrawalsFor(edition, venue) {
    return this.withdrawals
      .filter((w) => w.edition === edition && w.venue === venue)
      .map((w) => ({ from: w.from, until: w.until }));
  }

  // 扣除撤权区间后仍有效的授权片段
  effectiveIntervals(edition, venue) {
    const granted = mergeIntervals(this.#grantsFor(edition, venue));
    if (granted.length === 0) {
      return [];
    }
    return subtractIntervals(granted, this.#withdrawalsFor(edition, venue));
  }

  isPlayable(edition, venue, interval) {
    return covers(this.effectiveIntervals(edition, venue), interval);
  }

  // 返回与目标区间相交的撤权（含只是半段相交的情况）
  withdrawalsTouching(edition, venue, interval) {
    return this.withdrawals
      .filter((w) => w.edition === edition && w.venue === venue && intersect(w, interval) !== null)
      .sort((a, b) => toMs(a.reportedAt ?? a.from) - toMs(b.reportedAt ?? b.from));
  }

  // 一次撤权实际波及的展房节目（只列同 edition 同场地、时间相交者，其他节目不动）
  impactedProposals(withdrawal, proposals) {
    return proposals.filter((s) => s.edition === withdrawal.edition
      && s.venue === withdrawal.venue
      && intersect({ from: s.starts, until: s.ends }, withdrawal) !== null);
  }
}
