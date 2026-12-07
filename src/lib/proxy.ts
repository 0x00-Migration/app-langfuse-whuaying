// 把窗口里的请求转给 Langfuse 的网页进程（Next.js standalone，跑在 127.0.0.1 上）。
//
// 应用窗口的页面全部由这里给出（acde.config.jsonc 的 entry 是 "/"）：页面、/_next 下的
// 静态资源、/api 下的接口、登录跳转，都从这条路走，所以网页进程可以完全不知道自己在
// 别人后面，NextAuth 的 cookie 也在同一个源（http://acde.local）下。
//
// 唯一的"加工"是给 HTML 页面塞一行脚本，在右下角放一个小工具条（测试上报 / 运行状态），
// 否则随包附带的测试页在界面里没有入口。
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const TOOLBAR_TAG = '<script src="/__toolbar.js" defer></script>';

export async function proxyTo(request: Request, port: number): Promise<Response> {
  const url = new URL(request.url);
  const target = `http://127.0.0.1:${port}${url.pathname}${url.search}`;

  const headers = new Headers();
  for (const [key, value] of request.headers) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'host') continue;
    // 不要让上游压缩：压缩过的 HTML 没法塞脚本，本地回环也不需要省这一下
    if (lower === 'accept-encoding') continue;
    headers.set(key, value);
  }
  headers.set('host', `127.0.0.1:${port}`);
  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', 'http');
  headers.set('x-forwarded-for', '127.0.0.1');
  headers.set('accept-encoding', 'identity');

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    // 请求体一次读完再转发，不用流：回环上不值得为省这点内存冒险 —— 上游如果先回了
    // 401/404 就不读 body 直接关连接，边写边转发会让 fetch 直接失败（表现为 502
    // "fetch failed"，而真正的状态码是 401）。
    const body = Buffer.from(await request.arrayBuffer());
    init.body = body;
    headers.delete('content-length');
    headers.set('content-length', String(body.length));
  }

  const upstream = await fetch(target, init);

  const responseHeaders = new Headers();
  // set-cookie 要单独搬：Headers 迭代时会把多条 Set-Cookie 合并成一行逗号分隔的字符串，
  // 客户端只认第一条 —— 登录（NextAuth 一次下 csrf-token 和 callback-url 两个 cookie）
  // 就会因为丢 cookie 而反复失败。
  const setCookies = upstream.headers.getSetCookie?.() ?? [];
  for (const [key, value] of upstream.headers) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower === 'set-cookie') continue;
    responseHeaders.append(key, value);
  }
  for (const cookie of setCookies) responseHeaders.append('set-cookie', cookie);

  const type = upstream.headers.get('content-type') ?? '';
  const encoded = upstream.headers.get('content-encoding');
  if (upstream.status === 200 && type.includes('text/html') && !encoded) {
    const html = await upstream.text();
    const body = injectToolbar(html);
    responseHeaders.delete('content-length');
    responseHeaders.set('content-length', String(new TextEncoder().encode(body).length));
    return new Response(body, {
      status: 200,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

function injectToolbar(html: string): string {
  if (html.includes('/__toolbar.js')) return html;
  const index = html.toLowerCase().lastIndexOf('</body>');
  if (index < 0) return html + TOOLBAR_TAG;
  return html.slice(0, index) + TOOLBAR_TAG + html.slice(index);
}
