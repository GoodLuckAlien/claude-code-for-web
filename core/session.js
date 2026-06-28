// Claude Code 会话层:基于 Agent SDK,负责驱动 Claude Code、归一化流式事件、
// 处理权限审批回灌与多轮续接。
//
// 设计要点:
// - 默认加载本机全局配置(skills / MCP / CLAUDE.md),与交互式 CLI 一致。
// - cwd 指定独立工作目录;文件边界由 permissions/sandbox 控制(不单独依赖 cwd)。
// - 把 SDK 的各种 SDKMessage 归一化为对前端友好的「帧」(frame),解耦前后端。
// - canUseTool 回调把审批请求推到浏览器,异步等待人/bot 决策后回灌。

import { query } from '@anthropic-ai/claude-agent-sdk';

/** 权限审批等待默认超时(5 分钟)。 */
const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000;

export class CodeSession {
  /**
   * @param {{ cwd: string, onFrame: (frame: any) => void, onEnd?: () => void }} opts
   */
  constructor({ cwd, onFrame }) {
    this.cwd = cwd;
    this.onFrame = onFrame;
    this.sessionId = null;          // 续接用
    this._permIdSeq = 0;
    this._pendingPermissions = new Map(); // id -> (decision) => void
    this._abort = null;             // 当前回合的 AbortController
    this._busy = false;
  }

  get busy() {
    return this._busy;
  }

  /**
   * 发送一条用户消息,驱动 Claude Code 跑完一个回合并流式归一化输出。
   * @param {string} message
   */
  async send(message) {
    if (this._busy) {
      this.onFrame({ type: 'error', message: '当前已有回合在运行,请先停止' });
      return;
    }
    this._busy = true;
    this._abort = new AbortController();

    const options = {
      cwd: this.cwd,
      // 加载本机全局 + 项目 + 本地配置(skills / MCP / CLAUDE.md 自动可用)
      settingSources: ['user', 'project', 'local'],
      // 开启流式增量,前端可逐字渲染
      includePartialMessages: true,
      // 标准权限模式:危险操作走 canUseTool 回调
      permissionMode: 'default',
      // 权限审批回调:推到浏览器,异步等待回灌
      canUseTool: this._canUseTool.bind(this),
      // 中断信号
      signal: this._abort.signal,
    };

    if (this.sessionId) {
      // 多轮续接:在同一会话上下文里继续
      options.resume = this.sessionId;
    }

    try {
      const stream = query({ prompt: message, options });

      for await (const msg of stream) {
        this._captureSessionId(msg);
        for (const frame of normalize(msg)) {
          this.onFrame(frame);
        }
      }

      this.onFrame({ type: 'done', sessionId: this.sessionId });
    } catch (err) {
      if (this._abort.signal.aborted) {
        this.onFrame({ type: 'done', aborted: true, sessionId: this.sessionId });
      } else {
        this.onFrame({ type: 'error', message: err?.message || String(err) });
      }
    } finally {
      this._busy = false;
      this._abort = null;
    }
  }

  /** 中断当前回合。 */
  stop() {
    if (this._abort) this._abort.abort();
  }

  /** 浏览器对某次审批请求作出响应。 */
  resolvePermission(id, decision /* 'allow' | 'deny' */) {
    const cb = this._pendingPermissions.get(id);
    if (cb) cb(decision);
  }

  /** SDK 权限回调:把请求推到浏览器,异步等待。 */
  _canUseTool(toolName, input, ctx) {
    const id = ++this._permIdSeq;
    this.onFrame({
      type: 'permission_request',
      id,
      toolName,
      input,
      title: ctx?.title,
      description: ctx?.description,
    });
    // 注意:allow 时必须回传 updatedInput(=原 input)。
    // SDK 运行时用 union schema 校验:allow 分支要求 updatedInput 为 record,
    // 仅返回 { behavior: 'allow' } 会触发 ZodError(尽管 .d.ts 把 updatedInput 标为可选)。
    return this._awaitPermission(id, input, ctx?.signal);
  }

  _awaitPermission(id, input, signal) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (decision) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        this._pendingPermissions.delete(id);
        if (decision === 'allow') {
          resolve({ behavior: 'allow', updatedInput: input });
        } else {
          resolve({ behavior: 'deny', message: '用户在浏览器端拒绝了该工具调用' });
        }
      };

      const timer = setTimeout(() => finish('deny'), PERMISSION_TIMEOUT_MS);
      const onAbort = () => finish('deny');
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      this._pendingPermissions.set(id, finish);
    });
  }

  _captureSessionId(msg) {
    if (msg?.session_id && !this.sessionId) {
      this.sessionId = msg.session_id;
    }
  }
}

/**
 * 把 SDK 的 SDKMessage 归一化为前端帧数组。
 * 策略:用 stream_event 的 text delta 做逐字流,assistant 整包只取 tool_use,
 * user 消息取 tool_result,result 作为回合结束信息。
 */
function normalize(msg) {
  const frames = [];
  if (!msg || typeof msg !== 'object') return frames;

  switch (msg.type) {
    case 'system': {
      if (msg.subtype === 'init') {
        frames.push({
          type: 'system_init',
          cwd: msg.cwd,
          model: msg.model,
          tools: msg.tools,
          mcpServers: msg.mcp_servers,
          permissionMode: msg.permissionMode,
        });
      } else if (msg.subtype === 'permission_denied') {
        frames.push({ type: 'permission_denied', message: msg.message });
      } else if (msg.subtype === 'status') {
        frames.push({ type: 'status', status: msg.status });
      }
      break;
    }

    case 'stream_event': {
      const ev = msg.event;
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        frames.push({ type: 'text_delta', text: ev.delta.text });
      }
      break;
    }

    case 'assistant': {
      const blocks = msg.message?.content || [];
      for (const b of blocks) {
        if (b.type === 'tool_use') {
          frames.push({
            type: 'tool_use',
            id: b.id,
            name: b.name,
            input: b.input,
          });
        }
        // 文本块已由 stream_event 逐字推送过,这里不重复发
      }
      break;
    }

    case 'user': {
      const blocks = msg.message?.content || [];
      for (const b of blocks) {
        if (b.type === 'tool_result') {
          frames.push({
            type: 'tool_result',
            id: b.tool_use_id,
            content: stringifyToolResult(b.content),
            isError: !!b.is_error,
          });
        }
      }
      break;
    }

    case 'tool_progress': {
      frames.push({
        type: 'tool_progress',
        toolUseId: msg.tool_use_id,
        data: msg.data,
        message: msg.message,
      });
      break;
    }

    case 'result': {
      frames.push({
        type: 'turn_result',
        subtype: msg.subtype,
        sessionId: msg.session_id,
        costUsd: msg.total_cost_usd,
        usage: msg.usage,
        durationMs: msg.duration_ms,
        numTurns: msg.num_turns,
      });
      break;
    }

    default:
      // 其余事件(control 等)暂不转发,避免前端噪音
      break;
  }

  return frames;
}

function stringifyToolResult(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c?.type === 'text') return c.text;
        return JSON.stringify(c);
      })
      .join('\n');
  }
  return JSON.stringify(content, null, 2);
}
