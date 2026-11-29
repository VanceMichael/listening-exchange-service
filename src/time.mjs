// 时间与区间工具：所有业务时间都以 ISO 字符串字段为准，这里统一换算成毫秒比较。

export function toMs(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new TypeError(`无法解析的时间：${iso}`);
  }
  return ms;
}

export function minutesBetween(fromIso, untilIso) {
  return (toMs(untilIso) - toMs(fromIso)) / 60_000;
}

// 半开区间相交：[from, until)
export function overlaps(a, b) {
  return toMs(a.from) < toMs(b.until) && toMs(b.from) < toMs(a.until);
}

export function mergeIntervals(intervals) {
  const sorted = [...intervals]
    .map((iv) => ({ from: iv.from, until: iv.until }))
    .sort((a, b) => toMs(a.from) - toMs(b.from) || toMs(a.until) - toMs(b.until));
  const merged = [];
  for (const iv of sorted) {
    const last = merged.at(-1);
    if (last && toMs(iv.from) <= toMs(last.until)) {
      if (toMs(iv.until) > toMs(last.until)) {
        last.until = iv.until;
      }
    } else {
      merged.push(iv);
    }
  }
  return merged;
}

function subtractOne(intervals, cut) {
  const out = [];
  const cs = toMs(cut.from);
  const ce = toMs(cut.until);
  for (const iv of intervals) {
    const s = toMs(iv.from);
    const e = toMs(iv.until);
    if (ce <= s || cs >= e) {
      out.push(iv);
      continue;
    }
    if (cs > s) {
      out.push({ from: iv.from, until: cut.from });
    }
    if (ce < e) {
      out.push({ from: cut.until, until: iv.until });
    }
  }
  return out;
}

// 从授权区间里逐段扣掉撤权区间
export function subtractIntervals(intervals, cuts) {
  let current = mergeIntervals(intervals);
  for (const cut of [...cuts].sort((a, b) => toMs(a.from) - toMs(b.from))) {
    current = subtractOne(current, cut);
  }
  return mergeIntervals(current);
}

// 目标区间必须被有效区间完整覆盖；只覆盖半段不算数
export function covers(intervals, target) {
  const ts = toMs(target.from);
  const te = toMs(target.until);
  return intervals.some((iv) => toMs(iv.from) <= ts && toMs(iv.until) >= te);
}

export function intersect(a, b) {
  const from = toMs(a.from) > toMs(b.from) ? a.from : b.from;
  const until = toMs(a.until) < toMs(b.until) ? a.until : b.until;
  if (toMs(from) >= toMs(until)) {
    return null;
  }
  return { from, until };
}
