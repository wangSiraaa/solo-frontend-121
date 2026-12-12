// 当日通告简表：冷开首页仅此一屏，不牵入任何拖拽 / 撤销逻辑。
export function fmtTime(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

export function renderSummary(viewEl, data, opts) {
  const openBtn = opts && opts.onOpenBoard ? opts.onOpenBoard : null;
  const items = data.items || [];
  const rows = items.length
    ? items.map((it) => {
        return (
          '<li class="notice-item">' +
            '<span class="stage">' + it.stageCode + '</span>' +
            '<span class="prod"><span class="dot" style="background:' + it.color + ';color:' + it.color + '"></span>' +
              escape(it.productionName) + '</span>' +
            '<span class="time">' + fmtTime(it.startMin) + ' – ' + fmtTime(it.endMin) + '</span>' +
            '<span class="dur">' + (it.endMin - it.startMin) + ' 分钟</span>' +
          '</li>'
        );
      }).join('')
    : '<li class="empty">当日暂无通告</li>';

  viewEl.innerHTML =
    '<section id="summary" class="summary" aria-label="当日通告简表">' +
      '<div class="hero">' +
        '<div>' +
          '<h2>第 ' + (data.day + 1) + ' 天 · 当日通告</h2>' +
          '<div class="meta">共 <b>' + (data.blockCount || 0) + '</b> 支剧组在 ' + (data.stageCount || 0) + ' 座摄影棚排期</div>' +
        '</div>' +
        '<div style="display:flex;gap:8px;align-items:flex-end">' +
          '<div class="hint">点击右上「打开排班总板」进入跨棚拖放与调整</div>' +
        '</div>' +
      '</div>' +
      '<ul class="notice-list">' + rows + '</ul>' +
    '</section>';

  if (openBtn) {
    // 简表内不重复渲染按钮，交互统一走顶栏
  }
}

function escape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
