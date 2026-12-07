// 在客户机里跑：把打包后的后端当作真正的 HTTP 服务跑起来（acdev 运行时干的就是这件事：
// 把窗口的请求交给后端的 fetch 处理函数）。只在开发机上用，不参与打包。
//
//   node /tmp/serve-http.mjs /tmp/pkg/.acde/backend/src/server.js [/tmp/lfdata] [端口]
//
// 起来以后监听 127.0.0.1:4399（默认），可以直接 curl 进去验证四条核心功能。
const backend = process.argv[2] ?? '/tmp/pkg/.acde/backend/src/server.js';
const dataDir = process.argv[3] ?? '/tmp/lfdata';
const port = Number(process.argv[4] ?? 4399);

process.env.ACDE_APP_ID = 'langfuse';
process.env.ACDE_APP_DATA = dataDir;
process.env.ACDE_APP_SOCKETS = `${dataDir}/sockets`;

const { createServer } = await import('node:http');

const module = await import(backend);
const handle = module.default.fetch;

const started = Date.now();
const stamp = () => `${((Date.now() - started) / 1000).toFixed(0)}s`;

// 启动过程打到日志里：串口随时可以断开，进度留在 /tmp/run.log
const watch = setInterval(async () => {
  try {
    const response = await handle(new Request('http://acde.local/__health'));
    const health = await response.json();
    console.log(`${stamp()} [${health.state}] ${health.stage}`);
    if (health.state === 'ready') {
      console.log(`READY ports=${JSON.stringify(health.ports)}`);
      clearInterval(watch);
    }
    if (health.state === 'error') {
      console.log(`ERROR ${health.error}`);
      clearInterval(watch);
    }
  } catch (error) {
    console.log(`${stamp()} 健康检查失败：${error.message}`);
  }
}, 3000);

const server = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', async () => {
    const body = Buffer.concat(chunks);
    const url = new URL(request.url, 'http://acde.local');
    const headers = new Headers();
    for (const [key, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) value.forEach((item) => headers.append(key, item));
      else if (value !== undefined) headers.set(key, value);
    }

    try {
      const answer = await handle(
        new Request(url, {
          method: request.method,
          headers,
          body: request.method === 'GET' || request.method === 'HEAD' ? undefined : body,
        }),
      );
      const out = Buffer.from(await answer.arrayBuffer());
      const sendHeaders = {};
      answer.headers.forEach((value, key) => {
        if (key !== 'content-encoding' && key !== 'transfer-encoding' && key !== 'content-length' && key !== 'set-cookie') {
          sendHeaders[key] = value;
        }
      });
      // set-cookie 不能用 forEach：多条会被折成一行
      const cookies = answer.headers.getSetCookie?.() ?? [];
      if (cookies.length > 0) sendHeaders['set-cookie'] = cookies;
      response.writeHead(answer.status, sendHeaders);
      response.end(out);
    } catch (error) {
      response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`处理失败：${error.stack ?? error}`);
    }
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`HTTP 就绪：http://127.0.0.1:${port}（后端 ${backend}）`);
});
