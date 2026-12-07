// 依赖与版本守卫：不许 main 悄悄换依赖、换随包程序的版本。
//
//   node scripts/guard-deps.mjs            # 检查，任何一项 FAIL 就以 1 退出（CI 用这个）
//   node scripts/guard-deps.mjs --update   # 版本确实要升级时，重写 scripts/pinned-versions.json
//
// 为什么要这个：这个应用的输入面全在「随包程序的版本」上 —— 换个 Node、换个 ClickHouse，
// 打出来的包就是另一个东西。而这些 pin 都写在 build.mjs 的一个对象里，改动在 diff 里只占一行，
// code review 很容易滑过去。把它做成快照文件之后，升级必须同时改快照，diff 里就藏不住了。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = join(root, 'scripts', 'pinned-versions.json');
const rows = [];
let failed = 0;

const pass = (name, detail) => rows.push(['PASS', name, detail]);
const fail = (name, detail) => {
  failed += 1;
  rows.push(['FAIL', name, detail]);
};
const warn = (name, detail) => rows.push(['WARN', name, detail]);
const skip = (name, detail) => rows.push(['SKIP', name, detail]);

const read = (rel) => readFileSync(join(root, rel), 'utf8');

// ---------------------------------------------------------------- 1. package.json
{
  const pkg = JSON.parse(read('package.json'));
  const deps = Object.keys(pkg.dependencies ?? {});
  if (deps.length === 0) pass('没有运行期依赖', 'dependencies 为空（前端与后端都不引第三方包）');
  else fail('多了运行期依赖', `dependencies: ${deps.join(', ')}`);

  const dev = Object.entries(pkg.devDependencies ?? {});
  const allowed = new Set(['@acde/api']);
  const extra = dev.filter(([name]) => !allowed.has(name)).map(([name]) => name);
  if (extra.length === 0) pass('开发依赖只有 acdev SDK', `devDependencies: ${dev.map(([n]) => n).join(', ')}`);
  else fail('多了开发依赖', `devDependencies 里出现了 ${extra.join(', ')}`);

  // ^ ~ * latest 都意味着"下次装可能不是同一份代码"，这种项目不该有
  const loose = dev.filter(([, spec]) => /^[~^*]|latest|x\.x|\.x$/i.test(spec) && !spec.startsWith('file:'));
  if (loose.length === 0) pass('依赖版本是钉死的', '没有 ^ / ~ / * / latest');
  else fail('依赖版本是区间', loose.map(([n, s]) => `${n}@${s}`).join(', '));

  const pm = pkg.packageManager ?? '';
  if (/^bun@\d+\.\d+\.\d+$/.test(pm)) pass('包管理器钉死', pm);
  else fail('包管理器没钉死', `packageManager: "${pm}"（要 bun@x.y.z 这种精确版本）`);
}

// ---------------------------------------------------------------- 2. 随包程序版本快照
let pins;
try {
  const src = read('scripts/build.mjs');
  const m = src.match(/const V = \{[\s\S]*?\n\}/);
  if (!m) throw new Error('build.mjs 里找不到 `const V = {` 这一段（格式变了？）');
  // 只取字面量：单引号字符串或跨行拼接的字符串，别的表达式一律当成"看不懂"
  const body = m[0].slice(m[0].indexOf('{') + 1, m[0].lastIndexOf('}'));
  pins = {};
  for (const [, key, raw] of body.matchAll(/(\w+):\s*((?:'(?:[^'\\]|\\.)*'\s*\n?\s*)+),?/g)) {
    const values = [...raw.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((x) => x[1]);
    pins[key] = values.join('');
  }
} catch (error) {
  fail('读得到版本 pin', error instanceof Error ? error.message : String(error));
}

if (pins) {
  const expected = existsSync(SNAPSHOT) ? JSON.parse(readFileSync(SNAPSHOT, 'utf8')) : null;
  if (process.argv.includes('--update')) {
    writeFileSync(SNAPSHOT, JSON.stringify(pins, null, 2) + '\n');
    pass('快照已更新', `${Object.keys(pins).length} 个 pin 写进 scripts/pinned-versions.json（记得把这次升级写进 README）`);
  } else if (!expected) {
    fail('快照不存在', '先跑一次 node scripts/guard-deps.mjs --update 建立基线');
  } else {
    const changed = Object.keys({ ...expected, ...pins }).filter((k) => expected[k] !== pins[k]);
    if (changed.length === 0) {
      pass('随包程序版本与基线一致', `${Object.keys(pins).length} 个 pin 都没动`);
    } else {
      for (const k of changed) fail(`版本变了：${k}`, `${expected[k] ?? '(无)'} → ${pins[k] ?? '(无)'}`);
    }
  }

  const missing = ['langfuse', 'node', 'clickhouse', 'postgres', 'redis', 'minio'].filter((k) => !pins[k]);
  if (missing.length === 0) pass('六个随包程序都有 pin', 'langfuse / node / clickhouse / postgres / redis / minio');
  else fail('有程序没有 pin', missing.join(', '));
}

// ---------------------------------------------------------------- 3. 比"钉死"更硬的两处
{
  const yml = read('.github/workflows/check.yml');
  if (/ACDEV_VERSION:\s*\d+\.\d+\.\d+(-[\w.]+)?$/m.test(yml)) pass('CI 的 acdev 是精确版本', (yml.match(/ACDEV_VERSION:\s*(\S+)/)?.[1] ?? '') + '');
  else fail('CI 的 acdev 没钉死', 'ACDEV_VERSION 要写成 x.y.z，不要 latest');

  if (/bun install --frozen-lockfile/.test(yml)) pass('CI 装依赖用 frozen lockfile', 'git 里的 lock 文件说了算');
  else fail('CI 装依赖没锁', 'bun install 要加 --frozen-lockfile');
}

// ---------------------------------------------------------------- 4. 交付物里不该有二进制
{
  try {
    const tracked = execFileSync('git', ['ls-files', 'runtime', '.acde'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    const bad = tracked.filter((p) => !p.endsWith('.gitkeep'));
    if (bad.length === 0) pass('仓库里没有提交进来的 runtime', tracked.length ? tracked.join(', ') : '（没有 runtime 相关文件）');
    else fail('仓库里提交了 runtime 产物', bad.slice(0, 5).join(', ') + (bad.length > 5 ? ` 等 ${bad.length} 个` : ''));
  } catch {
    skip('仓库里没有提交进来的 runtime', '这台机器上没有 git，跳过');
  }
}

// ---------------------------------------------------------------- 输出
const width = Math.max(...rows.map(([s]) => s.length));
for (const [status, name, detail] of rows) {
  const mark = { PASS: 'PASS', FAIL: 'FAIL', WARN: 'WARN', SKIP: 'SKIP' }[status];
  console.log(`${mark.padEnd(width)}  ${name}${detail ? ` — ${detail}` : ''}`);
}
console.log('');
if (failed > 0) {
  console.error(`${failed} 项没通过。改动了随包程序版本的话：node scripts/guard-deps.mjs --update，并把原因写进 README。`);
  process.exit(1);
}
console.log('守卫通过：依赖与随包程序版本都和基线一致。');
