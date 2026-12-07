// 临时用的验证工具：把项目的打包产物（.acde）以 tar 流的形式发给客户机。
// 只在开发机上用，不参与打包。
//
//   node scripts/dev/serve.mjs [端口]
//
// 客户机里（用户网络的网关就是宿主）：
//   curl -s http://10.0.2.2:8123/acde.tar | tar xf - -C /tmp/pkg
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const port = Number(process.argv[2] ?? 8123);

// 一定要用 GNU tar，不要用 C:\Windows\System32\tar.exe（bsdtar）：后者打出来的符号链接
// 带着 LIBARCHIVE.symlinktype 这个 pax 扩展头，客户机的 GNU tar 不认，会把它当成普通
// 硬链接跳过 —— node_modules 里 pnpm 那几千个链接整片消失，网页一 require 就 MODULE_NOT_FOUND。
const tar =
  process.env.TAR ||
  [
    'C:\\Program Files\\Git\\usr\\bin\\tar.exe',
    'D:\\app\\workbudd\\WorkBuddy\\versions\\5.12.3\\resources\\vendor\\PortableGit\\usr\\bin\\tar.exe',
  ].find((path) => existsSync(path)) ||
  'tar';

const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://host');
  console.log(`${new Date().toISOString()} ${request.method} ${url.pathname}`);

  if (url.pathname === '/acde.tar') {
    const child = spawn(tar, ['-cf', '-', '-C', root, '.acde'], { stdio: ['ignore', 'pipe', 'inherit'] });
    response.writeHead(200, { 'content-type': 'application/x-tar' });
    child.stdout.pipe(response);
    request.on('close', () => child.kill());
    return;
  }

  if (url.pathname === '/file') {
    const target = join(root, url.searchParams.get('path') ?? '');
    if (!existsSync(target)) {
      response.writeHead(404).end('没有这个文件');
      return;
    }
    const child = spawn(tar, ['-cf', '-', '-C', root, url.searchParams.get('path')]);
    response.writeHead(200, { 'content-type': 'application/x-tar' });
    child.stdout.pipe(response);
    return;
  }

  // 单个文件，给「只改了后端」的快速迭代用：/raw/.cache/backend/server.js
  if (url.pathname.startsWith('/raw/')) {
    const target = join(root, url.pathname.slice('/raw/'.length));
    if (!existsSync(target)) {
      response.writeHead(404).end('没有这个文件');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    createReadStream(target).pipe(response);
    return;
  }

  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('用法：/acde.tar');
});

server.listen(port, '127.0.0.1', () => {
  console.log(`宿主在 http://127.0.0.1:${port} 提供 ${root}\\.acde（客户机里是 http://10.0.2.2:${port}/acde.tar）`);
});
