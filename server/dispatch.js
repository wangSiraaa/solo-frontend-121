// 器材调拨逻辑：独立核对摄影棚放行状态与备用灯机底线备品。
// 规则：库房闭闸 → 退单；任一器材备品触底（余量不足以再签一套）→ 退单；
//       相邻且开放、备品充裕的摄影棚 → 正常放行。历史调拨单终身锁定禁改。

export function evaluateDispatch(lot, req) {
  const { version, stageCode, kits, day, startMin, endMin } = req || {};

  const ver = lot.getVersion(version);
  if (!ver) return { ok: false, reason: 'VERSION_UNKNOWN', message: `版次 ${version} 不存在` };

  const stage = lot.stageByCode.get(stageCode);
  if (!stage) return { ok: false, reason: 'STAGE_UNKNOWN', message: `摄影棚 ${stageCode} 不存在` };
  if (!stage.open) {
    return { ok: false, reason: 'CLOSED', message: `${stage.code} ${stage.closedReason || '库房闭闸'}，不予放行` };
  }

  if (!Array.isArray(kits) || kits.length === 0) {
    return { ok: false, reason: 'KITS_EMPTY', message: '器材套单为空' };
  }
  const wanted = [];
  for (const k of kits) {
    if (!lot.kitByCode.has(k)) return { ok: false, reason: 'KIT_UNKNOWN', message: `未知器材套组 ${k}` };
    if (!wanted.includes(k)) wanted.push(k);
  }

  if (!Number.isInteger(day) || !Number.isInteger(startMin) || !Number.isInteger(endMin) || startMin >= endMin) {
    return { ok: false, reason: 'WINDOW_INVALID', message: '时段窗非法' };
  }

  // 底线备品：每个器材套组都必须至少留有 floor 数量；签出 1 套后不得跌破。
  const shortfalls = [];
  for (const k of wanted) {
    const remaining = stage.spares[k];
    const floor = stage.floor[k];
    if (remaining - 1 < floor) {
      shortfalls.push({ kit: k, remaining, floor });
    }
  }
  if (shortfalls.length) {
    const names = shortfalls.map((s) => lot.kitByCode.get(s.kit).label).join('、');
    return {
      ok: false,
      reason: 'SPARES_DEPLETED',
      message: `${stage.code} 备品触底（${names}），底线备品不可动用`,
      shortfalls,
    };
  }

  return { ok: true, stage, version: ver, kits: wanted };
}

export function signDispatch(lot, req) {
  const evalResult = evaluateDispatch(lot, req);
  if (!evalResult.ok) return evalResult;

  const { stage, version, kits } = evalResult;
  const order = Object.freeze({
    id: 'D' + String(lot.nextOrderSeq++).padStart(4, '0'),
    version: version.version,
    versionDigest: version.digest,
    stageCode: stage.code,
    kits: Object.freeze([...kits]),
    day: req.day,
    startMin: req.startMin,
    endMin: req.endMin,
    status: 'SIGNED',
    signedAt: new Date().toISOString(),
    immutable: true,
  });

  // 扣减备品并固化调拨单；该单此后永不改写。
  for (const k of kits) stage.spares[k] -= 1;
  lot.orders.push(order);
  return { ok: true, order };
}
