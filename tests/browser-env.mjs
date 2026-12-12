// Playwright 浏览器启动环境：容器内缺少若干系统库，已解包到 /tmp/sysroot。
// 该包装仅注入 LD_LIBRARY_PATH，不改动应用代码；CI 若已装依赖则自动跳过。
import { existsSync } from 'node:fs';

const SYSROOT = process.env.PW_SYSROOT || '/tmp/sysroot';

export function browserEnv() {
  const base = process.env.LD_LIBRARY_PATH || '';
  if (!existsSync(SYSROOT)) return { ...process.env };
  const paths = [SYSROOT + '/usr/lib/aarch64-linux-gnu', SYSROOT + '/lib/aarch64-linux-gnu']
    .filter((p) => existsSync(p));
  const merged = [...paths, base].filter(Boolean).join(':');
  return { ...process.env, LD_LIBRARY_PATH: merged };
}

export const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--js-flags=--expose-gc',
];
