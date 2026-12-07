// 启动中 / 启动失败的页面。窗口打开就会拿到它（后端还没就绪时返回 503），
// 页面自己每两秒重载一次，等后端把四个服务和网页进程拉起来。
const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 32px 28px;
    font: 14px/1.65 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    color: #111827; background: #f9fafb;
  }
  .wrap { max-width: 760px; margin: 0 auto; }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 22px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #f59e0b; }
  .dot.spin { animation: pulse 1.4s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .25; } }
  h1 { font-size: 17px; font-weight: 600; margin: 0; letter-spacing: -0.01em; }
  .hint { color: #6b7280; margin: 0 0 18px; }
  .log {
    background: #fff; border: 1px solid #e5e7eb; border-radius: 10px;
    padding: 14px 16px; max-height: 42vh; overflow: auto;
    font: 12px/1.7 ui-monospace, SFMono-Regular, Menlo, monospace; color: #374151;
  }
  .log div { white-space: pre-wrap; word-break: break-word; }
  .log .last { color: #111827; }
  .fail { color: #b91c1c; font-weight: 600; }
  .foot { margin-top: 16px; color: #9ca3af; font-size: 12px; }
  @media (prefers-color-scheme: dark) {
    body { color: #e5e7eb; background: #0f1013; }
    .log { background: #16181d; border-color: #262a33; color: #b6bcc8; }
    .log .last { color: #f3f4f6; }
    .hint { color: #8b93a1; }
  }
`;

const escape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function page(title: string, hint: string, body: string, extra = ''): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>${STYLE}</style></head><body><div class="wrap">
<div class="brand"><span class="dot spin"></span><h1>${escape(title)}</h1></div>
<p class="hint">${hint}</p>${body}${extra}</div></body></html>`;
}

export function waitingPage(lines: string[]): Response {
  const recent = lines.slice(-18);
  const body = `<div class="log">${recent
    .map((line, index) => `<div class="${index === recent.length - 1 ? 'last' : ''}">${escape(line)}</div>`)
    .join('')}</div>
<p class="foot">Langfuse 的四个随包服务（PostgreSQL、ClickHouse、Redis、MinIO）第一次启动要初始化，
大约一到两分钟。这个页面每两秒自己刷新。</p>`;
  return new Response(page('Langfuse 正在启动', '正在把随包的服务拉起来…', body), {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function errorPage(message: string, lines: string[]): Response {
  const body = `<div class="log"><div class="fail">${escape(message)}</div>${lines
    .slice(-24)
    .map((line) => `<div>${escape(line)}</div>`)
    .join('')}</div>
<p class="foot">启动失败时后端会把已经拉起的进程停掉。<code>/__logs</code> 里有完整的日志。</p>`;
  return new Response(page('Langfuse 没能启动', '下面是后端最后做的事：', body), {
    status: 500,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function textPage(text: string, status = 200): Response {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}
