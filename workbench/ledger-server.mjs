// 资格台账的本地 HTTP 检查入口：GET /ledger 返回事件与分类快照，POST /ledger
// 追加一条台账事件（供外部联调/波形工具登记）。只监听 127.0.0.1。
import { createServer } from 'node:http';

export function createLedgerServer(ledger, { classify = null } = {}) {
  const server = createServer(async (req, res) => {
    try {
      if (req.url !== '/ledger') {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      if (req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ events: ledger.events, count: ledger.events.length, classification: classify ? classify() : null }));
        return;
      }
      if (req.method === 'POST') {
        const chunks = [];
        for await (const p of req) chunks.push(p);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const ev = ledger.record(body.kind ?? 'external-event', body.fields ?? body);
        res.setHeader('content-type', 'application/json');
        res.statusCode = 201;
        res.end(JSON.stringify({ ok: true, event: ev }));
        return;
      }
      res.statusCode = 405;
      res.end(JSON.stringify({ error: 'method not allowed' }));
    } catch (e) {
      res.statusCode = 422;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: e.message }));
    }
  });
  return server;
}

export function startLedgerServer(ledger, { port = 0, classify = null } = {}) {
  const server = createLedgerServer(ledger, { classify });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}
