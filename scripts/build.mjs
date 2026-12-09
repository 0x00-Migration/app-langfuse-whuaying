// 这个脚本把仓库变成可打包的应用（先跑它，再跑 acdev build）：
//   1. 拉取四个随包服务的 Linux x86_64 可执行文件（PostgreSQL / ClickHouse / MinIO / Redis）和 Node 运行时；
//   2. 取上游 Langfuse 的发布产物（web 与 worker 两个 linux/amd64 镜像，见 lib/oci.mjs 里的说明）；
//   3. 按上游镜像里的布局把 web、worker、prisma CLI、golang-migrate 装进 runtime/，
//      acdev 再把 runtime/ 随包带走（acde.config.jsonc 的 backend.files）；
//   4. 清掉旧版本留下的 dist/（页面由应用后端给出，不需要静态入口页）。
// 已经拉过的东西放在 .cache/ 里，重复构建只补缺失的部分（--force 全量重来）。
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync, statSync, realpathSync, copyFileSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  download,
  untar,
  run,
  ensureDir,
  exists,
  size,
  makeExecutable,
  clearDir,
} from './lib/tools.mjs';
import { pullImage, extractLayers } from './lib/oci.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CACHE = join(ROOT, '.cache');
const RUNTIME = join(ROOT, 'runtime');
const DIST = join(ROOT, 'dist');
const FORCE = process.argv.includes('--force');
const FETCH_ONLY = process.argv.includes('--fetch-only');

const V = {
  langfuse: '3.172.0',
  node: '24.11.1',
  clickhouse: '24.8.14.39',
  postgres: '17.12.0-beta.19',
  alpine: 'v3.21',
  redis: '7.2.11-r0',
  pnpm: '10.33.0',
  // MinIO 社区版：Homebrew bottle 的 ghcr blob（按内容哈希，地址永久固定）
  minio: 'RELEASE.2025-10-15T17-29-55Z',
  minioBottle:
    'https://ghcr.io/v2/homebrew/core/minio/blobs/sha256:a36e522f309bb9a9c4487133ccab4c1b8c62b1f31f5afb177f090ea3e3eb78e5',
  minioSha256: 'a36e522f309bb9a9c4487133ccab4c1b8c62b1f31f5afb177f090ea3e3eb78e5',
};

const hostPlatform = () => {
  if (process.platform === 'win32') return 'win';
  if (process.platform === 'darwin') return 'darwin';
  return 'linux';
};

const NODE_DIST = `https://nodejs.org/dist/v${V.node}`;
const hostNodeDir = () =>
  hostPlatform() === 'linux' && process.arch === 'x64'
    ? join(RUNTIME, 'node')
    : join(CACHE, `host-node-${hostPlatform()}-${process.arch}`);
const hostNodeBin = () =>
  hostPlatform() === 'win'
    ? join(hostNodeDir(), 'node.exe')
    : join(hostNodeDir(), 'bin', 'node');
const hostBinDir = () => (hostPlatform() === 'win' ? hostNodeDir() : join(hostNodeDir(), 'bin'));

const head = (text) => console.log(`\n== ${text}`);
const kb = (bytes) => `${(bytes / 1024 / 1024).toFixed(0)} MB`;

function totalSize(dir) {
  if (!existsSync(dir)) return 0;
  let sum = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sum += totalSize(path);
    else if (entry.isFile()) sum += size(path);
  }
  return sum;
}

// ---------------------------------------------------------------- 运行时

async function fetchNode() {
  // 随包运行的 Node 不从 nodejs.org 拿：上游镜像是 Alpine（musl），它的 Prisma 查询引擎
  // （libquery_engine-linux-musl-*.so.node）和 node_modules 里的原生模块都是 musl 产物，
  // glibc 的 node 加载不了。所以直接用镜像自带的那个 node（见 assembleUpstream 的 "node" 段），
  // 这里只准备构建机上跑脚本用的宿主 node。
  head(`构建用的宿主 Node ${V.node}`);
  if (hostNodeDir() !== join(RUNTIME, 'node')) {
    const dir = hostNodeDir();
    if (!existsSync(hostNodeBin())) {
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const name =
        hostPlatform() === 'win' ? `node-v${V.node}-win-${arch}.zip` : `node-v${V.node}-darwin-${arch}.tar.gz`;
      const archive = await download(`${NODE_DIST}/${name}`, join(CACHE, name));
      clearDir(dir);
      ensureDir(dir);
      if (name.endsWith('.zip')) untar(archive, dir, { strip: 1, flags: '-xf' });
      else untar(archive, dir, { strip: 1, flags: '-xzf' });
      makeExecutable(hostNodeBin());
    }
  }
  console.log(`   ${hostNodeBin()}`);
}

async function fetchPnpm() {
  head(`pnpm ${V.pnpm}`);
  const dir = join(CACHE, 'pnpm');
  const bin = join(dir, 'package', 'bin', 'pnpm.cjs');
  if (!existsSync(bin)) {
    const archive = await download(
      `https://registry.npmjs.org/pnpm/-/pnpm-${V.pnpm}.tgz`,
      join(CACHE, `pnpm-${V.pnpm}.tgz`),
    );
    clearDir(dir);
    untar(archive, dir, { strip: 1, flags: '-xzf' });
  }
  return bin;
}

async function fetchPostgres() {
  head(`PostgreSQL ${V.postgres}（@embedded-postgres/linux-x64）`);
  const dir = join(RUNTIME, 'pg');
  if (existsSync(join(dir, 'bin', 'postgres'))) return console.log('   已有，跳过');

  const archive = await download(
    `https://registry.npmjs.org/@embedded-postgres/linux-x64/-/linux-x64-${V.postgres}.tgz`,
    join(CACHE, 'embedded-postgres-linux.tgz'),
  );
  const staging = join(CACHE, 'pg-staging');
  clearDir(staging);
  untar(archive, staging, { strip: 0, flags: '-xzf' });
  cpSync(join(staging, 'package', 'native'), dir, { recursive: true });
  makeExecutable(join(dir, 'bin', 'postgres'));
  makeExecutable(join(dir, 'bin', 'initdb'));
  makeExecutable(join(dir, 'bin', 'pg_ctl'));
  console.log(`   ${kb(totalSize(dir))}`);
}

async function fetchClickHouse() {
  head(`ClickHouse ${V.clickhouse}`);
  const target = join(RUNTIME, 'clickhouse', 'clickhouse');
  if (existsSync(target)) return console.log('   已有，跳过');

  const archive = await download(
    `https://packages.clickhouse.com/tgz/stable/clickhouse-common-static-${V.clickhouse}-amd64.tgz`,
    join(CACHE, `clickhouse-${V.clickhouse}.tgz`),
  );
  const staging = join(CACHE, 'clickhouse-staging');
  clearDir(staging);
  ensureDir(staging);
  untar(archive, staging, { strip: 0, flags: '-xzf' });

  const found = findFile(staging, 'clickhouse');
  if (!found) throw new Error('clickhouse 包里找不到可执行文件');
  ensureDir(dirname(target));
  cpSync(found, target);
  makeExecutable(target);
  console.log(`   ${kb(size(target))}`);
}

function findFile(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findFile(path, name);
      if (hit) return hit;
    } else if (entry.name === name) return path;
  }
  return null;
}

/** 找第一个名字以 prefix 开头、以 suffix 结尾的文件（引擎文件名里带着平台后缀）。 */
function findMatching(dir, prefix, suffix) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findMatching(path, prefix, suffix);
      if (hit) return hit;
    } else if (entry.name.startsWith(prefix) && entry.name.endsWith(suffix)) {
      return path;
    }
  }
  return null;
}

async function fetchMinio() {
  head('MinIO');
  const target = join(RUNTIME, 'minio', 'minio');
  if (existsSync(target) && size(target) > 20_000_000) return console.log('   已有，跳过');

  // MinIO 从 2026 年起只发商业版（AIStor）：dl.min.io 上的社区版二进制全部 410，商业版不带
  // license 会拒绝所有 S3 请求（实测 403 AccessDenied）。所以从 Homebrew 的 bottle 取社区版 ——
  // 那份是 Homebrew 的构建机器用上游源码编的，和 dl.min.io 当年发的社区版是同一个东西。
  //
  // bottle 的地址不去查 formulae.brew.sh 的 API：ghcr 的 blob 地址是按内容哈希的，写死就行，
  // 少一次网络请求，也少一个"构建机访问不到那个 API 就失败"的坑（CI 上就撞到过）。
  const token = await ghcrToken('homebrew/core/minio');
  const archive = join(CACHE, `minio-bottle-${V.minio}.tgz`);
  // 走 curl（能断点续传）：这条链路在慢网络上经常断，走 fetch 时断一次就是一句
  // "terminated"，CI 上表现为莫名其妙的 exit code 1。
  await download(V.minioBottle, archive, {
    headers: { authorization: `Bearer ${token}` },
    retries: 8,
    minBytes: 20_000_000,
  });

  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (digest !== V.minioSha256) {
    throw new Error(`MinIO bottle 校验不通过：${digest}（应为 ${V.minioSha256}）`);
  }

  const staging = join(CACHE, 'minio-staging');
  clearDir(staging);
  ensureDir(staging);
  untar(archive, staging, { flags: '-xzf' });

  const binary = findFile(staging, 'minio');
  if (!binary) throw new Error('bottle 里找不到 minio 可执行文件');
  ensureDir(dirname(target));
  cpSync(binary, target);
  // bottle 里的文件是 0555（只读 + 可执行），先放开写权限，不然下面改解释器会 EACCES
  makeExecutable(target);
  // Homebrew 的 Linux bottle 把 ELF 解释器改成了占位符（安装时由 brew 替换成它自己的装载器）：
  //   interpreter @@HOMEBREW_PREFIX@@/lib/ld.so
  // 我们不是用 brew 装的，直接把它换成系统装载器；长度不够就用 0 补齐（ELF 允许）。
  fixInterpreter(target);
  console.log(`   ${kb(size(target))}（Homebrew bottle，${V.minio}）`);
}

/** 把 ELF 的解释器换成系统装载器（只做定长替换，不动文件布局）。 */
function fixInterpreter(file) {
  const from = '@@HOMEBREW_PREFIX@@/lib/ld.so';
  const to = '/lib64/ld-linux-x86-64.so.2';
  const bytes = readFileSync(file);
  const at = bytes.indexOf(from, 0, 'latin1');
  if (at < 0) return;
  const patch = Buffer.alloc(from.length, 0);
  Buffer.from(to).copy(patch, 0);
  patch.copy(bytes, at);
  try {
    chmodSync(file, 0o755); // 从包里解出来的文件可能是只读的
  } catch {
    /* 改不动权限就算了，下面的写入会自己报错 */
  }
  writeFileSync(file, bytes);
  console.log(`   解释器 ${from} → ${to}`);
}

/** ghcr.io 的匿名拉取 token（只对公开仓库有效）。 */
async function ghcrToken(repo) {
  const response = await fetch(`https://ghcr.io/token?scope=repository:${repo}:pull&service=ghcr.io`);
  const body = await response.json();
  if (!body.token) throw new Error(`拿不到 ${repo} 的拉取 token`);
  return body.token;
}

async function fetchRedis() {
  head(`Redis ${V.redis.split('-')[0]}`);
  const dir = join(RUNTIME, 'redis');
  if (existsSync(join(dir, 'redis-server'))) return console.log('   已有，跳过');

  // 为什么用 Alpine 的包：Debian 的 redis-server 是 glibc 版，但包里是 data.tar.xz，
  // Windows 构建机没有 xz，解不开（GNU tar 与 bsdtar 都不带）。Alpine 的 .apk 就是
  // gzip 的 tar，哪台机器都能解 —— 代价是它是 musl 版，运行期要用随包的 musl 加载器
  // 把它跑起来（见 src/lib/services.ts 的 startRedis）。
  const archive = await download(
    `https://dl-cdn.alpinelinux.org/alpine/${V.alpine}/community/x86_64/redis-${V.redis}.apk`,
    join(CACHE, `redis-${V.redis}.apk`),
  );
  const staging = join(CACHE, 'redis-apk-staging');
  clearDir(staging);
  ensureDir(staging);
  untar(archive, staging, { flags: '-xzf' });

  ensureDir(dir);
  cpSync(join(staging, 'usr', 'bin', 'redis-server'), join(dir, 'redis-server'));
  cpSync(join(staging, 'usr', 'bin', 'redis-cli'), join(dir, 'redis-cli'));
  makeExecutable(join(dir, 'redis-server'));
  makeExecutable(join(dir, 'redis-cli'));
  console.log(`   ${kb(size(join(dir, 'redis-server')))}（musl，Alpine ${V.alpine}）`);
}

// ---------------------------------------------------------------- 上游产物

// 为什么不在这里源码编译：Langfuse 的 web 是 Next.js standalone，worker 是 tsc 产物，
// 两者都带着 Linux 原生依赖（Prisma 查询引擎、libvips）。在 Windows / macOS 上 `next build`
// 会把宿主的原生二进制打进包，装到 Dopame OS（Linux）上一跑就崩。上游自己发布的
// linux/amd64 镜像就是"在 Linux 里编好的那一次"，结构也和它的 Dockerfile 一模一样，
// 所以这里直接取镜像里的 /app，替我们完成第 2 步。

const IMAGES = [
  { repo: 'langfuse/langfuse', layers: 'lf-layers', rootfs: 'lf-rootfs', what: 'web' },
  { repo: 'langfuse/langfuse-worker', layers: 'lf-worker-layers', rootfs: 'lf-worker-rootfs', what: 'worker' },
];

/** 拉镜像的所有层，依层序解成一个 rootfs，返回它的路径（已解过就直接用）。 */
async function imageRootfs(image) {
  const rootfs = join(CACHE, image.rootfs);
  const marker = join(rootfs, '.complete');
  if (!FORCE && existsSync(marker)) return rootfs;

  head(`Langfuse ${V.langfuse} ${image.what} 镜像（${image.repo}:${V.langfuse}，linux/amd64）`);
  const layers = await pullImage({
    registry: 'ghcr.io',
    repo: image.repo,
    tag: V.langfuse,
    layerDir: join(CACHE, image.layers),
  });
  console.log(`   ${layers.length} 层，解到 .cache/${image.rootfs}`);
  await extractLayers(layers, rootfs);
  writeFileSync(marker, `${new Date().toISOString()}\n`);
  return rootfs;
}

/** 整棵树照搬，符号链接按原样留着（pnpm 的 node_modules 就是靠链接串起来的）。 */
function copyTree(from, to) {
  clearDir(to);
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, force: true, preserveTimestamps: true });
}

/** 跟到链接指向的真文件，按要求的名字拷一份（镜像里的 .so 多是链接，装进包时把它们解开）。 */
function copyResolved(from, to) {
  const real = realpathSync(from);
  ensureDir(dirname(to));
  copyFileSync(real, to);
  return size(to);
}

function treeSize(dir) {
  // 链接不跟随：跟着走会把 .pnpm 里的同一份文件数好几遍
  let sum = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) sum += statSync(path).size;
      else if (entry.isSymbolicLink()) sum += 0;
    }
  };
  walk(dir);
  return sum;
}

async function assembleUpstream() {
  const web = await imageRootfs(IMAGES[0]);
  const worker = await imageRootfs(IMAGES[1]);

  head('组装 runtime（node / app / worker / prisma / bin）');

  // ---- node ------------------------------------------------------------
  // 上游镜像是 Alpine：它的 node、Prisma 查询引擎、node_modules 里的原生模块全是 musl 产物。
  // 所以随包的就是镜像自带的那一个 node，连它需要的 musl 动态库一起带上；运行期用
  //   <runtime>/node/lib/ld-musl-x86_64.so.1 --library-path <runtime>/node/lib <runtime>/node/bin/node …
  // 来启动（见 src/lib/exec.ts），这样在 glibc 的 Dopame OS 上也不用往系统目录里装东西。
  const nodeMarker = join(RUNTIME, 'node', '.musl');
  if (FORCE || !existsSync(nodeMarker)) {
    const dir = join(RUNTIME, 'node');
    clearDir(dir);
    ensureDir(join(dir, 'bin'));
    ensureDir(join(dir, 'lib'));
    const bytes = copyResolved(join(web, 'usr', 'local', 'bin', 'node'), join(dir, 'bin', 'node'));
    makeExecutable(join(dir, 'bin', 'node'));

    // node 的 ELF 解释器指向 /lib/ld-musl-x86_64.so.1（musl 的 libc 就是它自己），
    // 其余是 libstdc++ / libgcc / zlib / openssl 这几样它要链接的库
    const libs = [
      [join(web, 'lib', 'ld-musl-x86_64.so.1'), 'ld-musl-x86_64.so.1'],
      [join(web, 'lib', 'libc.musl-x86_64.so.1'), 'libc.musl-x86_64.so.1'],
      [join(web, 'usr', 'lib', 'libstdc++.so.6'), 'libstdc++.so.6'],
      [join(web, 'usr', 'lib', 'libgcc_s.so.1'), 'libgcc_s.so.1'],
      [join(web, 'usr', 'lib', 'libz.so.1'), 'libz.so.1'],
      [join(web, 'usr', 'lib', 'libcrypto.so.3'), 'libcrypto.so.3'],
      [join(web, 'usr', 'lib', 'libssl.so.3'), 'libssl.so.3'],
    ];
    for (const [from, name] of libs) {
      if (!existsSync(from)) {
        console.log(`   node/lib：缺 ${name}`);
        continue;
      }
      copyResolved(from, join(dir, 'lib', name));
    }
    writeFileSync(nodeMarker, `${new Date().toISOString()}\n`);
    console.log(`   node: ${kb(treeSize(dir))}`);
  } else {
    console.log('   node：已有，跳过');
  }

  const parts = [
    { name: 'app', from: join(web, 'app'), probe: join(RUNTIME, 'app', 'web', 'server.js') },
    { name: 'worker', from: join(worker, 'app', 'worker'), probe: join(RUNTIME, 'worker', 'dist', 'index.js') },
    {
      name: 'prisma',
      from: join(web, 'usr', 'local', 'lib', 'node_modules', 'prisma'),
      probe: join(RUNTIME, 'prisma', 'build', 'index.js'),
    },
  ];

  for (const part of parts) {
    if (!FORCE && existsSync(part.probe)) {
      console.log(`   ${part.name}：已有，跳过`);
      continue;
    }
    copyTree(part.from, join(RUNTIME, part.name));
    console.log(`   ${part.name}: ${kb(treeSize(join(RUNTIME, part.name)))}`);
  }

  // 首次启动要跑迁移：prisma CLI 与 golang-migrate 都在上游镜像里，跟着一起带走
  ensureDir(join(RUNTIME, 'bin'));
  cpSync(join(web, 'usr', 'bin', 'migrate'), join(RUNTIME, 'bin', 'migrate'), { force: true });
  makeExecutable(join(RUNTIME, 'bin', 'migrate'));
  console.log(`   migrate: ${kb(size(join(RUNTIME, 'bin', 'migrate')))}`);

  // ---- prisma 引擎 ------------------------------------------------------
  // Prisma 默认按"当前是什么系统"去找引擎文件（名字里带 linux-musl-openssl-x.y）。我们是在
  // glibc 的 Dopame OS 上跑 musl 的 node，自动探测有可能选到没带过来的那个名字，于是这里
  // 把引擎摊到固定名字上，运行期用 PRISMA_SCHEMA_ENGINE_BINARY / PRISMA_QUERY_ENGINE_LIBRARY
  // 直接指过去（见 src/server.ts 的 langfuseEnv）。
  ensureDir(join(RUNTIME, 'engines'));
  const schemaEngineDir = join(RUNTIME, 'prisma', 'node_modules', '@prisma', 'engines');
  if (existsSync(schemaEngineDir)) {
    const engine = readdirSync(schemaEngineDir).find((name) => name.startsWith('schema-engine-'));
    if (engine) {
      cpSync(join(schemaEngineDir, engine), join(RUNTIME, 'engines', 'schema-engine'), { force: true });
      makeExecutable(join(RUNTIME, 'engines', 'schema-engine'));
      console.log(`   prisma schema engine: ${engine}`);
    }
  }
  const queryEngine = findMatching(join(RUNTIME, 'app'), 'libquery_engine', '.so.node');
  if (queryEngine) {
    cpSync(queryEngine, join(RUNTIME, 'engines', 'query-engine.so.node'), { force: true });
    console.log(`   prisma query engine: ${kb(size(join(RUNTIME, 'engines', 'query-engine.so.node')))}`);
  } else {
    console.log('   prisma query engine: 没找到（网页可能起不来）');
  }
}

function cleanDist() {
  // 页面由应用后端给出（acde.config.jsonc 里 entry 是 "/"），不再需要静态入口页。
  // 留着旧的 dist/index.html 会让 acdev 把入口判成静态页，窗口就不再走后端了。
  if (existsSync(DIST)) clearDir(DIST);
}

// 动态库按 soname 找（libpq.so.5），包里给的是实体文件（libpq.so.5.17）。src/lib/exec.ts 的
// ensureSonameLinks 会在启动时补，但装好的包在 Dopame OS 上是只读挂载，运行期建不出来，
// initdb 就会以 127 退出（找不到 libpq.so.5）。所以在构建时就把 soname 复制出来，随包带走。
const SONAME = /^(lib.+\.so)\.(\d+)(\.\d+.*)?$/;

function materializeSonames() {
  for (const dir of [
    join(RUNTIME, 'pg', 'lib'),
    join(RUNTIME, 'redis', 'lib'),
    join(RUNTIME, 'node', 'lib'),
    join(RUNTIME, 'prisma', 'node_modules', '@prisma', 'engines'),
  ]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const match = SONAME.exec(entry);
      if (!match) continue;
      const soname = `${match[1]}.${match[2]}`;
      if (soname === entry || existsSync(join(dir, soname))) continue;
      if (!statSync(join(dir, entry)).isFile()) continue;
      copyFileSync(join(dir, entry), join(dir, soname));
      console.log(`   soname: ${soname}`);
    }
  }
  if (!existsSync(join(RUNTIME, 'pg', 'lib', 'libpq.so.5'))) throw new Error('runtime/pg/lib 里没有 libpq.so.5');
}

// ---------------------------------------------------------------- 主流程

async function main() {
  console.log(`Langfuse ${V.langfuse} for Dopame OS · 构建开始（宿主 ${hostPlatform()}-${process.arch}）`);
  ensureDir(CACHE);
  ensureDir(RUNTIME);

  await fetchNode();
  await fetchPostgres();
  await fetchClickHouse();
  await fetchMinio();
  await fetchRedis();

  if (FETCH_ONLY) {
    head('只拉了运行时（--fetch-only），上游产物与组装这一步没做');
    return;
  }

  await assembleUpstream();
  materializeSonames();
  cleanDist();

  head('完成');
  console.log(`   runtime/ 共 ${kb(treeSize(RUNTIME))}`);
  for (const part of readdirSync(RUNTIME)) {
    const path = join(RUNTIME, part);
    const bytes = statSync(path).isDirectory() ? treeSize(path) : size(path);
    console.log(`   - ${part}: ${kb(bytes)}`);
  }
}

main().catch((error) => {
  console.error(`\n构建失败：${error && error.message ? error.message : error}`);
  process.exit(1);
});
