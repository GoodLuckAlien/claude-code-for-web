// HTTP + WebSocket 服务:HTTP 提供 web 静态页面,WebSocket 双向收发帧。
// 一个浏览器连接对应一个 CodeSession(Claude Code 会话)。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { CodeSession } from './session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, '..', 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * @param {{ port: number, cwd: string }} opts
 * @returns {Promise<{ close: () => void, port: number }>}
 */
export function startServer({ port, cwd }) {
  return new Promise((resolve, reject) => {
    const httpServer = http.createServer((req, res) => serveStatic(req, res));

    const wss = new WebSocketServer({ server: httpServer });

    wss.on('connection', (ws) => {
      const session = new CodeSession({
        cwd,
        onFrame: (frame) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(frame)),
      });

      ws.send(
        JSON.stringify({
          type: 'hello',
          cwd,
          message: '已连接,Claude Code 工作目录已就绪。',
        }),
      );

      ws.on('message', async (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          ws.send(JSON.stringify({ type: 'error', message: '消息不是合法 JSON' }));
          return;
        }

        switch (msg.type) {
          case 'user_message':
            await session.send(msg.text || '');
            break;
          case 'permission_response':
            session.resolvePermission(msg.id, msg.decision);
            break;
          case 'stop':
            session.stop();
            break;
          default:
            ws.send(JSON.stringify({ type: 'error', message: `未知消息类型: ${msg.type}` }));
        }
      });

      ws.on('close', () => session.stop());
    });

    httpServer.on('error', reject);
    httpServer.listen(port, () => {
      const addr = httpServer.address();
      resolve({
        port: typeof addr === 'object' ? addr.port : port,
        close: () => {
          wss.close();
          httpServer.close();
        },
      });
    });
  });

  function serveStatic(req, res) {
    let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    if (urlPath === '/') urlPath = '/index.html';
    // 防目录穿越
    const filePath = path.join(WEB_DIR, urlPath);
    if (!filePath.startsWith(WEB_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(data);
    });
  }
}