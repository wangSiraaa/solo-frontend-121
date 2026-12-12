// 统一测试入口：单元逻辑 → 调拨 HTTP 规则 → 浏览器实机（三维度评审）。
// 运行：npm test
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { browserEnv, LAUNCH_ARGS } from './browser-env.mjs';

// ---------- 轻量断言 ----------
let pass = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else {
    failures.push(name + (extra ? ' :: ' + extra : ''));
    console.log('  ✗ ' + name + (extra ? ' :: ' + extra : ''));
  }
}
function eq(name, a, b) {
  check(name, JSON.stringify(a) === JSON.stringify(b), 'got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b));
}
function section(title) { console.log('\n=== ' + title + ' ==='); }
function metric(name, value) { console.log('  · ' + name + ': ' + value); }
function pct(arr, p) {
  const s = [...arr].sort((x, y) => x - y);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1));
  return s[idx];
}

const PORT = 8900 + Math.floor(Math.random() * 80);
const BASE = 'http://127.0.0.1:' + PORT;

async function startServer() {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return { child, log: () => log };
    } catch { /* retry */ }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('服务启动超时:\n' + log);
}

// ---------- 单元：纯逻辑 ----------
async function unitTests() {
  section('单元 · 冲突检测 / 吸附 / 冻结快照历史 / 种子台账 / 调拨判定');

  const sched = await import('../public/schedule.js');
  const hist = await import('../public/history.js');
  const data = await import('../server/data.js');
  const disp = await import('../server/dispatch.js');

  // 交叠判定
  check('相邻时段不撞档（半开区间）', !sched.overlaps(480, 600, 600, 720));
  check('真交叠判定为撞档', sched.overlaps(480, 600, 590, 710));
  const blocksX = [
    { id: 'a', day: 0, stageCode: 'S01', startMin: 480, endMin: 600 },
    { id: 'b', day: 0, stageCode: 'S01', startMin: 590, endMin: 710 },
    { id: 'c', day: 0, stageCode: 'S02', startMin: 500, endMin: 610 },
  ];
  eq('同棚交叠产出一条冲突', sched.findConflicts(blocksX).map((c) => c.a + c.b), ['ab']);
  check('跨棚不误报', sched.findConflicts(blocksX.filter((b) => b.id !== 'b')).length === 0);
  check('clampStart 下界', sched.clampStart(400, 120, 480, 1320) === 480);
  check('clampStart 上界', sched.clampStart(1300, 120, 480, 1320) === 1200);
  check('snapMinute 吸附到 15 分', sched.snapMinute(487, 480, 15) === 480 && sched.snapMinute(493, 480, 15) === 495);

  // 结构共享 + 撤销重做
  const m0 = hist.blockMapFromList([
    { id: 'x', productionId: 'P1', stageCode: 'S01', day: 0, startMin: 480, endMin: 600 },
    { id: 'y', productionId: 'P2', stageCode: 'S02', day: 0, startMin: 480, endMin: 600 },
  ]);
  const h = new hist.SnapshotHistory(m0, 1, 120);
  const m1 = hist.withBlock(m0, { ...m0.get('x'), startMin: 495, endMin: 615 });
  check('withBlock 复用未改块引用（结构共享）', m1.get('y') === m0.get('y'));
  check('withBlock 已改块为新对象', m1.get('x') !== m0.get('x') && m1.get('x').startMin === 495);
  check('原快照未被原地修改', m0.get('x').startMin === 480);
  h.commit(m1, 2);
  h.commit(hist.withBlock(m1, { ...m1.get('x'), startMin: 510, endMin: 630 }), 3);
  check('撤销栈积累两层', h.depth().undo === 2);
  h.undo();
  check('撤销一层回到上一态', h.blocks.get('x').startMin === 495);
  h.redo();
  check('重做回到下一态', h.blocks.get('x').startMin === 510);
  h.undo(); h.undo();
  check('连撤两层回初态', h.blocks.get('x').startMin === 480);
  check('重做栈有两层', h.depth().redo === 2);
  h.commit(hist.withBlock(h.blocks, { ...h.blocks.get('x'), startMin: 600, endMin: 720 }), 9);
  check('新落定清空重做栈', h.depth().redo === 0);

  // 种子台账
  const lot = data.createLot();
  eq('种子 12 座摄影棚', lot.stages.length, 12);
  eq('种子 60 个档期块', lot.versions[0].blocks.length, 60);
  eq('种子无撞档', data.findConflicts(lot.versions[0].blocks).length, 0);
  check('S03 库房闭闸', lot.stageByCode.get('S03').open === false);
  check('S04 备品触底', lot.stageByCode.get('S04').spares.LAMP - 1 < lot.stageByCode.get('S04').floor.LAMP);
  eq('台账摘要可重复（防随机漂移）', data.digestBlocks(lot.versions[0].blocks), data.digestBlocks(data.createLot().versions[0].blocks));

  // 后端调拨判定
  const closed = disp.evaluateDispatch(lot, { version: 1, stageCode: 'S03', kits: ['LAMP'], day: 0, startMin: 480, endMin: 600 });
  eq('闭闸棚退单', closed.reason, 'CLOSED');
  const deplet = disp.evaluateDispatch(lot, { version: 1, stageCode: 'S04', kits: ['LAMP'], day: 0, startMin: 480, endMin: 600 });
  eq('备品触底退单', deplet.reason, 'SPARES_DEPLETED');
  const ok = disp.signDispatch(lot, { version: 1, stageCode: 'S01', kits: ['LAMP'], day: 0, startMin: 480, endMin: 600 });
  check('开放且备品充裕放行', ok.ok === true && ok.order.id === 'D0001' && ok.order.immutable === true);
  check('签出后扣减备品', lot.stageByCode.get('S01').spares.LAMP === 13);
  eq('未知版次退单', disp.evaluateDispatch(lot, { version: 99, stageCode: 'S01', kits: ['LAMP'], day: 0, startMin: 480, endMin: 600 }).reason, 'VERSION_UNKNOWN');
}

// ---------- HTTP：器材调拨维面 ----------
async function httpTests() {
  section('HTTP · 升版签单 / 陈年迟读 / 闭库与备品驳回 / 邻棚放行');

  const get = async (p) => (await fetch(BASE + p)).json();
  const post = async (p, body) => {
    const r = await fetch(BASE + p, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };

  const lot = await get('/api/lot');
  const v1 = lot.version;

  // 升版：提交无撞档整版排班
  const bump1 = await post('/api/versions', { blocks: lot.blocks, baseVersion: v1 });
  check('升版一成功', bump1.status === 201 && bump1.body.version === v1 + 1);
  const v2 = bump1.body.version;

  const signA = await post('/api/dispatch', {
    version: v2, stageCode: 'S01', kits: ['LAMP', 'RIG', 'POWER'], day: 0, startMin: 480, endMin: 600,
  });
  check('版本 v2 签出首单', signA.status === 201 && signA.body.ok && signA.body.order.version === v2);
  const orderA = signA.body.order;

  const bump2 = await post('/api/versions', { blocks: lot.blocks, baseVersion: v2 });
  check('升版二成功', bump2.status === 201);
  const v3 = bump2.body.version;

  const signB = await post('/api/dispatch', {
    version: v3, stageCode: 'S02', kits: ['LAMP'], day: 0, startMin: 480, endMin: 600,
  });
  check('版本 v3 另开新单（历史单不受影响）', signB.status === 201 && signB.body.ok && signB.body.order.id !== orderA.id);

  // 陈年迟读：跨版、跨签单后回读首单，必须纹丝未变
  const reread = await get('/api/dispatch?id=' + orderA.id);
  eq('首笔调拨单回读完全一致', reread.order, orderA);
  check('首单版次锁定为 v2', reread.order.version === v2 && reread.order.versionDigest === orderA.versionDigest);

  // 撞档版排班拒绝落版：把 S02 的块挪进 S01 并与之交叠
  const conflictBlocks = lot.blocks.map((b) => ({ ...b }));
  const onS01 = conflictBlocks.find((b) => b.day === 0 && b.stageCode === 'S01');
  const onS02 = conflictBlocks.find((b) => b.day === 0 && b.stageCode === 'S02');
  onS02.stageCode = 'S01';
  onS02.startMin = onS01.startMin + 30;
  onS02.endMin = onS02.startMin + 120;
  const bad = await post('/api/versions', { blocks: conflictBlocks });
  check('同棚交叠整版排班被拒', bad.status === 409 && bad.body.reason === 'CONFLICT');

  // 闭库 / 备品触底 / 邻棚放行
  const closed = await post('/api/dispatch', { version: v3, stageCode: 'S03', kits: ['LAMP'], day: 0, startMin: 480, endMin: 600 });
  eq('闭库摄影棚退单', closed.body.reason, 'CLOSED');
  const depleted = await post('/api/dispatch', { version: v3, stageCode: 'S04', kits: ['LAMP'], day: 0, startMin: 480, endMin: 600 });
  eq('备品触底退单', depleted.body.reason, 'SPARES_DEPLETED');
  const neighbor = await post('/api/dispatch', { version: v3, stageCode: 'S02', kits: ['RIG'], day: 0, startMin: 700, endMin: 800 });
  check('相邻开放且备品充裕照常放行', neighbor.status === 201 && neighbor.body.ok === true);

  // 历史首单再次回读，仍锁死
  const reread2 = await get('/api/dispatch?id=' + orderA.id);
  eq('二次回读首单仍逐字未变', reread2.order, orderA);
}

// ---------- 浏览器：排班实机 + 拆包 + 性能 ----------
async function e2eTests() {
  section('E2E · 零幽灵浮层 / 撞档严防 / 多步撤销重做 / 焦点 / 拆包 / 内存与延迟');

  const browser = await chromium.launch({ args: LAUNCH_ARGS, env: browserEnv() });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console:' + m.text()); });

  await page.goto(BASE + '/', { waitUntil: 'networkidle' });

  // 冷开首屏：只有通告简表，不牵入总板套件
  eq('冷开显示当日通告简表', await page.locator('.notice-item').count(), 12);
  check('冷开无总板', (await page.locator('.board').count()) === 0);
  const initialScripts = await page.evaluate(() =>
    performance.getEntriesByType('resource')
      .filter((e) => e.name.endsWith('.js'))
      .map((e) => ({ name: e.name.split('/').pop(), bytes: e.decodedBodySize || e.transferSize || 0 })));
  const initialBytes = initialScripts.reduce((s, x) => s + x.bytes, 0);
  metric('首屏初始脚本字节', initialBytes + ' / ' + (124 * 1024));
  check('首屏未加载拖拽/撤销套件',
    !initialScripts.some((s) => ['board.js', 'history.js', 'schedule.js', 'equipment.js'].includes(s.name)),
    JSON.stringify(initialScripts.map((s) => s.name)));
  check('首屏初始脚本 ≤ 124 KB', initialBytes <= 124 * 1024, 'bytes=' + initialBytes);

  // 点开总板 → 异步加载拖拽与撤销套件
  await page.click('#toggle-board');
  await page.waitForSelector('.board', { timeout: 6000 });
  await page.waitForTimeout(200);
  const loaded = await page.evaluate(() =>
    performance.getEntriesByType('resource').filter((e) => e.name.endsWith('.js')).map((e) => e.name.split('/').pop()));
  check('总板异步加载 board/history/schedule',
    ['board.js', 'history.js', 'schedule.js'].every((n) => loaded.includes(n)), JSON.stringify(loaded));
  eq('总板渲染当日 12 块', await page.locator('.block').count(), 12);

  const dbg = () => page.evaluate(() => window.__lotBoard.debug());
  const ghosts = () => page.evaluate(() => document.querySelectorAll('.drag-ghost, .drop-frame').length);
  const blockOf = async (id) => (await dbg()).blocks.find((b) => b.id === id);
  const findOn = async (stage, day = 0) => (await dbg()).blocks.find((b) => b.stageCode === stage && b.day === day);
  const canonical = () => page.evaluate(() =>
    window.__lotBoard.debug().blocks
      .map((b) => [b.id, b.productionId, b.stageCode, b.day, b.startMin, b.endMin])
      .sort((a, b) => a[0].localeCompare(b[0])));

  // ---- 内存：十轮键鼠改期 + 连撤，回收后堆净增 ----
  let memBlock = await findOn('S12');
  const focusBlock = async (id) => page.locator('.block[data-block-id="' + id + '"]').focus();
  await focusBlock(memBlock.id);
  const memBefore = await page.evaluate(() => { window.gc && window.gc(); window.gc && window.gc(); return performance.memory.usedJSHeapSize; });
  for (let round = 0; round < 10; round++) {
    await focusBlock(memBlock.id);
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
    for (let i = 0; i < 3; i++) await page.keyboard.press('Control+z');
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(120);
  const memAfter = await page.evaluate(() => { window.gc && window.gc(); window.gc && window.gc(); return performance.memory.usedJSHeapSize; });
  const heapDeltaMB = (memAfter - memBefore) / (1024 * 1024);
  metric('十轮后堆净增 MB', heapDeltaMB.toFixed(3));
  check('十轮键鼠改期并回收后堆净增 < 12 MB', heapDeltaMB < 12, 'deltaMB=' + heapDeltaMB.toFixed(2));
  eq('连撤后回到初始时段', (await blockOf(memBlock.id)).startMin, memBlock.startMin);
  eq('十轮后无幽灵浮层', await ghosts(), 0);

  // ---- 单步撤销 p90 < 28ms ----
  // 用 30 次左右切换制造 30 层历史，再计时撤销
  await focusBlock(memBlock.id);
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press(i % 2 === 0 ? 'ArrowRight' : 'ArrowLeft');
  }
  const undoMs = await page.evaluate(() => {
    const times = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      window.__lotBoard.undo();
      times.push(performance.now() - t0);
    }
    return times;
  });
  const p90 = pct(undoMs, 0.9);
  metric('单步撤销 p50/p90 ms', pct(undoMs, 0.5).toFixed(2) + '/' + p90.toFixed(2));
  check('单步撤销排班 p90 < 28ms', p90 < 28, 'p90=' + p90.toFixed(2) + 'ms');
  eq('30 层逐层撤尽', (await dbg()).history.undo, 0);

  // ---- 撞档严防（键盘）：S01 480-600 下移到 S02 590-710 必交叠 ----
  const s01 = await findOn('S01');
  await focusBlock(s01.id);
  await page.keyboard.press('ArrowDown');
  const s01After = await blockOf(s01.id);
  check('键盘跨棚撞档被拦截（棚归属不变）', s01After.stageCode === 'S01', 'stage=' + s01After.stageCode);
  check('拦截后仍零撞档', (await dbg()).conflicts === 0);
  eq('拦截后焦点仍在受控块', await page.evaluate(() => document.activeElement && document.activeElement.dataset.blockId), s01.id);

  // ---- 键盘同棚平移成功 + 焦点 ----
  await focusBlock(s01.id);
  await page.keyboard.press('ArrowRight');
  const s01Moved = await blockOf(s01.id);
  check('键盘平移落定生效', s01Moved.startMin === s01.startMin + 15, 'start=' + s01Moved.startMin);
  eq('落定后焦点稳落受控块', await page.evaluate(() => document.activeElement && document.activeElement.dataset.blockId), s01.id);
  await page.keyboard.press('Control+z');
  eq('撤销后焦点仍稳落受控块', await page.evaluate(() => document.activeElement && document.activeElement.dataset.blockId), s01.id);
  eq('撤销精准复原时段', (await blockOf(s01.id)).startMin, s01.startMin);

  // ---- 键盘跨棚挪移成功：挑一个同棚无交叠的邻棚落点 ----
  const allBlocks = (await dbg()).blocks.filter((b) => b.day === 0);
  const stageOrder = [...new Set(allBlocks.map((b) => b.stageCode))].sort();
  let kbdCase = null;
  for (const cand of allBlocks) {
    const idx = stageOrder.indexOf(cand.stageCode);
    for (const dir of [-1, 1]) {
      const tgt = stageOrder[idx + dir];
      if (!tgt) continue;
      const occupied = allBlocks.some((o) => o.id !== cand.id && o.stageCode === tgt &&
        o.startMin < cand.endMin && cand.startMin < o.endMin);
      if (!occupied) { kbdCase = { cand, tgt, dir }; break; }
    }
    if (kbdCase) break;
  }
  if (kbdCase) {
    await focusBlock(kbdCase.cand.id);
    await page.keyboard.press(kbdCase.dir < 0 ? 'ArrowUp' : 'ArrowDown');
    const moved = await blockOf(kbdCase.cand.id);
    check('键盘跨棚挪移到无交叠邻棚成功', moved.stageCode === kbdCase.tgt,
      'want=' + kbdCase.tgt + ' got=' + moved.stageCode);
    eq('键盘跨棚落定后焦点稳落受控块', await page.evaluate(() => document.activeElement && document.activeElement.dataset.blockId), kbdCase.cand.id);
    eq('键盘跨棚落定后零撞档', (await dbg()).conflicts, 0);
    await page.keyboard.press('Control+z');
    eq('撤销复原跨棚归属', (await blockOf(kbdCase.cand.id)).stageCode, kbdCase.cand.stageCode);
  } else {
    check('键盘跨棚挪移成功用例（可构造）', false, '未找到无交叠邻棚落点');
  }

  // ---- 幽灵浮层：拖到半途按 Esc ----
  let bb = await page.locator('.block[data-block-id="' + s01.id + '"]').boundingBox();
  await page.mouse.move(bb.x + 3, bb.y + bb.height / 2);
  await page.mouse.down();
  await page.mouse.move(bb.x + 40, bb.y + bb.height / 2 + 4, { steps: 4 });
  eq('拖拽启动出现浮层', await page.evaluate(() => document.querySelectorAll('.drag-ghost').length), 1);
  await page.keyboard.press('Escape');
  eq('半途 Esc 立即清除幽灵浮层', await ghosts(), 0);
  check('半途 Esc 清除拖动类名', (await page.evaluate((id) => !document.querySelector('.block[data-block-id="' + id + '"]').classList.contains('dragging'), s01.id)));
  eq('半途 Esc 后焦点仍在受控块', await page.evaluate(() => document.activeElement && document.activeElement.dataset.blockId), s01.id);
  await page.mouse.up();
  eq('Esc 后松手无残留', await ghosts(), 0);
  eq('Esc 取消不改变档期', (await blockOf(s01.id)).stageCode, 'S01');
  eq('Esc 后无任何僵死拖动类名', await page.evaluate(() => document.querySelectorAll('.block.dragging').length), 0);

  // ---- 键鼠交替：拖拽中途立刻按方向键 ----
  bb = await page.locator('.block[data-block-id="' + s01.id + '"]').boundingBox();
  await page.mouse.move(bb.x + 3, bb.y + bb.height / 2);
  await page.mouse.down();
  await page.mouse.move(bb.x + 40, bb.y + bb.height / 2 + 4, { steps: 4 });
  eq('键鼠交替前浮层存在', await page.evaluate(() => document.querySelectorAll('.drag-ghost').length), 1);
  await page.keyboard.press('ArrowRight');
  eq('键盘接管瞬间清除浮层与落框', await ghosts(), 0);
  check('键盘微调已生效', (await blockOf(s01.id)).startMin === s01.startMin + 15);
  await page.mouse.up();
  eq('键鼠交替后松手仍无残留', await ghosts(), 0);
  await page.keyboard.press('Control+z');

  // ---- 鼠标拖放：撞档拦截 ----
  const s07 = await findOn('S07');
  bb = await page.locator('.block[data-block-id="' + s01.id + '"]').boundingBox();
  let trackS07 = await page.locator('.track[data-stage="S07"]').boundingBox();
  await page.mouse.move(bb.x + 3, bb.y + bb.height / 2);
  await page.mouse.down();
  await page.mouse.move(bb.x + 40, bb.y + bb.height / 2, { steps: 3 });
  // 落到 S07 档期块中心 → 必然交叠
  await page.mouse.move(trackS07.x + ((s07.startMin + 60 - 480) / 840) * trackS07.width, trackS07.y + trackS07.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(40);
  eq('拖放撞档被拦截（棚归属不变）', (await blockOf(s01.id)).stageCode, 'S01');
  eq('拖放拦截后零幽灵浮层', await ghosts(), 0);
  check('拖放拦截后零撞档', (await dbg()).conflicts === 0);

  // ---- 鼠标拖放：成功跨棚 ----
  bb = await page.locator('.block[data-block-id="' + s01.id + '"]').boundingBox();
  const trackS09 = await page.locator('.track[data-stage="S09"]').boundingBox();
  await page.mouse.move(bb.x + 3, bb.y + bb.height / 2);
  await page.mouse.down();
  await page.mouse.move(bb.x + 40, bb.y + bb.height / 2, { steps: 3 });
  await page.mouse.move(trackS09.x + ((480 - 480) / 840) * trackS09.width, trackS09.y + trackS09.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(50);
  const s01Dropped = await blockOf(s01.id);
  check('拖放成功跨棚落定', s01Dropped.stageCode === 'S09', 'stage=' + s01Dropped.stageCode);
  eq('拖放落定后零幽灵浮层', await ghosts(), 0);
  eq('拖放落定后焦点落受控块', await page.evaluate(() => document.activeElement && document.activeElement.dataset.blockId), s01.id);
  eq('拖放落定后零撞档', (await dbg()).conflicts, 0);

  // ---- 联动互换（Shift+↑/↓）：找一对相邻棚、同棚段交叠的档期块 ----
  const day0 = (await dbg()).blocks.filter((b) => b.day === 0).sort((a, b) => a.stageCode.localeCompare(b.stageCode));
  let swapCase = null;
  for (const a of day0) {
    const idx = stageOrder.indexOf(a.stageCode);
    for (const dir of [-1, 1]) {
      const tgt = stageOrder[idx + dir];
      if (!tgt) continue;
      const over = day0.find((o) => o.id !== a.id && o.stageCode === tgt &&
        o.startMin < a.endMin && a.startMin < o.endMin);
      if (over) { swapCase = { a, over, dir }; break; }
    }
    if (swapCase) break;
  }
  if (swapCase) {
    const { a, over, dir } = swapCase;
    await focusBlock(a.id);
    await page.keyboard.press((dir < 0 ? 'Shift+ArrowUp' : 'Shift+ArrowDown'));
    const aAfter = await blockOf(a.id);
    const overAfter = await blockOf(over.id);
    check('联动互换：A 取得对方棚位', aAfter.stageCode === over.stageCode,
      'want=' + over.stageCode + ' got=' + aAfter.stageCode);
    check('联动互换：对方取得 A 棚位', overAfter.stageCode === a.stageCode);
    eq('联动互换后零撞档', (await dbg()).conflicts, 0);
    eq('联动互换后焦点落 A', await page.evaluate(() => document.activeElement && document.activeElement.dataset.blockId), a.id);
    await page.keyboard.press('Control+z');
    eq('撤销复原联动互换 A', (await blockOf(a.id)).stageCode, a.stageCode);
    eq('撤销复原联动互换 对方', (await blockOf(over.id)).stageCode, over.stageCode);
  } else {
    check('联动互换用例（可构造）', false, '未找到相邻交叠对');
  }

  // ---- 多步撤销 / 重做逐层精准复原 ----
  await focusBlock(s01.id);
  const states = [await canonical()];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('ArrowRight');
    states.push(await canonical());
  }
  // 逐层撤销
  for (let i = 3; i >= 0; i--) {
    await page.keyboard.press('Control+z');
    eq('撤销第 ' + (4 - i) + ' 层精准复原', await canonical(), states[i]);
  }
  eq('全撤后零撞档', (await dbg()).conflicts, 0);
  // 逐层重做
  for (let i = 1; i <= 4; i++) {
    await page.keyboard.press('Control+Shift+z');
    eq('重做第 ' + i + ' 层精准复原', await canonical(), states[i]);
  }
  eq('全重做后零撞档', (await dbg()).conflicts, 0);
  eq('重做耗尽重做栈', (await dbg()).history.redo, 0);

  // ---- 器材抽屉按需异步加载 ----
  const beforeEquip = await page.evaluate(() =>
    performance.getEntriesByType('resource').some((e) => e.name.includes('equipment.js')));
  check('器材套件初始未加载', beforeEquip === false);
  await page.click('[data-act="equip"]');
  await page.waitForSelector('.drawer.show', { timeout: 4000 });
  await page.waitForTimeout(120);
  const equipLoaded = await page.evaluate(() =>
    performance.getEntriesByType('resource').some((e) => e.name.includes('equipment.js')));
  check('点开器材后异步加载 equipment.js', equipLoaded === true);
  check('器材抽屉列出套组', (await page.locator('.spare-cell').count()) >= 3);

  // 抽屉内 UI 级签单：选开放且备品充裕的邻棚落一单
  await page.locator('.drawer [data-close]').click();
  await page.waitForTimeout(80);

  // 由器材抽屉签发一单，验证升版签单闭环
  await page.click('[data-act="equip"]');
  await page.waitForSelector('.drawer.show', { timeout: 4000 });
  await page.locator('.drawer [data-f-stage]').selectOption('S05');
  await page.locator('.drawer [data-sign]').click();
  await page.waitForTimeout(300);
  const signKind = await page.evaluate(() => {
    const el = document.querySelector('.drawer [data-result] .result-line');
    return el ? (el.classList.contains('ok') ? 'ok' : 'bad') : 'none';
  });
  check('UI 级签单闭环成功', signKind === 'ok', 'kind=' + signKind);
  const orderCount = await page.locator('.drawer .order-card').count();
  check('签单后历史单出现', orderCount >= 1, 'orders=' + orderCount);
  await page.locator('.drawer [data-close]').click();

  // 关闭总板 → 回到简表 → 重开，验证可重复挂载无残留
  await page.click('#toggle-board');
  await page.waitForSelector('.notice-item', { timeout: 4000 });
  eq('返回后简表恢复', await page.locator('.notice-item').count(), 12);
  eq('返回后总板卸载', await page.locator('.board').count(), 0);
  eq('返回后无幽灵浮层', await ghosts(), 0);

  await page.click('#toggle-board'); // 重新打开总板
  await page.waitForSelector('.board', { timeout: 6000 });
  await page.waitForTimeout(120);
  eq('重开总板无重复档期块', await page.locator('.block').count(), 12);
  // 切到第 3 天
  await page.locator('#daytabs button[data-day="2"]').click();
  await page.waitForTimeout(80);
  eq('切日后仍当日 12 块', await page.locator('.block').count(), 12);
  const day2Stages = await page.evaluate(() =>
    [...new Set(window.__lotBoard.debug().blocks.filter((b) => b.day === 2).map((b) => b.stageCode))]);
  eq('切日后档期块归属覆盖 12 棚', day2Stages.length, 12);
  // 第三次挂载：验证无重复 DOM
  await page.click('#toggle-board');
  await page.waitForSelector('.notice-item', { timeout: 4000 });
  await page.click('#toggle-board');
  await page.waitForSelector('.board', { timeout: 6000 });
  await page.waitForTimeout(120);
  eq('三次挂载仍为单份 12 块（无重复 DOM）', await page.locator('.block').count(), 12);
  eq('重开后零撞档', (await dbg()).conflicts, 0);
  await page.evaluate(() => window.__lotBoard.unmount());
  eq('卸载总板后无幽灵浮层', await ghosts(), 0);

  check('全程无页面错误', pageErrors.length === 0, pageErrors.join(' | '));

  await browser.close();
}

async function main() {
  const { child } = await startServer();
  let exitCode = 0;
  try {
    await unitTests();
    await httpTests();
    await e2eTests();
  } catch (err) {
    console.error('\nFATAL:', err && err.stack || err);
    failures.push('FATAL: ' + (err && err.message || err));
    exitCode = 1;
  } finally {
    child.kill('SIGTERM');
  }
  console.log('\n----------------------------------------');
  console.log('通过 ' + pass + ' 项，失败 ' + failures.length + ' 项');
  if (failures.length) {
    console.log('失败清单:');
    for (const f of failures) console.log('  - ' + f);
    exitCode = 1;
  }
  process.exitCode = exitCode;
}

main();
