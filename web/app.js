// 浏览器端:WebSocket 收发帧,渲染对话流、工具块、权限审批。
// 文本(message)按 GitHub Flavored Markdown 渲染,代码块用 highlight.js 高亮。

const logEl = document.getElementById('log');
const inputEl = document.getElementById('input');
const sendBtn = document.getElementById('send');
const stopBtn = document.getElementById('stop');
const permsEl = document.getElementById('permissions');
const metaEl = document.getElementById('meta');

// —— 新增:侧栏 / 顶栏元素缓存 ——
const sessionCwdEl = document.getElementById('sessionCwd');
const sessionModelEl = document.getElementById('sessionModel');
const sessionToolsEl = document.getElementById('sessionTools');
const sessionMcpEl = document.getElementById('sessionMcp');
const sessionMcpRowEl = document.getElementById('sessionMcpRow');
const statusDotEl = document.getElementById('statusDot');
const topbarModelEl = document.getElementById('topbarModel');
const welcomeEl = document.getElementById('welcome');

let ws = null;
let busy = false;
const toolBlocks = new Map();  // tool_use_id -> { container, statusEl, bodyEl }

// ---------- Markdown 渲染配置 ----------
const RENDER_MIN_DELTA = 32;  // 流式增量 ≥ 此字符数,且处于安全边界时才渲染
let currentEl = null;          // 当前 assistant 文本容器
let currentWrap = null;        // 当前 msg 容器,用于切段时 flush
let currentBuffer = '';        // 当前 assistant 累积的原始 markdown
let lastRenderedLen = 0;

// marked v18: renderer.code 签名是 ({ text, lang, escaped }),返回完整 <pre><code>。
// 我们手动构造一个 hljs class 标记,等 flushAssistant 时再真正跑高亮。
const mdRenderer = new marked.Renderer();
mdRenderer.code = function ({ text, lang }) {
  const raw = (lang || '').trim().split(/\s+/)[0] || 'plaintext';
  const safeLang = /^[a-zA-Z0-9_+-]+$/.test(raw) ? raw : 'plaintext';
  return `<pre><code class="hljs language-${safeLang}">${escapeHtml(text)}</code></pre>\n`;
};
marked.setOptions({ renderer: mdRenderer, gfm: true, breaks: true, async: false });

const PURIFY_CFG = {
  ADD_ATTR: ['class', 'target', 'rel'],
  ADD_TAGS: ['details', 'summary'],
  FORBID_TAGS: ['style', 'iframe', 'object', 'embed', 'form'],
  FORBID_ATTR: ['onerror', 'onclick', 'onload', 'onmouseover', 'style'],
};

function isSafeBoundary(buf) {
  // 围栏代码块未闭合 → 不安全
  const fenceOpens = (buf.match(/^```[^\n]*$/gm) || []).length;
  if (fenceOpens % 2 !== 0) return false;
  // 段末双换行(空行分段落)
  if (/\n\n\s*$/.test(buf)) return true;
  // 句末标点 + 换行:可以认为一个语义单元结束
  if (/[.!?:;。！？」)]\s*\n$/.test(buf)) return true;
  return false;
}

function renderMarkdown(buf) {
  const raw = marked.parse(buf);
  return DOMPurify.sanitize(raw, PURIFY_CFG);
}

function applyMarkdown(el, html, withHighlight) {
  el.innerHTML = html;
  if (withHighlight) {
    el.querySelectorAll('pre code.hljs').forEach((c) => {
      if (!c.dataset.highlighted) hljs.highlightElement(c);
    });
  }
  scrollDown();
}

// ---------- 连接 ----------
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);

  ws.onopen = () => {
    setBusy(false);
    if (statusDotEl) {
      statusDotEl.classList.remove('status-dot--connecting', 'status-dot--err');
      statusDotEl.classList.add('status-dot--ok');
    }
  };
  ws.onclose = () => {
    metaEl.textContent = '连接已断开,3s 后重连…';
    if (statusDotEl) {
      statusDotEl.classList.remove('status-dot--ok');
      statusDotEl.classList.add('status-dot--err');
    }
    setTimeout(connect, 3000);
  };
  ws.onerror = () => ws.close();

  ws.onmessage = (ev) => {
    let frame;
    try {
      frame = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleFrame(frame);
  };
}

// ---------- 帧处理 ----------
function handleFrame(f) {
  // 切段时(任何非 text_delta),先把当前 assistant 段落 flush 掉再分发
  if (f.type !== 'text_delta' && currentEl) flushAssistant();

  switch (f.type) {
    case 'hello':
      metaEl.textContent = `工作目录: ${f.cwd}`;
      break;

    case 'system_init':
      metaEl.textContent = `工作目录: ${f.cwd} · 模型: ${f.model || '?'} · 工具: ${(f.tools || []).length} 个`;
      // —— 侧栏信息面板 + 顶栏模型名 ——
      if (sessionCwdEl)   sessionCwdEl.textContent   = f.cwd || '—';
      if (sessionModelEl) sessionModelEl.textContent = f.model || '—';
      if (sessionToolsEl) sessionToolsEl.textContent = `${(f.tools || []).length} 个`;
      if (topbarModelEl)  topbarModelEl.textContent  = f.model || 'Claude Code';
      if (f.mcpServers?.length) {
        sessionMcpRowEl.hidden = false;
        sessionMcpEl.textContent = f.mcpServers.map((m) => m.name).join(', ');
        appendSystem(`已加载 MCP: ${f.mcpServers.map((m) => m.name).join(', ')}`);
      } else {
        sessionMcpRowEl.hidden = true;
      }
      break;

    case 'turn_result':
      appendSystem(buildTurnSummary(f));
      break;

    case 'status':
      if (f.status) appendSystem(`状态: ${f.status}`);
      break;

    case 'permission_denied':
      appendSystem(`权限被拒: ${f.message || ''}`, 'error');
      break;

    case 'error':
      appendSystem(`错误: ${f.message}`, 'error');
      setBusy(false);
      break;

    case 'done':
      setBusy(false);
      if (f.aborted) appendSystem('已停止当前回合。');
      break;

    case 'text_delta':
      appendAssistantText(f.text);
      break;

    case 'tool_use':
      startToolBlock(f);
      break;

    case 'tool_progress':
      updateToolProgress(f);
      break;

    case 'tool_result':
      finishToolBlock(f);
      break;

    case 'permission_request':
      askPermission(f);
      break;

    default:
      break;
  }
}

// ---------- 渲染 ----------
function appendUser(text) {
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-user';
  wrap.innerHTML = `<div class="msg-role">你</div><div class="bubble"></div>`;
  wrap.querySelector('.bubble').textContent = text;
  logEl.appendChild(wrap);
  scrollDown();
}

function appendAssistantText(text) {
  if (!text) return;
  if (!currentEl) {
    const wrap = document.createElement('div');
    wrap.className = 'msg msg-assistant';
    wrap.innerHTML = `<div class="msg-role">Claude</div><div class="text"></div>`;
    logEl.appendChild(wrap);
    currentWrap = wrap;
    currentEl = wrap.querySelector('.text');
    currentBuffer = '';
    lastRenderedLen = 0;
  }
  currentBuffer += text;
  // 流式渲染条件:达到最小增量 + 处于安全边界(段落已结束)
  if (
    currentBuffer.length - lastRenderedLen >= RENDER_MIN_DELTA &&
    isSafeBoundary(currentBuffer)
  ) {
    applyMarkdown(currentEl, renderMarkdown(currentBuffer), false);
    lastRenderedLen = currentBuffer.length;
  } else if (!isSafeBoundary(currentBuffer)) {
    // 中间不安全态:避免半截 markdown 渲染错乱,先以纯文本兜底
    currentEl.textContent = currentBuffer;
  }
  // 其余情况:本轮未触发渲染,等下一次 delta 或 flush
}

function flushAssistant() {
  if (!currentEl) return;
  // 最终一轮:跑真正的高亮(代码块着色)
  applyMarkdown(currentEl, renderMarkdown(currentBuffer), true);
  currentEl = null;
  currentWrap = null;
  currentBuffer = '';
  lastRenderedLen = 0;
}

function startToolBlock(f) {
  const container = document.createElement('div');
  container.className = 'tool';
  const head = document.createElement('div');
  head.className = 'tool-head';
  head.innerHTML = `<span class="name">🔧 ${escapeHtml(f.name)}</span><span class="status" data-state="running">执行中…</span>`;
  const body = document.createElement('div');
  body.className = 'tool-body';
  body.innerHTML = renderMarkdown('```\n' + formatToolInput(f.input) + '\n```');
  head.addEventListener('click', () => container.classList.toggle('open'));
  container.appendChild(head);
  container.appendChild(body);
  logEl.appendChild(container);
  toolBlocks.set(f.id, { container, statusEl: head.querySelector('.status'), bodyEl: body, name: f.name });
  scrollDown();
}

function updateToolProgress(f) {
  const tb = toolBlocks.get(f.toolUseId);
  if (!tb) return;
  if (f.data) {
    // 进度行也按 markdown 渲染,方便内嵌代码/链接
    tb.bodyEl.innerHTML = renderMarkdown('```\n[进度] ' + (typeof f.data === 'string' ? f.data : JSON.stringify(f.data)) + '\n```');
    // 高亮本次插入的代码块
    tb.bodyEl.querySelectorAll('pre code.hljs').forEach((c) => {
      if (!c.dataset.highlighted) hljs.highlightElement(c);
    });
  }
  scrollDown();
}

function finishToolBlock(f) {
  const tb = toolBlocks.get(f.id);
  const content = f.content || '';
  const rendered = renderMarkdown('—— 结果 ——\n\n' + content);
  if (tb) {
    tb.statusEl.textContent = f.isError ? '失败' : '完成';
    if (f.isError) tb.container.classList.add('error');
    // 追加结果段落:用 .tool-result 容器便于样式区分
    const resultDiv = document.createElement('div');
    resultDiv.className = 'tool-result';
    resultDiv.innerHTML = rendered;
    resultDiv.querySelectorAll('pre code.hljs').forEach((c) => {
      if (!c.dataset.highlighted) hljs.highlightElement(c);
    });
    tb.bodyEl.appendChild(resultDiv);
    tb.container.classList.add('open');
  } else {
    // 没有对应 tool_use(例如续接会话回放),直接显示结果
    const container = document.createElement('div');
    container.className = 'tool' + (f.isError ? ' error' : '');
    container.innerHTML = `<div class="tool-head"><span class="name">📎 工具结果</span><span class="status">${f.isError ? '失败' : '完成'}</span></div><div class="tool-body">${rendered}</div>`;
    container.querySelectorAll('pre code.hljs').forEach((c) => {
      if (!c.dataset.highlighted) hljs.highlightElement(c);
    });
    container.querySelector('.tool-head').addEventListener('click', () => container.classList.toggle('open'));
    container.classList.add('open');
    logEl.appendChild(container);
  }
  scrollDown();
}

function askPermission(f) {
  const item = document.createElement('div');
  item.className = 'permission';
  item.innerHTML = `
    <div class="info">
      <div class="t">权限请求: ${escapeHtml(f.toolName)}</div>
      <div class="d">${escapeHtml(f.description || formatToolInput(f.input))}</div>
    </div>
    <div class="btns">
      <button class="btn btn-ok">允许</button>
      <button class="btn btn-deny">拒绝</button>
    </div>`;
  const [okBtn, denyBtn] = item.querySelectorAll('button');
  const respond = (decision) => {
    send({ type: 'permission_response', id: f.id, decision });
    item.remove();
  };
  okBtn.addEventListener('click', () => respond('allow'));
  denyBtn.addEventListener('click', () => respond('deny'));
  permsEl.appendChild(item);
}

function appendSystem(text, cls = 'system') {
  const el = document.createElement('div');
  el.className = `msg ${cls}`;
  el.textContent = text;
  logEl.appendChild(el);
  scrollDown();
}

// ---------- 工具函数 ----------
function send(obj) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function setBusy(b) {
  busy = b;
  sendBtn.disabled = b;
  stopBtn.disabled = !b;
  inputEl.disabled = false;
}

function scrollDown() {
  logEl.scrollTop = logEl.scrollHeight;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatToolInput(input) {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  return JSON.stringify(input, null, 2);
}

function buildTurnSummary(f) {
  const parts = [];
  parts.push(`${f.numTurns ?? '?'} 轮`);
  if (f.costUsd != null) parts.push(`$${Number(f.costUsd).toFixed(4)}`);
  if (f.durationMs != null) parts.push(`${(f.durationMs / 1000).toFixed(1)}s`);
  return `回合结束 · ${parts.join(' · ')}`;
}

// ---------- 交互绑定 ----------
function doSend() {
  const text = inputEl.value.trim();
  if (!text || busy) return;
  // —— 欢迎区首次发消息后消失 ——
  if (welcomeEl && welcomeEl.parentNode) welcomeEl.remove();
  appendUser(text);
  send({ type: 'user_message', text });
  setBusy(true);
  inputEl.value = '';
  autoGrow();
}

sendBtn.addEventListener('click', doSend);
stopBtn.addEventListener('click', () => send({ type: 'stop' }));
inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    doSend();
  }
});
inputEl.addEventListener('input', autoGrow);

function autoGrow() {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 160) + 'px';
}

// ---------- 新增交互:suggest-card / 折叠 / 清空 ----------
document.querySelectorAll('.suggest-card').forEach((b) => {
  b.addEventListener('click', () => {
    inputEl.value = b.dataset.prompt || b.textContent.trim();
    autoGrow();
    inputEl.focus();
  });
});

const sidebarToggleEl = document.getElementById('sidebarToggle');
sidebarToggleEl?.addEventListener('click', () => {
  document.querySelector('.app')?.classList.toggle('sidebar-collapsed');
});

document.getElementById('clearBtn')?.addEventListener('click', () => {
  [...logEl.children].forEach((c) => { if (c.id !== 'welcome') c.remove(); });
  currentEl = null;
  currentWrap = null;
  currentBuffer = '';
  lastRenderedLen = 0;
  toolBlocks.clear();
  permsEl.innerHTML = '';
  if (welcomeEl && !welcomeEl.isConnected) logEl.prepend(welcomeEl);
});

connect();
