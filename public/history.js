// 全盘不可变快照栈（结构共享）。
// 每次落定保存整张排班的不可变副本；未改动的档期块对象被复用，仅浅拷 Map，
// 因此历史拉深后内存仍轻薄，同时任意步数回退都是原子替换，根除连锁状态走偏。
// 快照本身绝不被原地修改；blocks 为冻结对象，Map 仅作只读索引使用。

function freezeBlock(b) {
  return Object.freeze({
    id: b.id,
    productionId: b.productionId,
    stageCode: b.stageCode,
    day: b.day,
    startMin: b.startMin,
    endMin: b.endMin,
  });
}

export function blockMapFromList(list) {
  const map = new Map();
  for (const b of list) map.set(b.id, freezeBlock(b));
  return map;
}

export function listFromMap(map) {
  return [...map.values()];
}

// 单块替换：新 Map 浅拷，仅目标块新建冻结对象，其余引用复用。
export function withBlock(map, next) {
  if (!map.has(next.id)) return map;
  const copy = new Map(map);
  copy.set(next.id, freezeBlock(next));
  return copy;
}

export function sameBlocks(a, b) {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [id, blk] of a) {
    const other = b.get(id);
    if (!other) return false;
    if (
      other.productionId !== blk.productionId ||
      other.stageCode !== blk.stageCode ||
      other.day !== blk.day ||
      other.startMin !== blk.startMin ||
      other.endMin !== blk.endMin
    ) return false;
  }
  return true;
}

export class SnapshotHistory {
  constructor(initialMap, initialVersion, limit) {
    this.limit = limit || 120;
    this.current = { blocks: initialMap, version: initialVersion };
    this.undoStack = [];
    this.redoStack = [];
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  get blocks() { return this.current.blocks; }
  get version() { return this.current.version; }

  // 落定新状态：当前态压入撤销栈，清空重做栈。
  commit(nextBlocks, nextVersion) {
    if (sameBlocks(this.current.blocks, nextBlocks) && this.current.version === nextVersion) {
      return false;
    }
    this.undoStack.push(this.current);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.current = { blocks: nextBlocks, version: nextVersion };
    this.redoStack.length = 0;
    return true;
  }

  // 撤销：当前态压入重做栈，弹出上一态作为当前态。
  undo() {
    if (!this.undoStack.length) return null;
    const prev = this.undoStack.pop();
    this.redoStack.push(this.current);
    this.current = prev;
    return this.current;
  }

  redo() {
    if (!this.redoStack.length) return null;
    const next = this.redoStack.pop();
    this.undoStack.push(this.current);
    this.current = next;
    return this.current;
  }

  // 只替换当前态的版次号（例如后台确认了落版号），不改动历史层次。
  retagCurrentVersion(version) {
    this.current = { blocks: this.current.blocks, version };
  }

  depth() {
    return { undo: this.undoStack.length, redo: this.redoStack.length };
  }
}
