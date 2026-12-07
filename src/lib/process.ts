// 子进程与端口的小工具：随包的服务都是前台进程，统一从这里拉起来、统一收尾。
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Child = {
  name: string;
  proc: ChildProcess;
  exited: Promise<number | null>;
};

const children: Child[] = [];

export function logDir(dataDir: string): string {
  const dir = join(dataDir, 'logs');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function start(
  name: string,
  command: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string | undefined>;
    logFile: string;
    onLine?: (line: string) => void;
  },
): Child {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...opts.env })) {
    if (value !== undefined) env[key] = value;
  }

  const proc = spawn(command, args, {
    cwd: opts.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // 自己成一个进程组：停止应用时先给整组发信号
    detached: true,
  });

  const write = (chunk: Buffer) => {
    try {
      appendFileSync(opts.logFile, chunk);
    } catch {
      /* 日志写不进去不影响服务 */
    }
  };

  const pipe = (stream: NodeJS.ReadableStream | null, stderr: boolean) => {
    if (!stream) return;
    let buffer = '';
    stream.on('data', (chunk: Buffer) => {
      write(chunk);
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.trim()) opts.onLine?.(`[${name}${stderr ? '!' : ''}] ${line}`);
        index = buffer.indexOf('\n');
      }
    });
  };
  pipe(proc.stdout, false);
  pipe(proc.stderr, true);

  const exited = new Promise<number | null>((resolve) => {
    proc.on('exit', (code, signal) => {
      const how = signal ? `signal ${signal}` : `code ${code}`;
      opts.onLine?.(`[${name}] 退出：${how}`);
      resolve(code);
    });
    proc.on('error', (err) => {
      opts.onLine?.(`[${name}] 启动失败：${err.message}`);
      resolve(null);
    });
  });

  const child: Child = { name, proc, exited };
  children.push(child);
  return child;
}

export async function stopAll(graceMs = 5000): Promise<void> {
  const list = [...children].reverse();
  for (const child of list) {
    if (child.proc.exitCode !== null || child.proc.signalCode !== null) continue;
    try {
      if (child.proc.pid) process.kill(-child.proc.pid, 'SIGTERM');
    } catch {
      try {
        child.proc.kill('SIGTERM');
      } catch {
        /* 已经没了 */
      }
    }
  }
  const deadline = Date.now() + graceMs;
  for (const child of list) {
    if (child.proc.exitCode !== null) continue;
    const left = Math.max(0, deadline - Date.now());
    await Promise.race([
      child.exited,
      new Promise((resolve) => setTimeout(resolve, left)),
    ]);
    if (child.proc.exitCode === null && child.proc.pid) {
      try {
        process.kill(-child.proc.pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
  }
  children.length = 0;
}

/** 问系统要一个空闲的回环端口：先绑 0 拿到端口再还给系统。 */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        const { port } = address;
        server.close(() => resolve(port));
      } else {
        server.close(() => reject(new Error('no port')));
      }
    });
  });
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 跑一个命令把输出收回来（迁移、建库这类要等结果的短命令）。 */
export function runCapture(
  command: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; limit?: number } = {},
): Promise<{ code: number; out: string }> {
  const limit = opts.limit ?? 200_000;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...opts.env })) {
    if (value !== undefined) env[key] = value;
  }
  return new Promise((resolve) => {
    const proc = spawn(command, args, { cwd: opts.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const collect = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      if (out.length > limit) out = out.slice(-limit / 2);
    };
    proc.stdout?.on('data', collect);
    proc.stderr?.on('data', collect);
    proc.on('error', (error) => resolve({ code: -1, out: error.message }));
    proc.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}


/** 反复试，直到 fn 不再抛错或超时。 */
export async function waitFor<T>(
  what: string,
  fn: () => Promise<T>,
  timeoutMs = 90_000,
  everyMs = 400,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      await sleep(everyMs);
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`${what} 没在 ${Math.round(timeoutMs / 1000)} 秒内就绪：${reason}`);
}
