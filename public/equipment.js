// 器材调拨抽屉（按需异步加载）：核对摄影棚放行状态与底线备品，签单后历史单终身锁定。

export function createEquipmentDrawer(cfg) {
  const { root, stages, kits, fmtTime, toast, awaitSync, getState } = cfg;
  const openStages = stages.filter((s) => s.open);

  const scrim = document.createElement('div');
  scrim.className = 'drawer-scrim';
  const drawer = document.createElement('div');
  drawer.className = 'drawer';
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-label', '器材调拨');
  drawer.innerHTML =
    '<header>' +
      '<h3>器材调拨</h3>' +
      '<div class="spacer" style="flex:1"></div>' +
      '<button type="button" class="btn small ghost" data-close>关闭</button>' +
    '</header>' +
    '<div class="body">' +
      '<div>' +
        '<h4 class="section-title">新建调拨单</h4>' +
        '<div class="field"><label>摄影棚</label>' +
          '<select data-f-stage>' +
            stages.map((s) => '<option value="' + s.code + '"' + (s.open ? '' : ' disabled') + '>' +
              s.code + ' · ' + s.name + (s.open ? '' : '（闭闸）') + '</option>').join('') +
          '</select>' +
        '</div>' +
        '<div class="field"><label>时段窗</label>' +
          '<div class="kit-row">' +
            '<select data-f-start style="flex:1">' + timeOptions(fmtTime, 480, 1320) + '</select>' +
            '<select data-f-end style="flex:1">' + timeOptions(fmtTime, 480, 1320) + '</select>' +
          '</div>' +
        '</div>' +
        '<div class="field"><label>器材套单</label>' +
          '<div class="kit-row" data-kits>' +
            kits.map((k) => '<label class="kit-toggle"><input type="checkbox" value="' + k.code + '" checked>' +
              k.label + '</label>').join('') +
          '</div>' +
        '</div>' +
        '<div style="display:flex;gap:8px">' +
          '<button type="button" class="btn primary" data-sign>升版签单</button>' +
          '<button type="button" class="btn" data-preview>核对放行</button>' +
        '</div>' +
        '<div data-result style="margin-top:10px"></div>' +
      '</div>' +
      '<div>' +
        '<h4 class="section-title">棚内备品余量</h4>' +
        '<div class="spares-grid" data-spares></div>' +
      '</div>' +
      '<div>' +
        '<h4 class="section-title">历史调拨单（锁定）</h4>' +
        '<div class="order-list" data-orders><div class="muted">尚无调拨单</div></div>' +
      '</div>' +
    '</div>';

  document.body.appendChild(scrim);
  document.body.appendChild(drawer);

  const fStage = drawer.querySelector('[data-f-stage]');
  const fStart = drawer.querySelector('[data-f-start]');
  const fEnd = drawer.querySelector('[data-f-end]');
  const kitsEl = drawer.querySelector('[data-kits]');
  const resultEl = drawer.querySelector('[data-result]');
  const sparesEl = drawer.querySelector('[data-spares]');
  const ordersEl = drawer.querySelector('[data-orders]');
  const signBtn = drawer.querySelector('[data-sign]');
  const previewBtn = drawer.querySelector('[data-preview]');

  // 默认时段窗跟随当前受控档期
  function syncDefaultWindow() {
    const st = getState();
    const todayBlocks = st.blocks.filter((b) => b.day === st.day);
    const first = todayBlocks[0];
    if (first) {
      fStart.value = String(first.startMin);
      fEnd.value = String(first.endMin);
    }
  }

  function selectedKits() {
    return [...kitsEl.querySelectorAll('input:checked')].map((i) => i.value);
  }

  function payload() {
    return {
      version: getState().serverVersion,
      stageCode: fStage.value,
      kits: selectedKits(),
      day: getState().day,
      startMin: Number(fStart.value),
      endMin: Number(fEnd.value),
    };
  }

  function renderZones() {
    // 从后端拉取最新备品状态，保证升版后可见变化
    fetch('/api/stages').then((r) => r.json()).then((j) => {
      const byCode = new Map(j.stages.map((s) => [s.code, s]));
      const st = getState();
      const cur = byCode.get(fStage.value);
      if (!cur) return;
      sparesEl.innerHTML = kits.map((k) => {
        const v = cur.spares[k.code];
        const low = v <= (cur.floor[k.code] || 0);
        return '<div class="spare-cell' + (low ? ' low' : '') + '">' +
          '<div class="k">' + k.label + '</div>' +
          '<div class="v">' + v + '</div></div>';
      }).join('');
    }).catch(() => {});
  }

  function renderResult(ok, data) {
    if (ok) {
      resultEl.innerHTML = '<div class="result-line ok">✓ 已放行并签出调拨单 ' +
        escapeHtml(data.order.id) + '（版次 ' + data.order.version + '）</div>';
    } else {
      resultEl.innerHTML = '<div class="result-line bad">✕ ' + escapeHtml(data.message || '退单') + '</div>';
    }
  }

  async function onSign() {
    signBtn.disabled = true;
    try {
      await awaitSync(); // 等本地撤销/重做同步完成后，按最新版次签单
      const p = payload();
      if (p.endMin <= p.startMin) {
        renderResult(false, { message: '时段窗非法：结束须晚于开始' });
        return;
      }
      const r = await fetch('/api/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(p),
      });
      const j = await r.json();
      if (j.ok) {
        renderResult(true, j);
        toast('调拨单 ' + j.order.id + ' 已签出', 'ok');
        await loadOrders();
        renderZones();
      } else {
        renderResult(false, j);
        toast(j.message || '调拨被驳回', 'bad');
      }
    } catch (err) {
      renderResult(false, { message: String(err.message || err) });
    } finally {
      signBtn.disabled = false;
    }
  }

  async function onPreview() {
    try {
      const p = payload();
      const r = await fetch('/api/dispatch/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(p),
      });
      const j = await r.json();
      if (j.ok) {
        renderResult(true, { order: { id: '预览放行', version: j.version } });
        const adj = (j.adjacent || []).join('、') || '无';
        resultEl.innerHTML = '<div class="result-line ok">✓ 可放行（版次 ' + j.version + '）· 相邻棚 ' + escapeHtml(adj) + '</div>';
      } else {
        renderResult(false, j);
      }
      renderZones();
    } catch (err) {
      renderResult(false, { message: String(err.message || err) });
    }
  }

  async function loadOrders() {
    try {
      const r = await fetch('/api/dispatch');
      const j = await r.json();
      const orders = j.orders || [];
      if (!orders.length) { ordersEl.innerHTML = '<div class="muted">尚无调拨单</div>'; return; }
      ordersEl.innerHTML = orders.slice().reverse().map((o) =>
        '<div class="order-card">' +
          '<div class="oc-top"><span class="oc-id">' + o.id + '</span>' +
            '<span class="oc-lock">🔒 终身锁定</span></div>' +
          '<div class="oc-meta">' + o.stageCode + ' · 版次 ' + o.version + ' · ' +
            fmtTime(o.startMin) + '–' + fmtTime(o.endMin) + ' · ' + o.kits.join('/') + '</div>' +
          '<div class="oc-meta">digest ' + o.versionDigest.slice(0, 16) + '…</div>' +
        '</div>').join('');
    } catch { /* 忽略 */ }
  }

  function open() {
    syncDefaultWindow();
    scrim.classList.add('show');
    drawer.classList.add('show');
    renderZones();
    loadOrders();
    fStage.focus();
  }

  function close() {
    scrim.classList.remove('show');
    drawer.classList.remove('show');
  }

  scrim.addEventListener('click', close);
  drawer.querySelector('[data-close]').addEventListener('click', close);
  fStage.addEventListener('change', renderZones);
  signBtn.addEventListener('click', onSign);
  previewBtn.addEventListener('click', onPreview);

  function onKey(e) {
    if (e.key === 'Escape' && drawer.classList.contains('show')) {
      e.preventDefault();
      close();
    }
  }
  document.addEventListener('keydown', onKey);

  return {
    open,
    close,
    destroy() {
      document.removeEventListener('keydown', onKey);
      scrim.remove();
      drawer.remove();
    },
  };
}

function timeOptions(fmtTime, from, to) {
  let html = '';
  for (let m = from; m <= to; m += 15) {
    html += '<option value="' + m + '">' + fmtTime(m) + '</option>';
  }
  return html;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
