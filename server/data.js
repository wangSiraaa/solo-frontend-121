// 影视基地基础台账：摄影棚、剧组、器材备品 —— 启服时确定性生成（无外部数据源、无临时库文件）。
import { createHash } from 'node:crypto';

export const DAY_START = 8 * 60; // 08:00
export const DAY_END = 22 * 60; // 22:00
export const DAYS = 5;
export const STEP = 15; // 排班最小步进（分钟）
export const MAX_HISTORY = 120;

export const KITS = [
  { code: 'LAMP', label: '备用灯机组' },
  { code: 'RIG', label: '备用机位组' },
  { code: 'POWER', label: '发电车组' },
];

const PRODUCTION_NAMES = [
  '长风渡', '星落凝成', '山海谣', '夜航船', '铁马冰河', '浮生六记',
  '大漠孤烟', '江南雨', '逐光者', '深海回声', '白鹿原上', '龙门客栈',
  '青瓷', '惊蛰', '云中歌', '山河故人',
];

const PALETTE = [
  '#5b8def', '#e0675c', '#4fb286', '#c98b3a', '#8f6fe0', '#3aa7b8',
  '#d0568f', '#7a9a3a', '#d98b3a', '#5a72c9', '#3fae9c', '#b45c78',
  '#6f8fd1', '#a56ad6', '#4a9e5c', '#c15f45',
];

// 确定性伪随机，保证每次启服台账一致
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeStages() {
  const stages = [];
  for (let i = 0; i < 12; i++) {
    const code = 'S' + String(i + 1).padStart(2, '0');
    const adjacent = [];
    for (let d = -2; d <= 2; d++) {
      if (d === 0) continue;
      const j = i + d;
      if (j >= 0 && j < 12) adjacent.push('S' + String(j + 1).padStart(2, '0'));
    }
    const closed = code === 'S03';
    const depleted = code === 'S04';
    stages.push({
      code,
      name: `${i + 1}号摄影棚`,
      open: !closed,
      closedReason: closed ? '库房闭闸检修' : null,
      adjacent,
      floor: { LAMP: 1, RIG: 1, POWER: 1 },
      spares: depleted
        ? { LAMP: 1, RIG: 1, POWER: 1 } // 恰好触底：任何签单都会击穿底线备品
        : { LAMP: 14 - i, RIG: 8 + (i % 4), POWER: 3 + (i % 3) },
    });
  }
  return stages;
}

export function makeProductions() {
  const rnd = mulberry32(0x9e3779b9);
  return PRODUCTION_NAMES.map((name, i) => ({
    id: 'P' + String(i + 1).padStart(2, '0'),
    name,
    color: PALETTE[i % PALETTE.length],
    crewSize: 30 + Math.floor(rnd() * 120),
  }));
}

export function makeBlocks(productions) {
  // 每个摄影棚每天一档，时段错位——保证初始状态无任何同棚交叠。
  const blocks = [];
  let n = 0;
  for (let d = 0; d < DAYS; d++) {
    for (let i = 0; i < 12; i++) {
      const startMin = DAY_START + ((i * 110 + d * 70) % 620);
      const duration = 120;
      const prod = productions[(i + d) % productions.length];
      blocks.push({
        id: 'B' + String(++n).padStart(3, '0'),
        productionId: prod.id,
        stageCode: 'S' + String(i + 1).padStart(2, '0'),
        day: d,
        startMin,
        endMin: startMin + duration,
      });
    }
  }
  return blocks;
}

export function canonicalBlocks(blocks) {
  return [...blocks]
    .map((b) => ({
      id: b.id,
      productionId: b.productionId,
      stageCode: b.stageCode,
      day: b.day,
      startMin: b.startMin,
      endMin: b.endMin,
    }))
    .sort((a, b) =>
      a.day - b.day ||
      a.stageCode.localeCompare(b.stageCode) ||
      a.startMin - b.startMin ||
      a.id.localeCompare(b.id));
}

export function digestBlocks(blocks) {
  return createHash('sha256')
    .update(JSON.stringify(canonicalBlocks(blocks)))
    .digest('hex');
}

export function digestOrder(rec) {
  return createHash('sha256').update(JSON.stringify(rec)).digest('hex');
}

// 冲突检测：同一摄影棚、同一天，时段半开区间交叠即为撞档。
export function findConflicts(blocks) {
  const conflicts = [];
  const byKey = new Map();
  for (const b of blocks) {
    const key = b.day + '|' + b.stageCode;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(b);
  }
  for (const list of byKey.values()) {
    list.sort((a, b) => a.startMin - b.startMin);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (b.startMin >= a.endMin) break;
        if (a.startMin < b.endMin && b.startMin < a.endMin) {
          conflicts.push({ a: a.id, b: b.id, stageCode: a.stageCode, day: a.day });
        }
      }
    }
  }
  return conflicts;
}

export function validateBlockShape(blocks, stageCodes) {
  if (!Array.isArray(blocks)) return 'blocks 必须为数组';
  if (blocks.length > 2000) return 'blocks 数量超限';
  const ids = new Set();
  for (const b of blocks) {
    if (!b || typeof b !== 'object') return '非法档期块';
    if (typeof b.id !== 'string' || !b.id) return '档期块缺少 id';
    if (ids.has(b.id)) return '档期块 id 重复: ' + b.id;
    ids.add(b.id);
    if (typeof b.productionId !== 'string' || !b.productionId) return '缺少 productionId';
    if (!stageCodes.has(b.stageCode)) return '未知摄影棚: ' + b.stageCode;
    if (!Number.isInteger(b.day) || b.day < 0 || b.day >= DAYS) return '非法天序号';
    if (!Number.isInteger(b.startMin) || !Number.isInteger(b.endMin)) return '时段必须为整数分钟';
    if (b.startMin < DAY_START || b.endMin > DAY_END || b.startMin >= b.endMin) return '时段越界或倒置';
  }
  return null;
}

export function createLot() {
  const productions = makeProductions();
  const stages = makeStages();
  const blocks = makeBlocks(productions);
  const conflicts = findConflicts(blocks);
  if (conflicts.length) throw new Error('种子排班自相撞档');

  const firstVersion = Object.freeze({
    version: 1,
    blocks: Object.freeze(canonicalBlocks(blocks).map((b) => Object.freeze(b))),
    digest: digestBlocks(blocks),
    createdAt: new Date().toISOString(),
  });
  const versions = [firstVersion];

  return {
    productions,
    stages,
    stageByCode: new Map(stages.map((s) => [s.code, s])),
    kitByCode: new Map(KITS.map((k) => [k.code, k])),
    versions,
    orders: [],
    nextOrderSeq: 1,
    latestVersion() {
      return versions[versions.length - 1];
    },
    getVersion(v) {
      return versions.find((x) => x.version === v) || null;
    },
  };
}
