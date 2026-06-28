// CLI 入口:解析参数,启动服务,可选自动开浏览器。

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { startServer } from './server.js';

function parseArgs(argv) {
  const opts = { port: 1717, cwd: process.cwd(), open: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--port':
      case '-p':
        opts.port = Number(argv[++i]) || opts.port;
        break;
      case '--cwd':
        opts.cwd = path.resolve(argv[++i] || opts.cwd);
        break;
      case '--no-open':
        opts.open = false;
        break;
      case '--help':
      case '-h':
        printHelp();
        process.exit(0);
        break;
      default:
        if (a?.startsWith('--')) {
          console.warn(`[windowcode] 未知参数: ${a}`);
        }
    }
  }
  return opts;
}

function printHelp() {
  console.log(`
windowcode — 把 Claude Code 的界面放到浏览器端

用法:
  windowcode [options]

选项:
  -p, --port <n>   服务端口 (默认 1717)
  --cwd <dir>      Claude Code 工作目录 (默认当前目录)
  --no-open        不自动打开浏览器
  -h, --help       显示帮助

环境要求:
  本机需已安装并登录 Claude Code (claude CLI 可用),
  否则 SDK 无法驱动会话。
`);
}

async function openBrowser(url) {
  const platform = os.platform();
  const cmd =
    platform === 'darwin'
      ? `open "${url}"`
      : platform === 'win32'
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  try {
    const { exec } = await import('node:child_process');
    exec(cmd, () => {});
  } catch {
    /* 忽略,用户可手动打开 */
  }
}

export async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!fs.existsSync(opts.cwd)) {
    console.error(`[windowcode] 工作目录不存在: ${opts.cwd}`);
    process.exit(1);
  }

  const { port, close } = await startServer({ port: opts.port, cwd: opts.cwd });
  const url = `http://127.0.0.1:${port}`;

  console.log('┌──────────────────────────────────────────────┐');
  console.log('│  windowcode 已启动                            │');
  console.log(`│  浏览器:  ${url}`);
  console.log(`│  工作目录: ${opts.cwd}`);
  console.log('│  按 Ctrl+C 退出                                │');
  console.log('└──────────────────────────────────────────────┘');

  if (opts.open) openBrowser(url);

  const shutdown = () => {
    close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}