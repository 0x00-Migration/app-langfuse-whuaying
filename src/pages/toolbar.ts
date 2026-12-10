// 塞进 Langfuse 页面右下角的小工具条：给随包的测试页和运行状态一个入口。
// 用一个 shadow root 装起来，免得和 Langfuse 自己的 Tailwind 样式打架。
// 这个文件同时把应用声明的 actions 注册给 `acde:actions`，总管（系统 agent）调
// acde.config.jsonc 里那三条时，由这里的处理函数应答。
// proxy.ts 会把它作为 <script src="/__toolbar.js" defer> 注入到每个 HTML 页面尾部。
export const toolbarScript = `(() => {
  if (window.__acdeToolbar) return;
  window.__acdeToolbar = true;

  function mount() {
    var host = document.createElement('div');
    host.setAttribute('data-acde-toolbar', '');
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483000;';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML = [
      '<style>',
      ':host{all:initial}',
      '.pill{display:flex;align-items:center;gap:2px;padding:4px;border-radius:999px;',
      'font:12px/1 ui-sans-serif,system-ui,-apple-system,sans-serif;',
      'background:rgba(17,24,39,.92);box-shadow:0 6px 20px rgba(0,0,0,.28);',
      'backdrop-filter:blur(6px);}',
      '.pill a{color:#e5e7eb;text-decoration:none;padding:6px 10px;border-radius:999px;white-space:nowrap}',
      '.pill a:hover{background:rgba(255,255,255,.14)}',
      '.tag{color:#8b93a1;padding:0 8px 0 6px;font-size:11px;letter-spacing:.04em}',
      '</style>',
      '<div class="pill">',
      '<span class="tag">DOPAME</span>',
      '<a href="/__test" title="应用自带的测试上报页">测试上报</a>',
      '<a href="/__logs" title="随包服务的启动日志">日志</a>',
      '<a href="/__diagnostics" title="下载诊断信息（密钥已打码）">诊断</a>',
      '</div>'
    ].join('');
    document.body.appendChild(host);
  }

  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount);

  // ------------------------------------------------------------ actions
  // acde:actions 的模块默认导出上才有 handle。
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 3) | 8).toString(16);
    });
  }

  async function postTrace(args) {
    var traceId = uuid();
    var now = new Date().toISOString();
    var body = {
      batch: [
        {
          id: uuid(), type: 'trace-create', timestamp: now,
          body: {
            id: traceId, timestamp: now,
            name: args.name || 'acde-agent-trace',
            input: args.input === undefined ? '来自总管的调用链' : args.input,
            output: args.output === undefined ? 'ok' : args.output,
            metadata: { source: 'acde-actions' }
          }
        },
        {
          id: uuid(), type: 'generation-create', timestamp: now,
          body: {
            id: uuid(), traceId: traceId, name: 'chat',
            model: args.model || 'gpt-4o-mini',
            startTime: now, endTime: new Date(Date.now() + 800).toISOString(),
            input: [{ role: 'user', content: args.input === undefined ? 'ping' : args.input }],
            output: { role: 'assistant', content: args.output === undefined ? 'pong' : args.output },
            usage: { input: 12, output: 16, total: 28, unit: 'TOKENS' }
          }
        }
      ]
    };
    var res = await fetch('/api/public/ingestion', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Basic ' + btoa(args.publicKey + ':' + args.secretKey)
      },
      body: JSON.stringify(body)
    });
    var text = await res.text();
    if (!res.ok) {
      throw new Error('HTTP ' + res.status + ': ' + text.slice(0, 200));
    }
    return { traceId: traceId, httpStatus: res.status, response: text.slice(0, 200) };
  }

  import('acde:actions').then(function (mod) {
    var m = mod.default || mod;
    if (!m || typeof m.handle !== 'function') return;

    m.handle('get_status', async function () {
      var res = await fetch('/__health');
      var json = await res.json();
      return {
        ok: true,
        output: {
          state: json.state,
          stage: json.stage,
          ports: json.ports,
          error: json.error
        }
      };
    });

    m.handle('report_trace', async function (args) {
      if (!args || !args.publicKey || !args.secretKey) {
        return { ok: false, error: '需要 publicKey 和 secretKey（Langfuse 的 Settings → API Keys）' };
      }
      var result = await postTrace(args);
      var score = typeof args.score === 'number' ? args.score : null;
      if (score !== null) {
        await fetch('/api/public/scores', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Basic ' + btoa(args.publicKey + ':' + args.secretKey)
          },
          body: JSON.stringify({
            traceId: result.traceId, name: 'agent-score', value: score, dataType: 'NUMERIC'
          })
        });
      }
      return { ok: true, output: result };
    });

    m.handle('open_test_page', async function () {
      location.assign('/__test');
      return { ok: true, output: { path: '/__test' } };
    });

    window.__acdeActionsReady = true;
  }).catch(function () {
    // 不在 acde 里跑（比如直接拿浏览器开）时装不上，忽略
  });
})();`;
