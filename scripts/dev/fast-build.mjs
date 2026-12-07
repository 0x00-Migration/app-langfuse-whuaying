// 临时用的验证工具：只重打后端 JS，不搬 2.3 GB 的 runtime/。
//
//   node scripts/dev/fast-build.mjs
//
// 平时 `acdev build` 要 9 分钟，绝大部分时间花在把 runtime/ 拷进 .acde/backend/ 上。
// 迭代后端代码时，客户机里的那份 runtime 没变，只要把新的 .acde/backend/src/server.js
// 推过去就行 —— 所以这里临时把 backend.files 清空，build 完再把配置写回去。
//
// 注意：这个模式打出来的 .acde 是不完整的（没有 runtime/），只能用来迭代后端，
// 正式交付前一定要用原来的配置再跑一次 `acdev build`。
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const configFile = join(root, 'acde.config.jsonc');
const original = readFileSync(configFile, 'utf8');
const stripped = original.replace(/"files":\s*\[[^\]]*\]/, '"files": []');

if (stripped === original) {
  console.error('配置里没找到 backend.files，先看看格式是不是变了');
  process.exit(1);
}

try {
  writeFileSync(configFile, stripped);
  console.log('临时配置：backend.files = []（不搬 runtime）');
  const result = spawnSync('acdev', ['build'], { cwd: root, stdio: 'inherit', shell: true });
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  writeFileSync(configFile, original);
  console.log('配置已还原');
}
