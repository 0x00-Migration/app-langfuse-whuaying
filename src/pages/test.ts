// 应用自带的测试上报页（原项目没有）：不用翻 Langfuse 的 API 文档，填上密钥点一下，
// 就能往本机这个实例打一条调用链，再去界面里看它出现。
// 走的是 Langfuse 的公开接口 POST /api/public/ingestion（Basic 认证：public key 当用户名、
// secret key 当密码），与上游文档给的上报方式一致。
const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 28px;
    font: 14px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    color: #111827; background: #f6f7f9;
  }
  .wrap { max-width: 880px; margin: 0 auto; }
  header { display: flex; align-items: baseline; gap: 12px; margin-bottom: 6px; }
  h1 { font-size: 18px; font-weight: 650; margin: 0; letter-spacing: -0.01em; }
  header a { font-size: 13px; color: #2563eb; text-decoration: none; }
  .hint { color: #6b7280; margin: 0 0 20px; font-size: 13px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start; }
  @media (max-width: 760px) { .grid { grid-template-columns: 1fr; } }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px 18px; }
  .card h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: #6b7280; margin: 0 0 12px; }
  label { display: block; font-size: 12px; font-weight: 550; color: #374151; margin: 0 0 4px; }
  input, textarea, select {
    width: 100%; font: inherit; font-size: 13px; color: inherit;
    padding: 7px 9px; border: 1px solid #d1d5db; border-radius: 7px; background: #fff;
  }
  input:focus, textarea:focus, select:focus { outline: 2px solid #bfdbfe; border-color: #93c5fd; }
  .field { margin-bottom: 12px; }
  .row { display: flex; gap: 10px; }
  .row > * { flex: 1; }
  button {
    font: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
    padding: 8px 14px; border-radius: 8px; border: 1px solid transparent;
    background: #111827; color: #fff;
  }
  button.ghost { background: transparent; color: #374151; border-color: #d1d5db; font-weight: 500; }
  button:disabled { opacity: .55; cursor: default; }
  .out { font: 12px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-word; }
  .ok { color: #047857; font-weight: 600; }
  .err { color: #b91c1c; font-weight: 600; }
  .trace { margin-top: 10px; font-size: 12px; color: #4b5563; }
  .trace code { background: #f3f4f6; padding: 2px 6px; border-radius: 5px; }
  ol { margin: 0; padding-left: 18px; color: #4b5563; font-size: 13px; }
  ol li { margin-bottom: 5px; }
  @media (prefers-color-scheme: dark) {
    body { color: #e5e7eb; background: #0f1013; }
    .card { background: #16181d; border-color: #262a33; }
    .hint, .card h2, ol, .trace { color: #9aa2b1; }
    label { color: #c9cfda; }
    input, textarea, select { background: #0f1013; border-color: #343a46; color: #e5e7eb; }
    button { background: #e5e7eb; color: #111827; }
    button.ghost { background: transparent; color: #c9cfda; border-color: #343a46; }
    .trace code { background: #22262e; }
    .ok { color: #34d399; }
    .err { color: #f87171; }
  }
`;

export const testPage = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>测试上报 · Langfuse</title>
<style>${STYLE}</style></head><body><div class="wrap">
<header><h1>测试上报</h1><a href="/">← 回到 Langfuse</a></header>
<p class="hint">往本机这个 Langfuse 实例打一条调用链。密钥在 Langfuse 的「设置 → 项目 → API Keys」里；
还没有的话，先在界面上注册账号、建一个项目，它会直接给你一对。</p>

<div class="grid">
  <div class="card">
    <h2>连接</h2>
    <div class="field"><label for="pk">Public key</label><input id="pk" placeholder="pk-lf-…" autocomplete="off" spellcheck="false"></div>
    <div class="field"><label for="sk">Secret key</label><input id="sk" placeholder="sk-lf-…" autocomplete="off" spellcheck="false"></div>

    <h2 style="margin-top:18px">这条调用链</h2>
    <div class="field"><label for="name">名字</label><input id="name" value="acde-smoke-test"></div>
    <div class="field"><label for="input">输入</label><textarea id="input" rows="2">今天天气怎么样？</textarea></div>
    <div class="field"><label for="output">输出</label><textarea id="output" rows="2">晴，26°C，适合出门。</textarea></div>
    <div class="row">
      <div class="field"><label for="model">模型</label><input id="model" value="gpt-4o-mini"></div>
      <div class="field"><label for="score">附带的评分</label>
        <select id="score"><option value="">不评分</option><option value="1">1（好）</option><option value="0.5">0.5</option><option value="0">0（差）</option></select>
      </div>
    </div>
    <div style="display:flex;gap:10px;margin-top:4px">
      <button id="send">上报一条调用链</button>
      <button id="clear" class="ghost">清空密钥</button>
    </div>
  </div>

  <div class="card">
    <h2>结果</h2>
    <div id="out" class="out">还没有上报。</div>
    <div id="trace" class="trace"></div>
    <h2 style="margin-top:18px">接下来</h2>
    <ol>
      <li>回到 Langfuse 界面，打开左边「Tracing → Traces」。</li>
      <li>刚上报的这条就在最上面，点开能看到 generation、输入输出和评分。</li>
      <li>提示词、数据集与评分都在同一个项目里，见 README 的验证步骤。</li>
    </ol>
  </div>
</div>
</div>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var out = $('out'), traceBox = $('trace');

  try {
    var saved = JSON.parse(localStorage.getItem('acde.langfuse.keys') || '{}');
    if (saved.pk) $('pk').value = saved.pk;
    if (saved.sk) $('sk').value = saved.sk;
  } catch (e) {}

  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 3) | 8).toString(16);
    });
  }

  function show(kind, html) {
    out.className = 'out ' + kind;
    out.innerHTML = html;
  }

  // 上报接口返回 207 只代表"收下了"，真正能查到要等 worker 把事件写进 ClickHouse。
  // 验收时最容易被这一步骗：切回界面没看见，就以为上报失败了。所以这里等它确实能查到再说完成。
  async function waitVisible(pk, sk, traceId, ms) {
    var deadline = Date.now() + (ms || 30000);
    while (Date.now() < deadline) {
      await new Promise(function (r) { setTimeout(r, 1500); });
      try {
        var res = await fetch('/api/public/traces/' + encodeURIComponent(traceId), {
          headers: { authorization: 'Basic ' + btoa(pk + ':' + sk) }
        });
        if (res.ok) return true;
      } catch (e) { /* 还没就绪，继续等 */ }
    }
    return false;
  }

  $('clear').onclick = function () {
    localStorage.removeItem('acde.langfuse.keys');
    $('pk').value = '';
    $('sk').value = '';
    show('', '密钥已清空。');
    traceBox.innerHTML = '';
  };

  $('send').onclick = async function () {
    var pk = $('pk').value.trim(), sk = $('sk').value.trim();
    if (!pk || !sk) { show('err', '先填 Public key 和 Secret key。'); return; }
    localStorage.setItem('acde.langfuse.keys', JSON.stringify({ pk: pk, sk: sk }));

    $('send').disabled = true;
    show('', '上报中…');
    traceBox.innerHTML = '';

    var traceId = uuid();
    var now = new Date().toISOString();
    var batch = [
      {
        id: uuid(), type: 'trace-create', timestamp: now,
        body: {
          id: traceId, timestamp: now, name: $('name').value,
          input: $('input').value, output: $('output').value,
          metadata: { source: 'acde-langfuse-test-page' },
          tags: ['acde', 'smoke-test']
        }
      },
      {
        id: uuid(), type: 'generation-create', timestamp: now,
        body: {
          id: uuid(), traceId: traceId, name: 'chat', model: $('model').value,
          startTime: now, endTime: new Date(Date.now() + 820).toISOString(),
          input: [{ role: 'user', content: $('input').value }],
          output: { role: 'assistant', content: $('output').value },
          usage: { input: 18, output: 24, total: 42, unit: 'TOKENS' }
        }
      }
    ];

    var score = $('score').value;
    if (score !== '') {
      batch.push({
        id: uuid(), type: 'score-create', timestamp: now,
        body: {
          id: uuid(), traceId: traceId, name: 'user-feedback',
          value: Number(score), dataType: 'NUMERIC',
          comment: '来自应用自带的测试页'
        }
      });
    }

    try {
      var res = await fetch('/api/public/ingestion', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Basic ' + btoa(pk + ':' + sk)
        },
        body: JSON.stringify({ batch: batch, metadata: { source: 'acde-test-page' } })
      });
      var text = await res.text();
      if (res.ok) {
        show('ok', 'HTTP ' + res.status + ' · 已上报，正在等它入库…');
        traceBox.innerHTML = 'trace id：<code>' + traceId + '</code><div style="margin-top:6px">服务端回应：'
          + text.slice(0, 400) + '</div>';
        var visible = await waitVisible(pk, sk, traceId);
        if (visible) {
          show('ok', 'HTTP ' + res.status + ' · 已上报，并且已经入库');
          traceBox.insertAdjacentHTML('afterbegin',
            '<div class="ok" style="margin-bottom:6px">现在回到「Tracing → Traces」就能看到这一条（最上面）。</div>');
        } else {
          show('ok', 'HTTP ' + res.status + ' · 已上报（还没查到，稍等十几秒再刷新 Traces）');
        }
      } else {
        show('err', 'HTTP ' + res.status);
        traceBox.innerHTML = '<div>' + text.slice(0, 600) + '</div>';
      }
    } catch (error) {
      show('err', '请求失败：' + (error && error.message ? error.message : error));
    } finally {
      $('send').disabled = false;
    }
  };
})();
</script>
</body></html>`;
