/**
 * Front server for the E2E run, in place of nginx: serves /static/ straight from
 * the repo and proxies everything else to the app.
 *
 * Why: under WSL the repo lives on /mnt/c, where every file system call of nginx
 * (in WSL) costs ~2.5 ms over 9P: ~200 static files/s for all the browsers of a
 * run, while each app boot loads ~120 of them. Node reads the same files
 * natively, so the app (and Postgres) are the only shared resources left.
 *
 * It also plays the content site, like misc/nginx_local's content block: uploads
 * served on [CONTENT] ORIGIN of server.ini (http://127.0.0.1:8809, another site
 * than the app's localhost), private folders only with a URL signed by the app.
 *
 *   node tests/e2e/frontServer.mjs          (started by playwright.config.mjs)
 *   E2E_FRONT_PORT=8808  E2E_APP_URL=http://127.0.0.1:9876
 *
 * Several app processes, like nginx in production (round robin):
 *   E2E_APP_URL=http://127.0.0.1:9876,http://127.0.0.1:9877   one request each, in turn
 *   E2E_WS_PORT=9888 E2E_WS_TARGETS=9890,9891                 the websocket port /config gives
 *       (ws://localhost:9888 in DEBUG) is then this server's: each connection goes to the next
 *       instance's websocket port (a plain TCP relay; the instances run with --ws-port 9890..)
 * Without E2E_WS_PORT the websocket doesn't go through here: the client connects to the app.
 */
import http from 'node:http';
import net from 'node:net';
import { createReadStream, readFileSync } from 'node:fs';
import { stat, readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const STATIC_ROOT = path.join(ROOT, 'static');
const ATTACHMENTS_ROOT = path.join(STATIC_ROOT, 'attachments');
const PORT = Number(process.env.E2E_FRONT_PORT || 8808);
const APPS = (process.env.E2E_APP_URL || 'http://127.0.0.1:9876').split(',').map((u) => new URL(u.trim()));
let turn = 0;
const nextApp = () => APPS[turn++ % APPS.length];

const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
    '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.webm': 'video/webm',
    '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
    '.pdf': 'application/pdf', '.webmanifest': 'application/manifest+json',
};

/** [CONTENT] of server.ini, the config the app runs with. */
function readContentConfig() {
    let ini = '';
    try { ini = readFileSync(path.join(ROOT, 'server.ini'), 'utf8'); } catch { /* no config: no content site */ }
    const section = ini.split(/^\[/m).find((s) => s.startsWith('CONTENT]')) || '';
    // [ \t], not \s: an empty value must not run into the next line
    const get = (key) => (section.match(new RegExp(`^${key}[ \\t]*=[ \\t]*(.*?)[ \\t]*\\r?$`, 'm')) || [])[1] || '';
    return { origin: get('ORIGIN').replace(/\/$/, ''), secret: get('SECRET') };
}
const CONTENT = readContentConfig();

// Same headers as the content site's nginx block (misc/nginx_local): every response
// sandboxed (an opaque origin, no scripts), but PDFs (a sandboxed document can't
// render them, and the drive frames them).
const FRAME_ANCESTORS = `frame-ancestors http://localhost:${PORT} http://localhost:808`;
const SANDBOX = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; "
    + `style-src 'unsafe-inline'; font-src 'self' data:; ${FRAME_ANCESTORS}`;
const PRIVATE = /^\/[^/]+\//;   // in a folder = private, as misc/nginx_* (routes/attachments.py)

function contentHeaders(pathname) {
    return {
        'Content-Security-Policy': /\.pdf$/i.test(pathname) ? FRAME_ANCESTORS : SANDBOX,
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Access-Control-Allow-Origin': '*',
        'Referrer-Policy': 'no-referrer',
    };
}

/** nginx secure_link: s = base64url(md5(`${e}${uri} ${secret}`)); 403 if wrong, 410 once expired. */
function signatureStatus(pathname, query) {
    const e = query.get('e'), s = query.get('s');
    if (!e || !s) return 403;
    const expected = createHash('md5').update(`${e}${pathname} ${CONTENT.secret}`).digest('base64url');
    if (s !== expected) return 403;
    return Number(e) < Date.now() / 1000 ? 410 : 200;
}

// Keep-alive to the app: no TCP handshake (through the WSL relay) per request.
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

/** Serves `file`, which must be under `root`, with `headers` added. */
async function serveFile(req, res, file, root, headers = {}) {
    let info = null;
    if (file.startsWith(root + path.sep)) {
        info = await stat(file).catch(() => null);
    }
    if (!info?.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain', ...headers });
        res.end('Not Found');
        return;
    }
    // Same caching headers as nginx: ETag + Last-Modified (+ the caller's Cache-Control).
    const etag = `"${Math.floor(info.mtimeMs / 1000).toString(16)}-${info.size.toString(16)}"`;
    const lastModified = new Date(Math.floor(info.mtimeMs / 1000) * 1000).toUTCString();
    const since = Date.parse(req.headers['if-modified-since'] || '');
    if (req.headers['if-none-match'] === etag
        || (!req.headers['if-none-match'] && since >= Math.floor(info.mtimeMs / 1000) * 1000)) {
        res.writeHead(304, { ETag: etag, 'Last-Modified': lastModified, ...headers });
        res.end();
        return;
    }
    res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': info.size,
        'Last-Modified': lastModified,
        ETag: etag,
        ...headers,
    });
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    // pipeline, not pipe: a read error (file replaced since the stat) must not crash
    // the server, and a closed tab must close the file.
    pipeline(createReadStream(file), res, () => {});
}

function proxy(req, res) {
    const APP = nextApp();
    const upstream = http.request({
        host: APP.hostname, port: APP.port, method: req.method, path: req.url,
        headers: req.headers, agent,
    }, (appRes) => {
        res.writeHead(appRes.statusCode, appRes.rawHeaders);
        pipeline(appRes, res, () => {});
    });
    // A tab closed mid-request: abort the upstream one too, or its unread response
    // keeps one of the agent's sockets for good (and once all 64 are taken, every
    // request waits).
    res.on('close', () => {
        if (!res.writableFinished) upstream.destroy();
    });
    upstream.on('error', (e) => {
        if (res.destroyed) return;   // the abort above
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end(`front server: the app at ${APP.origin} is unreachable (${e.code || e.message})`);
    });
    req.pipe(upstream);
}

/** Vesta's /templates (every static/templates/*.html as {file name: markup}), read here from the
 *  repo: in DEBUG the app rebuilds it from /mnt/c (~200 stats over 9P, 0.4 s) and its single
 *  thread serves nothing meanwhile. Read on every request: an edited template shows up at once. */
async function serveTemplates(req, res) {
    const folder = path.join(STATIC_ROOT, 'templates');
    const names = (await readdir(folder)).filter((n) => n.endsWith('.html')).sort();
    const bundle = {};
    await Promise.all(names.map(async (n) => { bundle[n] = await readFile(path.join(folder, n), 'utf8'); }));
    const body = JSON.stringify(Object.fromEntries(names.map((n) => [n, bundle[n]])));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache',
        'Content-Length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
}

/** The request's decoded path and query, or null (and a 400 sent) if it doesn't parse. */
function parse(req, res) {
    try {
        const url = new URL(req.url, 'http://x');
        return { pathname: decodeURIComponent(url.pathname), query: url.searchParams };
    } catch {
        res.writeHead(400);
        res.end();
        return null;
    }
}

const fail = (res) => (e) => {
    if (!res.headersSent) res.writeHead(500);
    res.end(String(e));
};

const server = http.createServer((req, res) => {
    const url = parse(req, res);
    if (!url) return;
    const { pathname } = url;
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (read && pathname.startsWith('/static/attachments/') && CONTENT.origin) {
        // Like nginx: uploads aren't served from the app's origin; old links go
        // through the app (access check, then a redirect to the content site).
        res.writeHead(302, { Location: `/attachment?path=${encodeURIComponent(pathname.slice('/static/attachments/'.length))}` });
        res.end();
    } else if (read && pathname === '/templates') {
        serveTemplates(req, res).catch(fail(res));
    } else if (read && pathname.startsWith('/static/')) {
        serveFile(req, res, path.join(ROOT, pathname), STATIC_ROOT, { 'Cache-Control': 'no-cache' }).catch(fail(res));
    } else {
        proxy(req, res);
    }
});
server.keepAliveTimeout = 30000;
server.listen(PORT, () => console.log(`E2E front server on http://localhost:${PORT} -> ${APPS.map((a) => a.origin).join(', ')}`));

// The websockets, spread over the instances like HTTP (nginx: an upstream of their ws ports)
const WS_TARGETS = (process.env.E2E_WS_TARGETS || '').split(',').filter(Boolean).map(Number);
if (process.env.E2E_WS_PORT && WS_TARGETS.length) {
    let wsTurn = 0;
    net.createServer((client) => {
        const target = WS_TARGETS[wsTurn++ % WS_TARGETS.length];
        const upstream = net.connect(target, APPS[0].hostname);
        client.pipe(upstream).pipe(client);
        const close = () => { client.destroy(); upstream.destroy(); };
        client.on('error', close);
        upstream.on('error', close);
        client.on('close', close);
        upstream.on('close', close);
    }).listen(Number(process.env.E2E_WS_PORT), () =>
        console.log(`E2E websocket relay on :${process.env.E2E_WS_PORT} -> ${WS_TARGETS.join(', ')}`));
}

// The content site, when it's a local one.
const contentUrl = CONTENT.origin ? new URL(CONTENT.origin) : null;
if (contentUrl && ['127.0.0.1', 'localhost'].includes(contentUrl.hostname)) {
    const content = http.createServer((req, res) => {
        const url = parse(req, res);
        if (!url) return;
        const headers = contentHeaders(url.pathname);
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, headers);
            res.end();
            return;
        }
        const status = PRIVATE.test(url.pathname) ? signatureStatus(url.pathname, url.query) : 200;
        if (status !== 200) {
            res.writeHead(status, headers);
            res.end();
            return;
        }
        serveFile(req, res, path.join(ATTACHMENTS_ROOT, url.pathname), ATTACHMENTS_ROOT, headers).catch(fail(res));
    });
    content.keepAliveTimeout = 30000;
    // Taken: misc/nginx_local's content block is serving it (same files, same rules).
    content.on('error', (e) => console.log(`E2E content site: ${CONTENT.origin} not served here (${e.code})`));
    content.listen(Number(contentUrl.port || 80), contentUrl.hostname,
        () => console.log(`E2E content site on ${CONTENT.origin}`));
}
