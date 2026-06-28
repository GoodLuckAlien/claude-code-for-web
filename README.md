# windowcode

把 Claude Code 的界面放到浏览器端,通过浏览器操作 Claude Code 的 CLI 工具。

```
┌─────────────┐   WebSocket(流式)   ┌──────────────────┐   Agent SDK    ┌──────────────┐
│  浏览器 UI   │  ←────────────────→ │   CLI (Node)      │  ←───────────→ │  Claude Code │
│ 消息/工具/审批 │                     │  会话管理/帧转发   │                │ (skills/MCP) │
└─────────────┘                      └──────────────────┘                 └──────────────┘
                                              │ cwd 指定独立工作目录
                                       继承 ~/.claude 全局配置
```

## 它做什么

- **CLI ↔ 浏览器双向桥接**:浏览器输入消息 → CLI 驱动 Claude Code → 流式回传(逐字文本、工具调用、工具结果)。
- **独立工作环境**:`--cwd` 指定 Claude Code 的工作目录,文件操作限定在该范围。
- **全局能力直接复用**:默认加载本机 `~/.claude` 的 skills / MCP / CLAUDE.md,与交互式 CLI 一致,无需额外配置。
- **权限审批回灌**:危险工具调用(Edit/Write/Bash 等)在浏览器弹审批,人/bot 点允许或拒绝后回灌给 Claude Code。

## 前置要求

本机需已安装并登录 Claude Code(`claude` CLI 可用)。SDK 内部会启动 Claude Code 子进程,认证方式与 CLI 相同(OAuth / `ANTHROPIC_API_KEY` / Bedrock / Vertex)。

## 安装

```bash
cd windowcode
npm install
```

## 使用

```bash
# 在当前目录起服务并自动开浏览器
node bin/cli.js

# 指定端口与工作目录
node bin/cli.js --port 8080 --cwd /path/to/project

# 不自动开浏览器
node bin/cli.js --no-open
```

浏览器打开终端里打印的地址(默认 `http://127.0.0.1:1717`)即可开始对话。

## 浏览器交互

- **发送消息**:底部输入框,`Enter` 发送,`Shift+Enter` 换行。
- **Markdown 渲染**:Claude 文本按 GitHub Flavored Markdown 渲染(标题、列表、引用、表格、链接、行内/块级代码),代码块用 highlight.js 高亮(github-dark 主题)。流式期间使用 buffer + 安全边界,避免半截格式闪烁。
- **工具调用**:每轮工具调用显示为可折叠卡片(工具名 + 输入 + 结果)。工具输入与结果同样按 Markdown 渲染,内嵌的代码片段也会高亮。
- **权限审批**:危险操作会弹出「允许 / 拒绝」横条,点击后 Claude Code 才继续或放弃。
- **停止**:运行中可点「停止」中断当前回合。

## Vendor libraries

`web/vendor/` 包含前端依赖的预打包文件,**不要**直接编辑里面的内容。三个 JS + 一个 CSS:

| 文件 | 来源 |
|---|---|
| `web/vendor/marked.umd.min.js` | `node_modules/marked/lib/marked.umd.js` (Markdown 解析) |
| `web/vendor/purify.min.js` | `node_modules/dompurify/dist/purify.min.js` (XSS 净化) |
| `web/vendor/hljs.min.js` | `node_modules/highlight.js/lib/core.js` + `lib/languages/*.js` 合并(代码高亮) |
| `web/vendor/hljs-github-dark.css` | `node_modules/highlight.js/styles/github-dark.css` (代码块主题) |

升级依赖后重新生成 vendor:

```bash
npm install marked dompurify highlight.js

# 单文件直接复制
cp node_modules/marked/lib/marked.umd.js     web/vendor/marked.umd.min.js
cp node_modules/dompurify/dist/purify.min.js web/vendor/purify.min.js
cp node_modules/highlight.js/styles/github-dark.css web/vendor/hljs-github-dark.css

# hljs core + 选定的语种合并成一个文件(由 build 脚本完成)
node scripts/build-hljs-vendor.mjs
```

`scripts/build-hljs-vendor.mjs` 会从 `node_modules/highlight.js/lib/core.js` 出发,把 17 个常用语种(JS / TS / Python / Bash / Shell / JSON / Go / Rust / Java / C / C++ / SQL / YAML / Markdown / XML/HTML / CSS / Plaintext)各自包成 IIFE 并注册到一个 hljs 实例,输出为浏览器可加载的 `web/vendor/hljs.min.js`(`window.hljs`)。要新增语种,改 `scripts/build-hljs-vendor.mjs` 里的 `LANG_NAMES` 数组即可。

## 项目结构

```
windowcode/
├── bin/
│   └── cli.js            # CLI 入口(参数解析、启动服务、自动开浏览器)
├── core/
│   ├── main.js           # CLI 主流程
│   ├── server.js         # HTTP 静态服务 + WebSocket 双向帧
│   └── session.js        # Agent SDK 会话封装:流式归一化、权限回灌、多轮续接
├── web/
│   ├── index.html
│   ├── app.js            # 浏览器端:收发帧、Markdown 渲染对话流与审批
│   ├── style.css
│   └── vendor/           # marked / DOMPurify / highlight.js 预打包文件
├── scripts/
│   └── build-hljs-vendor.mjs   # 生成 web/vendor/hljs.min.js 的构建脚本
└── package.json
```

## 通信协议(WebSocket 帧)

浏览器 → CLI:

| type | 字段 | 说明 |
|------|------|------|
| `user_message` | `text` | 用户输入 |
| `permission_response` | `id`, `decision`('allow'\|'deny') | 审批回灌 |
| `stop` | — | 中断当前回合 |

CLI → 浏览器:

| type | 说明 |
|------|------|
| `hello` | 连接就绪,含 cwd |
| `system_init` | 会话初始化(cwd、model、tools、mcpServers) |
| `text_delta` | Claude 文本增量(逐字) |
| `tool_use` / `tool_progress` / `tool_result` | 工具调用生命周期 |
| `permission_request` | 请求浏览器审批某次工具调用 |
| `turn_result` | 回合结果(token/cost/耗时) |
| `done` / `error` | 回合结束或出错 |

## 实现要点

- **驱动方式**:用 `@anthropic-ai/claude-agent-sdk` 的 `query()` 而非裸 `claude -p` 子进程,可获得逐次动态权限回调 `canUseTool`、结构化流式事件、会话续接——这是「浏览器端可控操作」的关键。
- **多轮续接**:首轮后记录 `session_id`,后续消息以 `resume` 续接同一会话上下文。
- **配置不隔离、文件范围隔离**:`settingSources: ['user','project','local']` 保留全局 skills/MCP,仅靠 `cwd` 限定工作目录(如需更强边界可再加 `sandbox`/`permissions`)。

## 已知限制

- v1 一个浏览器连接对应一个 Claude Code 会话(不支持多会话/多标签)。
- 历史记录依赖 Claude Code 自身的会话持久化,前端不另存。
- 续接会话只读 `session_id`;复杂分叉(fork)未实现。