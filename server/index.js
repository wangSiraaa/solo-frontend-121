// 本地 HTTP 服务：静态前端 + 排班/调拨 API。无外部依赖、无构建步骤。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createLot, findConflicts, validateBlockShape, digestBlocks, DAY_START, DAY_END,
  DAYS, STEP, MAX_HISTORY, KITS,
} from './data.js';
import { signDispatch, evaluateDispatch } from './dispatch.js';

const ROOT = normalize(join(fileURLToPath(new URL('.', import.meta.url)), '..', 'public'));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const lot = createLot();
const stageCodes = new Set(lot.stages.map((s) => s.code));
const prodCodes = new Map(lot.productions.map((p) => [p.id, p]));

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function publicStage(s) {
  return {
    code: s.code, name: s.name, open: s.open, closedReason: s.closedReason,
    adjacent: s.adjacent, spares: { ...s.spares }, floor: { ...s.floor },
  };
}

function summary(day) {
  const d = Number.isInteger(day) ? day : 0;
  const todays = lot.latestVersion().blocks
    .filter((b) => b.day === d)
    .sort((a, b) => a.startMin - b.startMin || a.stageCode.localeCompare(b.stageCode));
  return {
    day: d,
    days: DAYS,
    dayStart: DAY_START,
    dayEnd: DAY_END,
    step: STEP,
    stageCount: lot.stages.length,
    blockCount: todays.length,
    items: todays.map((b) => ({
      id: b.id,
      stageCode: b.stageCode,
      productionId: b.productionId,
      productionName: prodCodes.get(b.productionId)?.name || b.productionId,
      color: prodCodes.get(b.productionId)?.color || '#888',
      startMin: b.startMin,
      endMin: b.endMin,
    })),
  };
}

function fullBoard() {
  const blocks = lot.latestVersion().blocks;
  return {
    stages: lot.stages.map(publicStage),
    productions: lot.productions,
    kits: KITS,
    dayStart: DAY_START,
    dayEnd: DAY_END,
    days: DAYS,
    step: STEP,
    maxHistory: MAX_HISTORY,
    version: lot.latestVersion().version,
    blocks: blocks.map((b) => ({ ...b })),
  };
}

function dispatchView(o) {
  return {
    id: o.id, version: o.version, versionDigest: o.versionDigest, stageCode: o.stageCode,
    kits: [...o.kits], day: o.day, startMin: o.startMin, endMin: o.endMin,
    status: o.status, signedAt: o.signedAt, immutable: o.immutable,
  };
}

const routes = {
  'GET /api/health': ({ res }) => send(res, 200, { ok: true, versions: lot.versions.length }),

  'GET /api/summary': ({ res, url }) => {
    const day = Number(url.searchParams.get('day'));
    send(res, 200, summary(Number.isInteger(day) ? day : 0));
  },

  'GET /api/lot': ({ res }) => send(res, 200, fullBoard()),

  'GET /api/stages': ({ res }) => send(res, 200, { stages: lot.stages.map(publicStage), kits: KITS }),

  // 版本落定：前端本地撤销/重做后提交整版排班，后端校验无撞档方可入版本库。
  'POST /api/versions': ({ res, body }) => {
    const blocks = body?.blocks;
    const baseVersion = body?.baseVersion;
    const err = validateBlockShape(blocks, stageCodes);
    if (err) return send(res, 400, { ok: false, reason: 'BAD_BLOCKS', message: err });
    const latest = lot.latestVersion();
    if (baseVersion !== undefined && baseVersion !== latest.version) {
      return send(res, 409, {
        ok: false, reason: 'STALE_BASE', message: '所基于的版次已过期', currentVersion: latest.version,
      });
    }
    const conflicts = findConflicts(blocks);
    if (conflicts.length) {
      return send(res, 409, { ok: false, reason: 'CONFLICT', message: '同棚时段交叠，拒绝落版', conflicts });
    }
    const digest = digestBlocks(blocks);
    const snapshot = blocks.map((b) => ({
      id: b.id, productionId: b.productionId, stageCode: b.stageCode,
      day: b.day, startMin: b.startMin, endMin: b.endMin,
    }));
    const version = latest.version + 1;
    lot.versions.push(Object.freeze({
      version, blocks: Object.freeze(snapshot.map((b) => Object.freeze(b))),
      digest, createdAt: new Date().toISOString(),
    }));
    if (lot.versions.length > MAX_HISTORY) lot.versions.splice(0, lot.versions.length - MAX_HISTORY);
    return send(res, 201, { ok: true, version, digest });
  },

  'GET /api/versions': ({ res }) => send(res, 200, {
    versions: lot.versions.map((v) => ({ version: v.version, digest: v.digest, createdAt: v.createdAt })),
  }),

  'POST /api/dispatch': ({ res, body }) => {
    const result = signDispatch(lot, body || {});
    if (!result.ok) {
      const status = result.reason === 'VERSION_UNKNOWN' ? 404 : 409;
      return send(res, status, { ok: false, ...result });
    }
    return send(res, 201, { ok: true, order: dispatchView(result.order) });
  },

  'POST /api/dispatch/preview': ({ res, body }) => {
    const result = evaluateDispatch(lot, body || {});
    if (!result.ok) return send(res, 200, { ok: false, ...result });
    return send(res, 200, {
      ok: true,
      stageCode: result.stage.code,
      version: result.version.version,
      kits: result.kits,
      adjacent: result.stage.adjacent,
    });
  },

  'GET /api/dispatch': ({ res, url }) => {
    const id = url.searchParams.get('id');
    if (id) {
      const order = lot.orders.find((o) => o.id === id);
      if (!order) return send(res, 404, { ok: false, message: '调拨单不存在' });
      return send(res, 200, { ok: true, order: dispatchView(order) });
    }
    return send(res, 200, { ok: true, orders: lot.orders.map(dispatchView) });
  },
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const key = req.method + ' ' + url.pathname;

    if (routes[key]) {
      let body = null;
      if (req.method === 'POST') {
        try {
          body = await readJson(req);
        } catch {
          return send(res, 400, { ok: false, message: '请求体非法 JSON' });
        }
      }
      return routes[key]({ req, res, url, body });
    }

    if (url.pathname.startsWith('/api/')) {
      return send(res, 404, { ok: false, message: '接口不存在' });
    }

    // 静态资源。首屏 HTML 必须保持极小，重排/拖拽套件由浏览器按需异步拉取。
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const safe = normalize(rel).replace(/^(\.\.[/\\])+/, '');
    const filePath = join(ROOT, safe);
    if (!filePath.startsWith(ROOT + sep) && filePath !== ROOT) {
      return send(res, 403, { ok: false, message: '禁止访问' });
    }
    let data;
    try {
      data = await readFile(filePath);
    } catch {
      return send(res, 404, 'Not Found', { 'content-type': 'text/plain; charset=utf-8' });
    }
    const type = MIME[extname(filePath)] || 'application/octet-stream';
    res.writeHead(200, {
      'content-type': type,
      'cache-control': 'no-cache',
      // 首屏 HTML 禁止缓存探测；脚本按需异步加载
      'x-content-type-options': 'nosniff',
    });
    res.end(data);
  } catch (err) {
    send(res, 500, { ok: false, message: String(err && err.message || err) });
  }
});

const PORT = Number(process.env.PORT || 8788);
server.listen(PORT, () => {
  console.log(`[film-lot] listening on http://127.0.0.1:${PORT}`);
  console.log(`[film-lot] seeded ${lot.versions[0].blocks.length} blocks across ${lot.stages.length} stages`);
});

export { server, lot };
