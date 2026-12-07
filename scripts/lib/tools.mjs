// 下载/解包小工具：只用 Node 自带的能力 + 系统的 tar，构建脚本在 Linux 和 Windows 上都能跑。
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export const exists = (path) => existsSync(path);
export const size = (path) => (existsSync(path) ? statSync(path).size : 0);

export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
  return path;
}

export function run(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    stdio: opts.quiet ? 'pipe' : 'inherit',
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    encoding: 'utf8',
    shell: false,
  });
  if (result.status !== 0) {
    const detail = opts.quiet ? `\n${result.stdout || ''}\n${result.stderr || ''}` : '';
    throw new Error(`${command} ${args.join(' ')} 失败（退出码 ${result.status}）${detail}`);
  }
  return result.stdout ?? '';
}

/**
 * 下载到 dest，已经存在且够大就跳过。curl 优先（会走系统代理、能断点续传），没有就用 fetch。
 *
 * 为什么要续传：MinIO 的 bottle 在 ghcr 上，慢链路上经常下到一半连接被掐（undici 直接报
 * "terminated"，CI 上就是一句 exit code 1，看不出原因）。curl 带着 `.part` 续传，断几次也能下完。
 */
export async function download(url, dest, { headers = {}, retries = 4, minBytes = 0 } = {}) {
  if (existsSync(dest) && size(dest) >= minBytes && size(dest) > 0) return dest;
  ensureDir(dirname(dest));
  const tmp = `${dest}.part`;

  const hasCurl = spawnSync('curl', ['--version'], { stdio: 'ignore' }).status === 0;
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const before = size(tmp);
    try {
      if (hasCurl) {
        const args = ['-fsSL', '--retry', '6', '--retry-delay', '3', '--retry-all-errors', '-o', tmp, url];
        // 有半截文件就接着下；服务器要是不认（416 之类），下一轮会从头来
        if (before > 0) args.push('-C', '-');
        for (const [key, value] of Object.entries(headers)) args.push('-H', `${key}: ${value}`);
        run('curl', args, { quiet: true });
      } else {
        const res = await fetch(url, { headers });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        await pipeline(res.body, createWriteStream(tmp));
      }
      if (minBytes > 0 && size(tmp) < minBytes) {
        throw new Error(`只下到 ${size(tmp)} 字节（至少要 ${minBytes}）`);
      }
      renameSync(tmp, dest);
      return dest;
    } catch (error) {
      lastError = error;
      // 续传没让文件变大 = 这条链路断了也接不上，丢掉半截文件重来
      if (size(tmp) <= before && size(tmp) > 0) rmSync(tmp, { force: true });
      if (attempt === retries) break;
      console.log(`   下载中断（第 ${attempt}/${retries} 次）：${error && error.message ? error.message.split('\n')[0] : error}`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
  throw new Error(`下载 ${url} 失败：${lastError && lastError.message}`);
}

/** 用系统 tar 解包；strip 去掉几层目录。Windows 上优先用系统自带的 bsdtar（Git Bash 的 GNU tar 不认 C:\ 路径）。 */
export function untar(archive, into, { strip = 0, flags = '-xf' } = {}) {
  ensureDir(into);
  const args = [flags, archive, '-C', into];
  if (strip > 0) args.push(`--strip-components=${strip}`);
  run(tarBin(), args, { quiet: true });
}

export function tarBin() {
  if (process.platform === 'win32' && existsSync('C:\\Windows\\System32\\tar.exe')) {
    return 'C:\\Windows\\System32\\tar.exe';
  }
  return 'tar';
}

export function writeIfChanged(path, content) {
  ensureDir(dirname(path));
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return;
  writeFileSync(path, content);
}

export function makeExecutable(path) {
  try {
    chmodSync(path, 0o755);
  } catch {
    /* Windows 上忽略 */
  }
}

/**
 * 清空一个目录/文件。先试直接删；删不掉（有的环境把删除拦成"移到回收站"，大目录会超时）
 * 就改个名留在原地，构建继续，不因为删除卡住。
 */
export function clearDir(path) {
  if (!existsSync(path)) return;
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 1 });
    return;
  } catch {
    /* 交给下面的改名 */
  }
  const parked = `${path}.old-${Date.now()}`;
  try {
    renameSync(path, parked);
    console.log(`   （删不掉 ${path}，先改名为 ${parked}）`);
  } catch (error) {
    throw new Error(`既删不掉也挪不开 ${path}：${error && error.message ? error.message : error}`);
  }
}

export function shell(command) {
  // 只在 shell 里用得着的地方（管道）用一下，调用方保证命令是自己写死的
  const result = spawnSync('sh', ['-c', command], { stdio: 'inherit', env: process.env });
  if (result.status !== 0) throw new Error(`sh -c "${command}" 失败（退出码 ${result.status}）`);
}

/**
 * 解开一个 .deb（ar 归档）：只把 data.tar.* 交给 tar，不需要 dpkg。
 * 返回 data 层解到的目录。data.tar.xz 需要构建机有 xz 解压能力（Git Bash 的 tar 与
 * Windows 自带的 bsdtar 都没有，build.mjs 会退回别的 Redis 实现）。
 */
export function extractDeb(debPath, into) {
  ensureDir(into);
  const buffer = readFileSync(debPath);

  if (buffer.subarray(0, 8).toString('latin1') !== '!<arch>\n') {
    throw new Error(`${debPath} 不是 ar 归档`);
  }

  let offset = 8;
  while (offset < buffer.length) {
    const header = buffer.subarray(offset, offset + 60);
    if (header.length < 60) break;
    const name = header.subarray(0, 16).toString('utf8').trim().replace(/\/$/, '');
    const rawSize = header.subarray(48, 58).toString('utf8').trim();
    const fileSize = Number.parseInt(rawSize, 10);
    if (!Number.isFinite(fileSize)) break;

    const dataStart = offset + 60;
    const data = buffer.subarray(dataStart, dataStart + fileSize);

    if (name.startsWith('data.tar')) {
      const temporary = join(into, '..', `${name}.tmp`);
      writeFileSync(temporary, data);
      untar(temporary, into, { flags: '-xJf' });
      return into;
    }

    offset = dataStart + fileSize + (fileSize % 2);
  }
  throw new Error(`${debPath} 里没有 data.tar`);
}
