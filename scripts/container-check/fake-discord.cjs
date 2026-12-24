/**
 * TEST ONLY, never part of the image (.dockerignore). Mounted into the container and loaded with NODE_OPTIONS=--require so the REAL bot can log in, become ready and
 * register its commands without a Discord account or token: the smallest REST + gateway stand-in that discord.js accepts. It proves nothing about real Discord.
 */
// NODE_OPTIONS reaches every node in the container and every thread of it. Install ONLY in the bot's main thread: not in the healthcheck's `node -e` (the port would
// already be taken) and not in tsx's loader thread (loading discord.js there deadlocks the startup).
if (require('node:worker_threads').isMainThread && (process.argv[1] || '').endsWith('packages/bot/src/main.ts')) install();
function install() {
const { createServer } = require('node:http');
const { createRequire } = require('node:module');
const appRequire = createRequire('/app/package.json');
const { DefaultRestOptions } = appRequire('discord.js');
const { WebSocketServer } = appRequire('ws');

const PORT = 4555;
const application = { id: '100000000000000001', flags: 0 };
const user = { id: application.id, username: 'container-check', discriminator: '0', avatar: null, bot: true };

const server = createServer((req, res) => {
  const json = (body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  req.resume().on('end', () => {
    if (req.url.endsWith('/gateway/bot')) return json({ url: `ws://127.0.0.1:${PORT}`, shards: 1, session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 } });
    if (req.method === 'PUT' && req.url.endsWith('/commands')) return json([]);
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"message":"fake Discord: not implemented","code":0}');
  });
});
new WebSocketServer({ server }).on('connection', (ws) => {
  let seq = 0;
  ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
  ws.on('message', (raw) => {
    const { op } = JSON.parse(raw.toString());
    if (op === 1) ws.send(JSON.stringify({ op: 11 }));
    if (op === 2) ws.send(JSON.stringify({ op: 0, t: 'READY', s: ++seq, d: { v: 10, user, application, guilds: [], session_id: 'check', resume_gateway_url: `ws://127.0.0.1:${PORT}` } }));
  });
});
server.listen(PORT, '127.0.0.1');
server.unref();                                                   // never keeps the bot process alive
DefaultRestOptions.api = `http://127.0.0.1:${PORT}/api`;
}
