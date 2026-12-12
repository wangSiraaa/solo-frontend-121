// 排班总板（按需异步加载的重模块）：跨棚鼠标拖放 + 纯键盘微调 + 多步撤销重做。
// 关键红线：
//  1) 任何落定（鼠标或键盘）都先做同棚交叠检测，绝不放行撞档；
//  2) 拖拽浮层 / 落框只在单一收尾函数里清除，指针取消、Esc、失焦、键鼠切换都走同一路径；
//  3) 撤销重做使用不可变快照栈，逐层原子复原各棚归属与冲突态；
//  4) 移动 / 回退落定后，焦点稳落受控档期块。
import {
  findConflicts, conflictsWith, clampStart, snapMinute, fmtTime, blockDuration,
} from './schedule.js';
import {
  SnapshotHistory, blockMapFromList, listFromMap, withBlock, sameBlocks,
} from './history.js';

const DRAG_THRESHOLD = 6;

export async function mountBoard(opts) {
  const { viewEl, initialDay = 0, onDayChange, onClose, toast } = opts;

  const res = await fetch('/api/lot', { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('总板数据载入失败 HTTP ' + res.status);
  const data = await res.json();

  const dayStart = data.dayStart;
  const dayEnd = data.dayEnd;
  const step = data.step;
  const days = data.days;
  const stages = data.stages;
  const stageByCode = new Map(stages.map((s) => [s.code, s]));
  const prodById = new Map(data.productions.map((p) => [p.id, p]));
  const stageIndex = new Map(stages.map((s, i) => [s.code, i]));

  let day = initialDay;
  let destroyed = false;

  const history = new SnapshotHistory(blockMapFromList(data.blocks), data.version, data.maxHistory);
  let serverVersion = data.version;
  let syncChain = Promise.resolve();
  let pendingFocusId = null;

  // ---------- DOM 骨架 ----------
  viewEl.innerHTML =
    '<div class="board-wrap">' +
      '<div class="board-toolbar">' +
        '<div class="tool">' +
          '<button type="button" class="btn small" data-act="undo" title="撤销 (Ctrl/Cmd+Z)">↶ 撤销</button>' +
          '<button type="button" class="btn small" data-act="redo" title="重做 (Ctrl/Cmd+Shift+Z)">↷ 重做</button>' +
        '</div>' +
        '<button type="button" class="btn small" data-act="equip">器材调拨</button>' +
        '<div class="spacer"></div>' +
        '<div class="status">' +
          '<span>版次 <b data-stat="version">-</b></span>' +
          '<span>可撤销 <b data-stat="undo">0</b></span>' +
          '<span>可重做 <b data-stat="redo">0</b></span>' +
          '<span>撞档 <b data-stat="conflicts">0</b></span>' +
        '</div>' +
      '</div>' +
      '<div class="hint" style="padding:0 2px 10px">' +
        '拖拽跨棚挪期 · <kbd>←</kbd><kbd>→</kbd> 平移 <kbd>↑</kbd><kbd>↓</kbd> 换棚 · ' +
        '<kbd>Shift</kbd>+<kbd>↑</kbd><kbd>↓</kbd> 联动互换 · <kbd>Esc</kbd> 取消拖拽 · ' +
        '<kbd>Ctrl/⌘</kbd>+<kbd>Z</kbd> 撤销' +
      '</div>' +
      '<div class="board"><div class="board-scroll"><div class="grid">' +
        '<div class="grid-head"><div class="stage-head">摄影棚</div><div class="axis" data-axis></div></div>' +
        '<div class="rows" data-rows></div>' +
      '</div></div></div>' +
    '</div>';

  const root = viewEl;
  const axisEl = root.querySelector('[data-axis]');
  const rowsEl = root.querySelector('[data-rows]');
  const undoBtn = root.querySelector('[data-act="undo"]');
  const redoBtn = root.querySelector('[data-act="redo"]');
  const equipBtn = root.querySelector('[data-act="equip"]');
  const statVersion = root.querySelector('[data-stat="version"]');
  const statUndo = root.querySelector('[data-stat="undo"]');
  const statRedo = root.querySelector('[data-stat="redo"]');
  const statConflicts = root.querySelector('[data-stat="conflicts"]');

  // 时间轴刻度（每 2 小时一条）
  const totalMin = dayEnd - dayStart;
  let axisHtml = '';
  for (let m = dayStart; m <= dayEnd; m += 120) {
    const pct = ((m - dayStart) / totalMin) * 100;
    axisHtml += '<div class="tick" style="left:' + pct + '%"><span>' + fmtTime(m) + '</span></div>';
  }
  axisEl.innerHTML = axisHtml;

  // 行（每棚一条轨道）
  const tracks = new Map(); // stageCode -> { trackEl, labelEl, rowEl }
  let rowsHtml = '';
  for (const s of stages) {
    let hourlines = '';
    for (let m = dayStart + 60; m < dayEnd; m += 60) {
      const pct = ((m - dayStart) / totalMin) * 100;
      hourlines += '<div class="hourline" style="left:' + pct + '%"></div>';
    }
    rowsHtml +=
      '<div class="stage-row' + (s.open ? '' : ' closed') + '" data-stage-row="' + s.code + '">' +
        '<div class="stage-label">' +
          '<span class="code">' + s.code + ' · ' + (s.open ? '开放' : '闭闸') + '</span>' +
          '<span class="name">' + escapeHtml(s.name) + '</span>' +
        '</div>' +
        '<div class="track" data-stage="' + s.code + '">' + hourlines + '</div>' +
      '</div>';
  }
  rowsEl.innerHTML = rowsHtml;
  for (const s of stages) {
    const rowEl = rowsEl.querySelector('[data-stage-row="' + s.code + '"]');
    tracks.set(s.code, {
      rowEl,
      trackEl: rowEl.querySelector('.track'),
      labelEl: rowEl.querySelector('.stage-label'),
    });
  }

  // ---------- 档期块渲染 ----------
  const els = new Map(); // blockId -> button
  let dayBlocks = [];

  function createBlockEl(b) {
    const prod = prodById.get(b.productionId);
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'block';
    el.dataset.blockId = b.id;
    el.style.backgroundColor = prod ? prod.color : '#3a5a8c';
    el.innerHTML =
      '<span class="b-title"></span><span class="b-time"></span>';
    el.setAttribute('aria-label', '档期块');
    el.addEventListener('pointerdown', onPointerDown);
    els.set(b.id, el);
    return el;
  }

  function paintBlock(b) {
    const el = els.get(b.id);
    if (!el) return;
    const prod = prodById.get(b.productionId);
    el.querySelector('.b-title').textContent = prod ? prod.name : b.productionId;
    el.querySelector('.b-time').textContent = fmtTime(b.startMin) + '–' + fmtTime(b.endMin);
    el.style.backgroundColor = prod ? prod.color : '#3a5a8c';
    el.setAttribute('aria-label', (prod ? prod.name : b.productionId) + ' ' + b.stageCode + ' ' +
      fmtTime(b.startMin) + '到' + fmtTime(b.endMin));
  }

  function positionBlock(b) {
    const el = els.get(b.id);
    const t = tracks.get(b.stageCode);
    if (!el || !t) return;
    if (el.parentElement !== t.trackEl) t.trackEl.appendChild(el);
    const left = ((b.startMin - dayStart) / totalMin) * 100;
    const width = ((b.endMin - b.startMin) / totalMin) * 100;
    el.style.left = left + '%';
    el.style.width = width + '%';
    el.dataset.stage = b.stageCode;
  }

  function currentDayList() {
    return listFromMap(history.blocks).filter((b) => b.day === day);
  }

  function renderDay() {
    // 清空所有轨道中的档期块，重建当前日
    for (const { trackEl } of tracks.values()) {
      trackEl.querySelectorAll('.block').forEach((e) => e.remove());
    }
    els.clear();
    dayBlocks = currentDayList();
    for (const b of dayBlocks) {
      const el = createBlockEl(b);
      paintBlock(b);
      tracks.get(b.stageCode).trackEl.appendChild(el);
      positionBlock(b);
    }
    updateStats();
  }

  function applyLayout(focusId) {
    // 不重建元素：保持焦点与 DOM 稳定，仅重定位 / 必要时换轨。
    const list = currentDayList();
    dayBlocks = list;
    const present = new Set(list.map((b) => b.id));
    for (const [id, el] of [...els]) {
      if (!present.has(id)) { el.remove(); els.delete(id); }
    }
    for (const b of list) {
      let el = els.get(b.id);
      if (!el) { el = createBlockEl(b); }
      paintBlock(b);
      positionBlock(b);
    }
    if (focusId) {
      const el = els.get(focusId);
      if (el) el.focus({ preventScroll: false });
    }
    updateStats();
  }

  function updateStats() {
    const d = history.depth();
    statVersion.textContent = String(serverVersion);
    statUndo.textContent = String(d.undo);
    statRedo.textContent = String(d.redo);
    statConflicts.textContent = String(findConflicts(listFromMap(history.blocks)).length);
    undoBtn.disabled = !history.canUndo;
    redoBtn.disabled = !history.canRedo;
  }

  // ---------- 落定与同步 ----------
  function commitMap(nextMap, focusId) {
    if (sameBlocks(history.blocks, nextMap)) {
      if (focusId) focusBlockById(focusId);
      return false;
    }
    history.commit(nextMap, serverVersion);
    pendingFocusId = focusId || null;
    applyLayout(focusId);
    queueSync(listFromMap(nextMap));
    return true;
  }

  function queueSync(blocks) {
    const snapshot = blocks.map((b) => ({ ...b }));
    syncChain = syncChain.then(async () => {
      if (destroyed) return;
      try {
        const r = await fetch('/api/versions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ blocks: snapshot }),
        });
        if (r.ok) {
          const j = await r.json();
          serverVersion = j.version;
          history.retagCurrentVersion(serverVersion);
          if (!destroyed) updateStats();
        }
      } catch { /* 本地看板不受后端短暂故障影响 */ }
    }).catch(() => {});
  }

  function moveBlock(id, patch) {
    const cur = history.blocks.get(id);
    if (!cur) return false;
    const next = { ...cur, ...patch };
    if (conflictsWith(listFromMap(history.blocks), next)) {
      flagConflict(id);
      toast('该棚此时段已有剧组，撞档已拦截', 'bad');
      return false;
    }
    if (next.startMin < dayStart || next.endMin > dayEnd || next.startMin >= next.endMin) {
      toast('已到当日通告边界', 'bad');
      return false;
    }
    return commitMap(withBlock(history.blocks, next), id);
  }

  function swapBlocks(idA, idB) {
    const a = history.blocks.get(idA);
    const b = history.blocks.get(idB);
    if (!a || !b) return false;
    // 整体互换：各取对方的棚与时段，天然无交叠，但需再校验第三方。
    const nextA = { ...a, stageCode: b.stageCode, startMin: b.startMin, endMin: b.endMin };
    const nextB = { ...b, stageCode: a.stageCode, startMin: a.startMin, endMin: a.endMin };
    let map = withBlock(history.blocks, nextA);
    map = withBlock(map, nextB);
    const conflicts = findConflicts(listFromMap(map));
    if (conflicts.length) {
      flagConflict(idA);
      toast('联动互换会引发撞档，已拦截', 'bad');
      return false;
    }
    return commitMap(map, idA);
  }

  function undo() {
    cancelDrag();
    const prev = history.undo();
    if (!prev) return;
    pendingFocusId = lastFocusedId;
    applyLayout(pendingFocusId);
    queueSync(listFromMap(prev.blocks));
  }

  function redo() {
    cancelDrag();
    const next = history.redo();
    if (!next) return;
    pendingFocusId = lastFocusedId;
    applyLayout(pendingFocusId);
    queueSync(listFromMap(next.blocks));
  }

  let lastFocusedId = null;

  function flagConflict(id) {
    const el = els.get(id);
    if (!el) return;
    el.classList.remove('invalid');
    // 强制回流以重启动画
    void el.offsetWidth;
    el.classList.add('invalid');
    clearTimeout(el.__invalidT);
    el.__invalidT = setTimeout(() => el.classList.remove('invalid'), 340);
    el.focus({ preventScroll: false });
  }

  function focusBlockById(id) {
    const el = els.get(id);
    if (el) el.focus({ preventScroll: false });
  }

  function pulse(id) {
    const el = els.get(id);
    if (!el) return;
    el.classList.add('pulse');
    clearTimeout(el.__pulseT);
    el.__pulseT = setTimeout(() => el.classList.remove('pulse'), 600);
  }

  // ---------- 键盘 ----------
  function onBoardKeyDown(e) {
    const focusedEl = document.activeElement && document.activeElement.closest
      ? document.activeElement.closest('.block') : null;

    if (dragState) {
      if (e.key === 'Escape') { e.preventDefault(); cancelDrag(); return; }
      if (e.key.startsWith('Arrow')) {
        // 键鼠交替：先干净收掉拖拽，再按键盘动作处理。
        e.preventDefault();
        cancelDrag();
      }
    }

    if (!focusedEl) return;
    const id = focusedEl.dataset.blockId;
    const b = history.blocks.get(id);
    if (!b) return;

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const dir = e.key === 'ArrowRight' ? 1 : -1;
      const duration = blockDuration(b);
      const raw = b.startMin + dir * step;
      const start = clampStart(raw, duration, dayStart, dayEnd);
      if (start === b.startMin) { toast('已到当日通告边界', 'bad'); return; }
      moveBlock(id, { startMin: start, endMin: start + duration });
      return;
    }

    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const dir = e.key === 'ArrowUp' ? -1 : 1;
      const idx = stageIndex.get(b.stageCode);
      const nIdx = idx + dir;
      if (nIdx < 0 || nIdx >= stages.length) { toast('已到摄影棚边界', 'bad'); return; }
      const targetStage = stages[nIdx].code;

      if (e.shiftKey) {
        // 联动互换：找到目标棚与当前时段交叠的档期块，整体对调。
        const overl = listFromMap(history.blocks).find((o) =>
          o.id !== id && o.day === b.day && o.stageCode === targetStage &&
          o.startMin < b.endMin && b.startMin < o.endMin);
        if (overl) { swapBlocks(id, overl.id); return; }
      }
      const duration = blockDuration(b);
      moveBlock(id, { stageCode: targetStage, startMin: b.startMin, endMin: b.startMin + duration });
      return;
    }
  }

  // ---------- 拖拽 ----------
  let dragState = null;

  function onPointerDown(e) {
    if (e.button !== 0) return;
    if (dragState) return;
    const el = e.currentTarget;
    const id = el.dataset.blockId;
    const b = history.blocks.get(id);
    if (!b) return;

    // 让键盘能立即接管同一次交互
    el.focus({ preventScroll: false });
    lastFocusedId = id;

    const rect = el.getBoundingClientRect();
    dragState = {
      id, pointerId: e.pointerId,
      startX: e.clientX, startY: e.clientY,
      started: false,
      originStage: b.stageCode,
      originStart: b.startMin,
      duration: blockDuration(b),
      el,
      ghostEl: null,
      frameEl: null,
      frameTrack: null,
      grabOffsetMin: ((e.clientX - rect.left) / rect.width) * totalMin,
      lastTarget: null,
      pointerMove: onPointerMove,
      pointerUp: onPointerUp,
      pointerCancel: onPointerCancel,
      windowBlur: onWindowBlur,
    };
    window.addEventListener('pointermove', dragState.pointerMove, true);
    window.addEventListener('pointerup', dragState.pointerUp, true);
    window.addEventListener('pointercancel', dragState.pointerCancel, true);
    window.addEventListener('blur', dragState.windowBlur);
    e.preventDefault();
  }

  function startVisualDrag() {
    if (!dragState || dragState.started) return;
    dragState.started = true;
    const el = dragState.el;
    el.classList.add('dragging');

    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    const b = history.blocks.get(dragState.id);
    const prod = prodById.get(b.productionId);
    ghost.innerHTML = '<div class="g-title"></div><div class="g-time"></div>';
    ghost.querySelector('.g-title').textContent = prod ? prod.name : b.productionId;
    ghost.querySelector('.g-time').textContent = fmtTime(b.startMin) + '–' + fmtTime(b.endMin);
    ghost.style.left = dragState.startX + 'px';
    ghost.style.top = dragState.startY + 'px';
    document.body.appendChild(ghost);
    dragState.ghostEl = ghost;

    const frame = document.createElement('div');
    frame.className = 'drop-frame';
    dragState.frameEl = frame;
  }

  function trackAtPoint(x, y) {
    for (const [, t] of tracks) {
      const r = t.trackEl.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return { track: t, rect: r };
      }
    }
    return null;
  }

  function onPointerMove(e) {
    const ds = dragState;
    if (!ds || e.pointerId !== ds.pointerId) return;
    if (!ds.started) {
      const dx = e.clientX - ds.startX;
      const dy = e.clientY - ds.startY;
      if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;
      startVisualDrag();
    }
    if (ds.ghostEl) {
      ds.ghostEl.style.left = e.clientX + 'px';
      ds.ghostEl.style.top = e.clientY + 'px';
    }

    const hit = trackAtPoint(e.clientX, e.clientY);
    if (!hit) {
      // 指针移出所有轨道：清空落点，避免松手时误提交旧目标。
      ds.lastTarget = null;
      if (ds.frameEl && ds.frameEl.parentElement) ds.frameEl.parentElement.removeChild(ds.frameEl);
      ds.frameTrack = null;
      return;
    }
    const stageCode = hit.track.trackEl.dataset.stage;
    const offsetMin = ((e.clientX - hit.rect.left) / hit.rect.width) * totalMin;
    let start = snapMinute(dayStart + offsetMin - ds.grabOffsetMin, dayStart, step);
    start = clampStart(start, ds.duration, dayStart, dayEnd);

    const candidate = {
      id: ds.id, stageCode, day, startMin: start, endMin: start + ds.duration,
    };
    const conflict = conflictsWith(listFromMap(history.blocks), candidate);
    ds.lastTarget = { stageCode, startMin: start, endMin: start + ds.duration, conflict: !!conflict };

    // 落框：统一挂到目标轨道，位置随光标。
    const frame = ds.frameEl;
    if (frame) {
      if (ds.frameTrack !== hit.track.trackEl) {
        if (frame.parentElement) frame.parentElement.removeChild(frame);
        hit.track.trackEl.appendChild(frame);
        ds.frameTrack = hit.track.trackEl;
      }
      frame.style.left = (((start - dayStart) / totalMin) * 100) + '%';
      frame.style.width = ((ds.duration / totalMin) * 100) + '%';
      frame.classList.toggle('bad', !!conflict);
    }
  }

  function onPointerUp(e) {
    const ds = dragState;
    if (!ds || e.pointerId !== ds.pointerId) return;
    if (ds.started && ds.lastTarget && !ds.lastTarget.conflict) {
      const t = ds.lastTarget;
      if (t.stageCode !== ds.originStage || t.startMin !== ds.originStart) {
        const id = ds.id;
        const patch = { stageCode: t.stageCode, startMin: t.startMin, endMin: t.endMin };
        // 先干净收尾再落定，确保不残留浮层。
        cancelDrag();
        moveBlock(id, patch);
        pulse(id);
        return;
      }
    } else if (ds.started && ds.lastTarget && ds.lastTarget.conflict) {
      toast('该棚此时段已有剧组，撞档已拦截', 'bad');
    }
    const id = ds.id;
    cancelDrag();
    focusBlockById(id);
  }

  function onPointerCancel(e) {
    const ds = dragState;
    if (!ds || e.pointerId !== ds.pointerId) return;
    const id = ds.id;
    cancelDrag();
    focusBlockById(id);
  }

  function onWindowBlur() {
    cancelDrag();
  }

  // 唯一收尾路径：移除浮层、落框、监听与类名，绝不残留幽灵层或僵死高亮。
  function cancelDrag() {
    const ds = dragState;
    if (!ds) return;
    dragState = null;
    window.removeEventListener('pointermove', ds.pointerMove, true);
    window.removeEventListener('pointerup', ds.pointerUp, true);
    window.removeEventListener('pointercancel', ds.pointerCancel, true);
    window.removeEventListener('blur', ds.windowBlur);
    if (ds.ghostEl && ds.ghostEl.parentElement) ds.ghostEl.parentElement.removeChild(ds.ghostEl);
    if (ds.frameEl && ds.frameEl.parentElement) ds.frameEl.parentElement.removeChild(ds.frameEl);
    ds.ghostEl = null;
    ds.frameEl = null;
    ds.frameTrack = null;
    if (ds.el) ds.el.classList.remove('dragging');
  }

  // ---------- 事件绑定 ----------
  function onDocKeyDown(e) {
    if (e.defaultPrevented) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); }
  }

  function onFocusIn(e) {
    const el = e.target && e.target.closest ? e.target.closest('.block') : null;
    if (el) lastFocusedId = el.dataset.blockId;
  }

  root.addEventListener('keydown', onBoardKeyDown);
  document.addEventListener('keydown', onDocKeyDown);
  root.addEventListener('focusin', onFocusIn);

  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);
  equipBtn.addEventListener('click', () => openEquipment());

  let equipment = null;
  async function openEquipment() {
    try {
      const mod = await import('./equipment.js');
      if (!equipment) {
        equipment = mod.createEquipmentDrawer({
          root,
          stages,
          kits: data.kits,
          dayStart,
          dayEnd,
          fmtTime,
          toast,
          awaitSync: () => syncChain,
          getState: () => ({
            day,
            blocks: listFromMap(history.blocks),
            serverVersion,
            versionDigestOf: null,
          }),
        });
      }
      equipment.open();
    } catch (err) {
      toast('器材调拨模块载入失败：' + String(err.message || err), 'bad');
    }
  }

  // ---------- 生命周期 ----------
  function setDay(d) {
    if (d === day) return;
    cancelDrag();
    day = d;
    pendingFocusId = null;
    renderDay();
    if (typeof onDayChange === 'function') onDayChange(d);
  }

  function unmount() {
    destroyed = true;
    cancelDrag();
    root.removeEventListener('keydown', onBoardKeyDown);
    document.removeEventListener('keydown', onDocKeyDown);
    root.removeEventListener('focusin', onFocusIn);
    undoBtn.removeEventListener('click', undo);
    redoBtn.removeEventListener('click', redo);
    if (equipment) equipment.destroy();
    // 兜底：清掉任何可能的残留浮层节点
    document.querySelectorAll('.drag-ghost, .drop-frame').forEach((n) => n.remove());
    if (typeof onClose === 'function') onClose();
  }

  renderDay();
  updateStats();

  const api = {
    unmount,
    setDay,
    undo,
    redo,
    get day() { return day; },
    debug() {
      return {
        day,
        version: serverVersion,
        history: history.depth(),
        conflicts: findConflicts(listFromMap(history.blocks)).length,
        blocks: listFromMap(history.blocks).map((b) => ({ ...b })),
        dragging: !!dragState,
      };
    },
  };
  if (typeof window !== 'undefined') window.__lotBoard = api;
  return api;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
