// 排班纯逻辑：冲突检测、时段吸附、边界裁剪。前端与测试共用。
// 时段采用半开区间 [startMin, endMin)，同一摄影棚同一天交叠即为撞档。

export function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

export function findConflicts(blocks) {
  const conflicts = [];
  const groups = new Map();
  for (const b of blocks) {
    const key = b.day + '|' + b.stageCode;
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push(b);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.startMin - b.startMin);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        if (list[j].startMin >= list[i].endMin) break;
        if (overlaps(list[i].startMin, list[i].endMin, list[j].startMin, list[j].endMin)) {
          conflicts.push({ a: list[i].id, b: list[j].id, stageCode: list[i].stageCode, day: list[i].day });
        }
      }
    }
  }
  return conflicts;
}

// 候选档期是否与其余档期撞档（排除自身）。
export function conflictsWith(blocks, candidate) {
  const { id, stageCode, day, startMin, endMin } = candidate;
  for (const b of blocks) {
    if (b.id === id) continue;
    if (b.day !== day || b.stageCode !== stageCode) continue;
    if (overlaps(startMin, endMin, b.startMin, b.endMin)) return b;
  }
  return null;
}

export function clampStart(startMin, duration, dayStart, dayEnd) {
  const maxStart = dayEnd - duration;
  if (startMin < dayStart) return dayStart;
  if (startMin > maxStart) return maxStart;
  return startMin;
}

export function snapMinute(rawMin, dayStart, step) {
  return Math.round((rawMin - dayStart) / step) * step + dayStart;
}

export function fmtTime(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

export function blockDuration(b) {
  return b.endMin - b.startMin;
}
