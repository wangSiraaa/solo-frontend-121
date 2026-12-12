// 首屏引导：仅负责拉取当日通告简表 + 切日。拖拽/撤销/器材等重模块全部按需异步加载。
import { renderSummary } from './summary.js';

const state = { day: 0, days: 5, board: null, boardLoading: false };

const viewEl = document.getElementById('view');
const daytabsEl = document.getElementById('daytabs');
const toggleBtn = document.getElementById('toggle-board');

function buildDayTabs() {
  daytabsEl.innerHTML = '';
  for (let d = 0; d < state.days; d++) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = '第 ' + (d + 1) + ' 天';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(d === state.day));
    b.dataset.day = String(d);
    b.addEventListener('click', () => selectDay(d));
    daytabsEl.appendChild(b);
  }
}

async function selectDay(d) {
  state.day = d;
  daytabsEl.querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-selected', String(Number(b.dataset.day) === d));
  });
  if (state.board) {
    state.board.setDay(d);
    return;
  }
  await loadSummary(d);
}

async function loadSummary(day) {
  try {
    const res = await fetch('/api/summary?day=' + day, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    state.days = data.days || state.days;
    if (daytabsEl.childElementCount !== state.days) buildDayTabs();
    renderSummary(viewEl, data, { onOpenBoard: openBoard });
  } catch (err) {
    viewEl.innerHTML = '<div class="summary"><div class="empty">通告载入失败：' + String(err.message || err) + '</div></div>';
  }
}

// 按需拆包：仅在用户点开总板时才异步拉取拖拽与撤销套件。
async function loadBoardModule() {
  const mod = await import('./board.js');
  return mod;
}

async function openBoard() {
  if (state.boardLoading) return;
  state.boardLoading = true;
  toggleBtn.disabled = true;
  toggleBtn.textContent = '载入总板…';
  try {
    const mod = await loadBoardModule();
    state.board = await mod.mountBoard({
      viewEl,
      initialDay: state.day,
      onDayChange: (d) => {
        state.day = d;
        daytabsEl.querySelectorAll('button').forEach((b) => {
          b.setAttribute('aria-selected', String(Number(b.dataset.day) === d));
        });
      },
      onClose: () => {
        state.board = null;
        toggleBtn.disabled = false;
        toggleBtn.textContent = '打开排班总板';
        loadSummary(state.day);
      },
      toast: toast,
    });
    toggleBtn.disabled = false;
    toggleBtn.textContent = '返回通告简表';
  } catch (err) {
    state.boardLoading = false;
    toggleBtn.disabled = false;
    toggleBtn.textContent = '打开排班总板';
    toast('总板载入失败：' + String(err.message || err), 'bad');
  }
  state.boardLoading = false;
}

export function toast(msg, kind, ttl) {
  const host = document.getElementById('toast-host');
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = msg;
  host.appendChild(el);
  const life = ttl || 2200;
  setTimeout(() => {
    el.style.transition = 'opacity .2s ease, transform .2s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 220);
  }, life);
}

toggleBtn.addEventListener('click', () => {
  if (state.board) state.board.unmount();
  else openBoard();
});

buildDayTabs();
loadSummary(state.day);
