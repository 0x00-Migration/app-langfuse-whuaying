// 随包的程序要能执行。
//
// 打包这一路会跨文件系统搬运（构建机可能不是 Linux），执行位常常在半路丢掉：装到
// Dopame OS 上以后，node / clickhouse / postgres 这些文件在，但没有 +x，spawn 直接 EACCES。
// 所以第一次启动前，把它们一个个补上执行位——这一步不花钱，却省掉一整类"文件明明在"的怪问题。
import { chmodSync, copyFileSync, existsSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { nodeCommand, runtime } from './paths';
import { runCapture, start, type Child } from './process';

const MODE = 0o755;

function grant(file: string) {
  try {
    if (!existsSync(file)) return;
    if (!statSync(file).isFile()) return;
    chmodSync(file, MODE);
  } catch {
    /* 只读挂载之类的场景，交给后面的启动报错去说 */
  }
}

function grantDir(dir: string) {
  try {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const file = join(dir, entry);
      try {
        // 符号链接跟到目标；pg/bin 里有些只是链到 postgres
        const stat = statSync(file);
        if (stat.isFile()) chmodSync(file, MODE);
      } catch {
        /* 断掉的链接跳过 */
      }
    }
  } catch {
    /* ignore */
  }
}

// 动态库缺的是「按 soname 找的那一个文件」，不是缺库本身。
//
// 上游的原生包给的是 libicuuc.so.60.2 这样的实体文件，libicuuc.so.60 是包管理器在安装时建的
// 符号链接 —— 而 Windows 上解包时这些链接是建不出来的（或者被丢掉），装到 Linux 上就变成
// "error while loading shared libraries: libicuuc.so.60"。这里按实体文件名把 soname 补出来：
// 先试符号链接，文件系统不支持就退回复制一份。
const SONAME = /^(lib.+\.so)\.(\d+)(\.\d+.*)?$/;

function ensureSonameLinks(dir: string): void {
  if (!existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = SONAME.exec(entry);
    if (!match) continue;
    const soname = `${match[1]}.${match[2]}`;
    const link = join(dir, soname);
    if (existsSync(link)) continue;
    const source = join(dir, entry);
    try {
      if (!statSync(source).isFile()) continue;
    } catch {
      continue;
    }
    try {
      symlinkSync(entry, link);
    } catch {
      try {
        copyFileSync(source, link);
      } catch {
        /* 两个都不行就让加载器的报错去说 */
      }
    }
  }
}

export function ensureExecutables(): void {
  grant(runtime('node', 'bin', 'node'));
  grant(join(runtime('node', 'lib'), 'ld-musl-x86_64.so.1'));
  grantDir(runtime('pg', 'bin'));
  grantDir(runtime('clickhouse'));
  grantDir(runtime('minio'));
  grantDir(runtime('redis'));
  grant(runtime('bin', 'migrate'));
  grantDir(runtime('engines'));

  for (const dir of [
    runtime('pg', 'lib'),
    runtime('redis', 'lib'),
    runtime('node', 'lib'),
    runtime('prisma', 'node_modules', '@prisma', 'engines'),
  ]) {
    ensureSonameLinks(dir);
  }
}

/** 起一个随包的 node 脚本（web / worker），走包里的 musl 加载器。 */
export function startNode(
  name: string,
  script: string,
  args: string[],
  opts: Parameters<typeof start>[3],
): Child {
  const command = nodeCommand(script, args);
  return start(name, command.command, command.args, opts);
}

/** 跑一个随包的 node 脚本并收回输出（prisma CLI 这类要等结果的短命令）。 */
export function runNode(
  script: string,
  args: string[],
  opts: Parameters<typeof runCapture>[2] = {},
): Promise<{ code: number; out: string }> {
  const command = nodeCommand(script, args);
  return runCapture(command.command, command.args, opts);
}
