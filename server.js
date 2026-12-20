// 교육 웹앱10 서버: 정적 파일 + 01 퀴즈 생성기의 짧은 공유 링크(/s/abc1234)와 학생 결과 자동 제출 API.
// 외부 패키지 없이 Node 내장 모듈만 사용.
//
//   POST /api/share          { code, quizId }       -> { id, url, token }
//   GET  /s/:id                                      -> 문제지 화면 (apps/01.html + #quiz=<code>&s=<id>)
//   POST /api/results        { sid, result }        -> { ok: true }
//   GET  /api/results/:sid   x-quizlab-token: token -> { results: [...] }
//   POST /api/page           { app, title, html }   -> { id, url }   (03~10 앱 학습용 화면 공유)
//   GET  /p/:id                                      -> 저장한 학습용 HTML (sandbox: 사이트 저장소에 접근 불가)
//
// 데이터는 DATA_DIR(기본 ./data)/shares.json 에 저장. Railway에서는 Volume을 붙이고
// DATA_DIR을 그 경로로 지정해야 재배포 후에도 링크와 결과가 남음.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8080;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'shares.json');
const QUIZ_APP = path.join(ROOT, 'apps', '01.html');
// Vercel 등은 코드에 경로가 그대로 적힌 파일만 함수에 함께 묶음 → 웹앱 10종을 모두 적어 둠 (빠지면 02~10이 not found)
const BUNDLED_FILES = [
  path.join(ROOT, 'index.html'),
  path.join(ROOT, 'apps', '01.html'),
  path.join(ROOT, 'apps', '02.html'),
  path.join(ROOT, 'apps', '03.html'),
  path.join(ROOT, 'apps', '04.html'),
  path.join(ROOT, 'apps', '05.html'),
  path.join(ROOT, 'apps', '06.html'),
  path.join(ROOT, 'apps', '07.html'),
  path.join(ROOT, 'apps', '08.html'),
  path.join(ROOT, 'apps', '09.html'),
  path.join(ROOT, 'apps', '10.html'),
];

const MAX_CODE = 2 * 1024 * 1024;      // 공유 퀴즈 코드 최대 2MB
const MAX_BODY = 12 * 1024 * 1024;     // 학습용 HTML 공유(최대 10MB) 포함
const MAX_PAGE = 10 * 1024 * 1024;
const PAGE_DIR = path.join(DATA_DIR, 'pages');
const PAGE_LIMIT = { n: 30, ms: 10 * 60 * 1000 };   // IP당 10분에 30개
const MAX_RESULTS = 2000;              // 공유 링크 하나당 결과 수

// ---------- 저장소 ----------
let shares = {};
try { shares = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) || {}; } catch { shares = {}; }
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(shares));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) { console.error('save failed', e); }
  }, 300);
}

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
function newId(len = 7) {
  for (;;) {
    const b = crypto.randomBytes(len);
    let s = '';
    for (const x of b) s += ALNUM[x % ALNUM.length];
    if (!shares[s] && !fs.existsSync(path.join(PAGE_DIR, s + '.html'))) return s;
  }
}
const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
function sameToken(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- 공통 ----------
function origin(req) {
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return `${proto}://${host}`;
}
function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); } });
    req.on('error', reject);
  });
}

// ---------- API ----------
async function api(req, res, pathname) {
  if (req.method === 'POST' && pathname === '/api/share') {
    const { code, quizId } = await readJson(req);
    if (typeof code !== 'string' || !/^[zj][A-Za-z0-9_-]+$/.test(code) || code.length > MAX_CODE) return json(res, 400, { error: 'invalid code' });
    const id = newId();
    const token = crypto.randomBytes(24).toString('hex');
    shares[id] = { code, quizId: String(quizId || '').slice(0, 64), tokenHash: hashToken(token), createdAt: new Date().toISOString(), results: [] };
    save();
    return json(res, 200, { id, url: `${origin(req)}/s/${id}`, token });
  }
  if (req.method === 'POST' && pathname === '/api/page') {
    if (!rateOk(req)) return json(res, 429, { error: '잠시 후 다시 시도하세요 (요청이 너무 많습니다)' });
    const { app, title, html } = await readJson(req);
    if (typeof html !== 'string' || !html.trim()) return json(res, 400, { error: 'html 없음' });
    if (Buffer.byteLength(html) > MAX_PAGE) return json(res, 413, { error: '10MB보다 큽니다' });
    const id = newId();
    fs.mkdirSync(PAGE_DIR, { recursive: true });
    fs.writeFileSync(path.join(PAGE_DIR, id + '.html'), html);
    fs.writeFileSync(path.join(PAGE_DIR, id + '.json'), JSON.stringify({ app: String(app || '').slice(0, 8), title: String(title || '').slice(0, 200), createdAt: new Date().toISOString() }));
    return json(res, 200, { id, url: `${origin(req)}/p/${id}` });
  }
  if (req.method === 'POST' && pathname === '/api/results') {
    const { sid, result } = await readJson(req);
    const s = typeof sid === 'string' && shares[sid];
    if (!s) return json(res, 404, { error: 'unknown share' });
    if (!result || typeof result !== 'object' || result.app !== 'quizlab-result' || !result.student?.id) return json(res, 400, { error: 'invalid result' });
    const sidKey = String(result.student.id);
    s.results = s.results.filter(r => String(r.student?.id) !== sidKey);
    s.results.push(result);
    if (s.results.length > MAX_RESULTS) s.results = s.results.slice(-MAX_RESULTS);
    save();
    return json(res, 200, { ok: true });
  }
  const m = pathname.match(/^\/api\/results\/([A-Za-z0-9]{6,16})$/);
  if (req.method === 'GET' && m) {
    const s = shares[m[1]];
    const token = String(req.headers['x-quizlab-token'] || '');
    if (!s || !token || !sameToken(hashToken(token), s.tokenHash)) return json(res, 403, { error: 'forbidden' });
    return json(res, 200, { results: s.results });
  }
  return json(res, 404, { error: 'not found' });
}

// IP별 간단한 요청 제한 (공유 페이지 생성)
const hits = new Map();
function rateOk(req) {
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < PAGE_LIMIT.ms);
  if (list.length >= PAGE_LIMIT.n) { hits.set(ip, list); return false; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return true;
}

// 공유 학습용 화면: 누구나 올릴 수 있는 HTML이므로 sandbox(별도 출처)로 서비스 →
// 교수 브라우저에 저장된 API 키·기록(localStorage)을 읽을 수 없음. 대신 저장소는 메모리 대체본을 씀.
const STORAGE_SHIM = `<script>(function(){function M(){var d={};return{getItem:function(k){return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d={}},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}['localStorage','sessionStorage'].forEach(function(n){try{window[n].getItem('x')}catch(e){try{Object.defineProperty(window,n,{value:M(),configurable:true})}catch(_){}}})})();</script>`;
function pagePage(req, res, id) {
  let html;
  try { html = fs.readFileSync(path.join(PAGE_DIR, id + '.html'), 'utf8'); }
  catch { res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<meta charset="utf-8"><p style="font:16px sans-serif;padding:2rem">공유 링크를 찾을 수 없습니다. 링크가 만료되었거나 잘못되었습니다.</p>'); }
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + STORAGE_SHIM) : STORAGE_SHIM + html;
  res.setHeader('content-security-policy', 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads');
  send(req, res, Buffer.from(html, 'utf8'), 'text/html; charset=utf-8', 'no-cache');
}

// 짧은 링크: 퀴즈 생성기 HTML에 #quiz=...&s=... 를 미리 넣어 그대로 응답 (주소창은 /s/id 유지)
function sharePage(req, res, id) {
  const s = shares[id];
  if (!s) { res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<meta charset="utf-8"><p style="font:16px sans-serif;padding:2rem">공유 링크를 찾을 수 없습니다. 링크가 만료되었거나 잘못되었습니다.</p>'); }
  let html;
  try { html = fs.readFileSync(QUIZ_APP, 'utf8'); } catch { res.writeHead(500); return res.end('quiz app missing'); }
  const inject = `<script>history.replaceState(null,'',location.pathname+'#quiz=${s.code}&s=${id}');</script>`;
  html = html.replace(/<head[^>]*>/i, m => m + inject);
  send(req, res, Buffer.from(html, 'utf8'), 'text/html; charset=utf-8', 'no-store');
}

// ---------- 정적 파일 ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.zip': 'application/zip' };
const gzCache = new Map(); // 파일 경로 -> { mtime, gz }

function send(req, res, buf, type, cache = 'no-cache') {
  const headers = { 'content-type': type, 'cache-control': cache, 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', vary: 'Accept-Encoding' };
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '') && buf.length > 1024) {
    headers['content-encoding'] = 'gzip';
    buf = zlib.gzipSync(buf);
  }
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function staticFile(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(ROOT, rel));
  const base = path.basename(file);
  // 루트 밖, 숨김 파일, 서버·데이터 파일은 막음
  if (!file.startsWith(ROOT + path.sep) || rel.split('/').some(p => p.startsWith('.')) || file.startsWith(DATA_DIR) || ['server.js', 'package.json', 'build.py'].includes(base) && path.dirname(file) === ROOT) {
    res.writeHead(404); return res.end('not found');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const etag = `"${st.size.toString(36)}-${st.mtimeMs.toString(36)}"`;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag }); return res.end(); }
    const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && (/^(text|application\/(json|javascript))/.test(type) || type.startsWith('image/svg'));
    const headers = { 'content-type': type, 'cache-control': 'no-cache', etag, 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', vary: 'Accept-Encoding' };
    if (!gzip) {
      headers['content-length'] = st.size;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file).pipe(res);
    }
    // 큰 HTML(16MB)은 매번 압축하지 않도록 메모리에 압축본 보관
    const hit = gzCache.get(file);
    const done = gz => { headers['content-encoding'] = 'gzip'; headers['content-length'] = gz.length; res.writeHead(200, headers); res.end(req.method === 'HEAD' ? undefined : gz); };
    if (hit && hit.mtime === st.mtimeMs) return done(hit.gz);
    fs.readFile(file, (e, buf) => {
      if (e) { res.writeHead(500); return res.end(); }
      zlib.gzip(buf, { level: 6 }, (e2, gz) => {
        if (e2) { res.writeHead(500); return res.end(); }
        gzCache.set(file, { mtime: st.mtimeMs, gz });
        done(gz);
      });
    });
  });
}

// ---------- 서버 ----------
http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  try {
    if (pathname === '/health') { res.writeHead(200); return res.end('ok'); }
    if (pathname.startsWith('/api/')) return await api(req, res, pathname);
    const s = pathname.match(/^\/s\/([A-Za-z0-9]{6,16})\/?$/);
    if (s && (req.method === 'GET' || req.method === 'HEAD')) return sharePage(req, res, s[1]);
    const pg = pathname.match(/^\/p\/([A-Za-z0-9]{6,16})\/?$/);
    if (pg && (req.method === 'GET' || req.method === 'HEAD')) return pagePage(req, res, pg[1]);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    staticFile(req, res, pathname);
  } catch (e) {
    if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'server error' });
    else res.end();
  }
}).listen(PORT, () => console.log(`교육 웹앱10 server on :${PORT} (data: ${DATA_FILE})`));
