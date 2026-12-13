'use strict';
/*
 * Servidor do Leilão da Liga
 *  - serve o jogo (public/index.html) e injeta o cliente que substitui o serviço da Claude
 *  - salas online por WebSocket (/ws)
 *  - guarda a lista de jogadores editada (data/)
 *
 * Variáveis de ambiente (todas opcionais):
 *   PORT       porta (por omissão 3000)
 *   HOST       interface (por omissão 0.0.0.0 = acessível na rede)
 *   ADMIN_KEY  palavra-passe para editar jogadores a partir de outro dispositivo
 *   DATA_DIR   pasta onde se guardam os dados (por omissão ./data)
 *   GRACE_MS   tempo (ms) que um jogador desligado mantém o lugar na sala (por omissão 6000)
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const GRACE_MS = parseInt(process.env.GRACE_MS, 10) || 6000;
const MAX_PEERS = 12;
const SHIM_TAG = '<script src="/liga-shim.js"></script>';

fs.mkdirSync(DATA, { recursive: true });

/* ---------- textos que só faziam sentido dentro da Claude ---------- */
const TEXT_PATCHES = [
  ['O modo online precisa da conta Claude e da página aberta pelo link partilhado. Abre-a assim e tenta outra vez.',
   'Não consegui ligar ao servidor do jogo. Verifica a ligação e tenta outra vez.'],
  ['Os teus amigos têm de abrir esta mesma página com a conta Claude deles e ter permissão de Contribuidor (botão Partilhar).',
   'Os teus amigos só precisam de abrir o endereço deste servidor e escrever o código da sala.'],
  ['Os teus amigos abrem esta mesma página, carregam em "Jogar online" e escrevem o código. Têm de ter a conta Claude e permissão de Contribuidor (botão Partilhar).',
   'Os teus amigos abrem este mesmo endereço, carregam em "Jogar online" e escrevem o código.']
];

/* ---------- ficheiros estáticos ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8'
};

let indexCache = { mtime: 0, raw: null, gz: null, applied: 0 };
function loadIndex() {
  const file = path.join(PUBLIC, 'index.html');
  const st = fs.statSync(file);
  if (indexCache.raw && indexCache.mtime === st.mtimeMs) return indexCache;
  let html = fs.readFileSync(file, 'utf8'), applied = 0;
  for (const [from, to] of TEXT_PATCHES) if (html.includes(from)) { html = html.split(from).join(to); applied++; }
  if (!html.includes('/liga-shim.js')) {
    html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + SHIM_TAG) : SHIM_TAG + html;
  }
  const raw = Buffer.from(html, 'utf8');
  indexCache = { mtime: st.mtimeMs, raw, gz: zlib.gzipSync(raw, { level: 9 }), applied };
  return indexCache;
}

function sendBuf(req, res, type, raw, gz) {
  const h = { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  if (gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { h['Content-Encoding'] = 'gzip'; h['Content-Length'] = gz.length; res.writeHead(200, h); return res.end(gz); }
  h['Content-Length'] = raw.length; res.writeHead(200, h); res.end(raw);
}

function serveStatic(req, res, pathname) {
  if (pathname === '/' || pathname === '/index.html') {
    try { const c = loadIndex(); return sendBuf(req, res, MIME['.html'], c.raw, c.gz); }
    catch (e) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Falta o ficheiro public/index.html'); }
  }
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { res.writeHead(400); return res.end(); }
  const file = path.normalize(path.join(PUBLIC, rel));
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Não encontrado'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------- administração e base de dados ---------- */
function isLocal(req) {
  if (req.headers['x-forwarded-for'] || req.headers['forwarded'] || req.headers['x-real-ip']) return false; // atrás de proxy: não confiar
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function isAdmin(req) {
  const k = String(req.headers['x-admin-key'] || '');
  if (ADMIN_KEY && k.length === ADMIN_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(ADMIN_KEY))) return true;
  return isLocal(req);
}
function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
  res.end(b);
}
const DB_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+){0,3}$/;
const dbFile = p => path.join(DATA, p.replace(/\//g, '__') + '.json');
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('demasiado grande'), { code: 'too_large' })); req.destroy(); } else ch.push(c); });
    req.on('end', () => resolve(Buffer.concat(ch).toString('utf8')));
    req.on('error', reject);
  });
}

/* ---------- guardar para sempre: copia a lista de jogadores para o GitHub ---------- */
let ghQueue = Promise.resolve();
async function pushGithub(name, text) {
  const repo = process.env.GITHUB_REPO, tok = process.env.GITHUB_TOKEN, branch = process.env.GITHUB_BRANCH || '';
  const url = 'https://api.github.com/repos/' + repo + '/contents/data/' + encodeURIComponent(name);
  const h = { Authorization: 'Bearer ' + tok, 'User-Agent': 'leilao-da-liga', Accept: 'application/vnd.github+json' };
  let sha;
  const g = await fetch(url + (branch ? '?ref=' + encodeURIComponent(branch) : ''), { headers: h });
  if (g.ok) sha = (await g.json()).sha;
  const body = { message: 'Atualizar jogadores [skip render]', content: Buffer.from(text).toString('base64') };
  if (sha) body.sha = sha;
  if (branch) body.branch = branch;
  const r = await fetch(url, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, h), body: JSON.stringify(body) });
  if (!r.ok) throw new Error('falhou o envio (' + r.status + ') - confirma GITHUB_TOKEN e GITHUB_REPO');
  console.log('Jogadores guardados no GitHub.');
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/health') return json(res, 200, { ok: true, salas: rooms.size });
  if (pathname === '/api/me') return json(res, 200, { canEdit: isAdmin(req) });
  if (pathname.startsWith('/api/db/')) {
    let p; try { p = decodeURIComponent(pathname.slice(8)); } catch (e) { return json(res, 400, { error: 'caminho inválido' }); }
    if (!DB_RE.test(p) || p.length > 64) return json(res, 400, { error: 'caminho inválido' });
    if (req.method === 'GET') {
      try { return json(res, 200, { exists: true, data: JSON.parse(fs.readFileSync(dbFile(p), 'utf8')) }); }
      catch (e) { return json(res, 200, { exists: false }); }
    }
    if (req.method === 'PUT') {
      if (!isAdmin(req)) return json(res, 403, { error: 'sem permissão', code: 'not_permitted' });
      try {
        const body = await readBody(req, 2 * 1024 * 1024);
        const data = JSON.parse(body);
        const f = dbFile(p), tmp = f + '.' + process.pid + '.tmp';
        const text = JSON.stringify(data);
        fs.writeFileSync(tmp, text); fs.renameSync(tmp, f);
        const gh = !!(process.env.GITHUB_TOKEN && process.env.GITHUB_REPO);
        if (gh) ghQueue = ghQueue.then(() => pushGithub(path.basename(f), text)).catch(e => console.error('GitHub:', e.message));
        return json(res, 200, { ok: true, permanente: gh });
      } catch (e) { return json(res, e.code === 'too_large' ? 413 : 400, { error: 'pedido inválido' }); }
    }
    return json(res, 405, { error: 'método não permitido' });
  }
  return json(res, 404, { error: 'não encontrado' });
}

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch (e) { res.writeHead(400); return res.end(); }
  if (pathname.startsWith('/api/')) { handleApi(req, res, pathname).catch(() => json(res, 500, { error: 'erro interno' })); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  serveStatic(req, res, pathname);
});

/* ---------- salas (WebSocket) ---------- */
const rooms = new Map(); // nome -> Map(peerId -> cliente)
const ROOM_RE = /^[a-z0-9][a-z0-9-]{2,31}$/;
const rid = n => crypto.randomBytes(n).toString('hex');

function peerList(name) {
  const r = rooms.get(name);
  return r ? [...r.values()].map(c => ({ peer: c.peer, presence: c.presence })) : [];
}
function sendTo(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcastPeers(name) {
  const r = rooms.get(name); if (!r) return;
  const msg = JSON.stringify({ t: 'peers', room: name, peers: peerList(name) });
  for (const c of r.values()) if (c.ws && c.ws.readyState === 1) c.ws.send(msg);
}
function removeClient(name, c) {
  clearTimeout(c.timer);
  const r = rooms.get(name); if (!r || r.get(c.peer) !== c) return;
  r.delete(c.peer);
  if (!r.size) rooms.delete(name); else broadcastPeers(name);
}
function sizeOk(v, max) { try { return JSON.stringify(v === undefined ? null : v).length <= max; } catch (e) { return false; } }

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

server.on('upgrade', (req, socket, head) => {
  let pathname = ''; try { pathname = new URL(req.url, 'http://x').pathname; } catch (e) {}
  if (pathname !== '/ws') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  const conn = { ws, mem: new Map(), tokens: 200, last: Date.now() };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const ack = (id, extra) => sendTo(ws, Object.assign({ t: 'ack', id }, extra || {}));
  const err = (id, code, msg) => sendTo(ws, { t: 'err', id, code, error: msg || code });

  ws.on('message', buf => {
    const now = Date.now();
    conn.tokens = Math.min(200, conn.tokens + (now - conn.last) / 10); conn.last = now; // 100 msg/s
    let m; try { m = JSON.parse(buf.toString('utf8')); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (conn.tokens < 1) return err(m.id, 'rate_limited', 'demasiados pedidos');
    conn.tokens -= 1;

    const name = typeof m.room === 'string' ? m.room : '';

    if (m.t === 'join') {
      if (!ROOM_RE.test(name)) return err(m.id, 'bad_room', 'nome de sala inválido');
      if (!sizeOk(m.presence, 8192)) return err(m.id, 'too_large');
      let r = rooms.get(name), c = r && m.peer && r.get(m.peer);
      if (c && c.tok === m.tok) { // volta a ligar-se (reconexão)
        clearTimeout(c.timer); c.timer = null;
        if (c.ws && c.ws !== ws) { try { c.ws.close(); } catch (e) {} }
        c.ws = ws;
        if (m.presence && Object.keys(m.presence).length) c.presence = m.presence;
      } else {
        if (r && r.size >= MAX_PEERS) return err(m.id, 'room_full', 'sala cheia');
        if (!r) { r = new Map(); rooms.set(name, r); }
        c = { peer: 'p' + rid(5), tok: rid(12), ws, presence: m.presence || {}, timer: null };
        r.set(c.peer, c);
      }
      conn.mem.set(name, c);
      ack(m.id, { peer: c.peer, tok: c.tok, peers: peerList(name) });
      broadcastPeers(name);
      return;
    }

    const c = conn.mem.get(name);
    if (!c) return err(m.id, 'not_joined', 'não estás nesta sala');

    if (m.t === 'presence') {
      if (!sizeOk(m.data, 8192)) return err(m.id, 'too_large');
      c.presence = (m.data && typeof m.data === 'object') ? m.data : {};
      ack(m.id); broadcastPeers(name);
    } else if (m.t === 'emit') {
      if (typeof m.type !== 'string' || m.type.length > 40) return err(m.id, 'bad_event');
      const out = JSON.stringify({ t: 'ev', room: name, type: m.type, peer: c.peer, data: m.data });
      const r = rooms.get(name);
      if (r) for (const o of r.values()) if (o !== c && o.ws && o.ws.readyState === 1) o.ws.send(out);
      ack(m.id);
    } else if (m.t === 'leave') {
      conn.mem.delete(name); removeClient(name, c);
    }
  });

  ws.on('close', () => {
    for (const [name, c] of conn.mem) {
      if (c.ws !== ws) continue; // já foi reassumido por outra ligação
      c.ws = null;
      c.timer = setTimeout(() => removeClient(name, c), GRACE_MS);
    }
    conn.mem.clear();
  });
  ws.on('error', () => {});
});

const hb = setInterval(() => {
  for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) {} }
}, 20000);
wss.on('close', () => clearInterval(hb));

/* ---------- arranque ---------- */
server.listen(PORT, HOST, () => {
  let applied = 0; try { applied = loadIndex().applied; } catch (e) { console.error('AVISO: falta public/index.html'); }
  console.log('\n  Leilão da Liga — servidor ligado\n');
  console.log('  Neste computador:   http://localhost:' + PORT + '/');
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const list of Object.values(os.networkInterfaces()))
      for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log('  Na tua rede (wifi): http://' + i.address + ':' + PORT + '/');
  }
  console.log('\n  Editar jogadores:   abre o jogo neste computador (localhost)' + (ADMIN_KEY ? ' ou usa ?admin=<ADMIN_KEY> noutro dispositivo' : ''));
  console.log('  Dados guardados em: ' + DATA);
  console.log('  Guardar para sempre: ' + (process.env.GITHUB_TOKEN && process.env.GITHUB_REPO ? 'ligado (GitHub: ' + process.env.GITHUB_REPO + ')' : 'desligado (ver README)'));
  if (applied < TEXT_PATCHES.length) console.log('  (nota: ' + (TEXT_PATCHES.length - applied) + ' texto(s) do jogo não foram adaptados — a versão do jogo mudou, nada de grave)');
  console.log('\n  Para parar: Ctrl+C\n');
});
server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error('\nA porta ' + PORT + ' já está a ser usada. Tenta outra: PORT=3001 node server.js\n');
  else console.error(e);
  process.exit(1);
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { console.log('\nA desligar…'); try { wss.close(); } catch (e) {} server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); });
