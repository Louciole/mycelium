// Mycelium service worker — owns ASSET caching (never app data), and shows the Web Push notifications.
//
// The server prepends VERSION and PRECACHE to this file (server.py sw(), sw_manifest()):
//   const VERSION = "<hash of the manifest>";
//   const RELEASE = "<rev>";                 // the release that served it (Vesta)
//   const PRECACHE = [[url, revision], …];   // the app's code, revision = content hash
// so a deploy changes these bytes by itself, and the browser installs the new worker. Nothing to bump.
//
// One cache per kind of asset, each with its own lifetime:
//   • CODE (mycelium-code-<VERSION>): exactly PRECACHE, installed all or nothing — a failed download
//     leaves the previous version in place. Only the files whose revision changed are downloaded,
//     the others are copied from the previous version's cache. Served cache-first, never refreshed
//     behind the page's back: a page runs ONE version of the code from its first file to its last.
//   • RUNTIME: the rest of /static (fonts, images, sounds), cached as it is used (stale-while-
//     revalidate). Not tied to a version: it survives deploys.
//   • MEDIA: uploaded images (avatars, emojis, attachments…), immutable content. Survives deploys,
//     the oldest go past MEDIA_MAX entries; the private ones go at logout (accounts.mjs).
//
// Updates: a new version installs in the background and WAITS: a page in use never switches code by
// itself. The page shows a toast; a click on it asks this worker to take over (static/sw-update.mjs).
// With no tab of the app open, it takes over at the next start.
//
// App DATA (servers, convs, messages, …) is NOT cached here: it lives in IndexedDB
// (framework/persistence.mjs, workspaces/noteSync.mjs). The /get_* API is left to the network.

const CODE = `mycelium-code-${VERSION}`;
const RUNTIME = 'mycelium-runtime';
const MEDIA = 'mycelium-media';
const MEDIA_MAX = 400;
const REVISIONS = '/__revisions';   // in each CODE cache: its {url: revision}, to reuse unchanged files

// As the browser writes them (a file name with a space or an accent comes percent-encoded in a request)
const CODE_URLS = new Set(PRECACHE.map(([url]) => new URL(url, self.location.origin).pathname));

self.addEventListener('install', (event) => {
    event.waitUntil(precache().catch(async (e) => {
        await caches.delete(CODE);   // all or nothing: the previous version stays the one in use
        throw e;
    }));
});

async function precache() {
    const cache = await caches.open(CODE);
    const previous = await previousCode();
    await Promise.all(PRECACHE.map(async ([url, revision]) => {
        if (previous?.revisions[url] === revision) {
            const copy = await previous.cache.match(url);
            if (copy) return cache.put(url, copy);
        }
        // cache: 'reload' — never a copy the browser's HTTP cache kept. And a file under /static by its
        // revision: a CDN (Cloudflare caches .js/.css/.svg) can't answer with the previous deploy's copy, which
        // would be kept under the new revision, then copied from version to version. (Not on the app's
        // routes — /channels, /config, /templates: the CDN doesn't cache them, and they take no such parameter.)
        const source = url.startsWith('/static/') ? `${url}?rev=${revision}` : url;
        // X-Vesta-Release: during a rolling deploy, nginx serves this release's files (the one that served
        // this worker), not the previous one's still running
        const res = await fetch(source, { cache: 'reload', credentials: 'same-origin', headers: { 'X-Vesta-Release': RELEASE } });
        // A redirect (e.g. /channels to the login page) or an error is not the asset: the install fails
        if (!res.ok || res.redirected) throw new Error(`[sw] precache ${url}: ${res.status}${res.redirected ? ' (redirected)' : ''}`);
        await cache.put(url, res);
    }));
    await cache.put(REVISIONS, new Response(JSON.stringify(Object.fromEntries(PRECACHE))));
}

/** The newest other code cache and its revisions, or null. */
async function previousCode() {
    for (const name of (await caches.keys()).reverse()) {
        if (!name.startsWith('mycelium-code-') || name === CODE) continue;
        const cache = await caches.open(name);
        const res = await cache.match(REVISIONS);
        if (res) return { cache, revisions: await res.json() };
    }
    return null;
}

self.addEventListener('activate', (event) => {
    const kept = new Set([CODE, RUNTIME, MEDIA]);
    event.waitUntil(
        caches.keys()
            // Only this app's caches (and the older mycelium-shell-vN ones): never another worker's
            .then((keys) => Promise.all(keys.filter((k) => k.startsWith('mycelium-') && !kept.has(k)).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

// ─── Web Push (webpush.py sends, static/webpush.mjs subscribes) ─────────────────────────────────
// A push = {title, body, data, account}: data is the phones' payload (message_helpers.py), with
// convId, and serverId/channelType/channelId/groupTitle for a channel, avatarUrl/iconUrl.
// One notification per place (tag), its last messages stacked in it; a call's (call-<id>) is closed
// by the app when the call ends (webpush.mjs closeCallNotifications). None while the app's window
// (/channels, not another page of the site) has the focus: it rings itself (conv-notifs.mjs playNotifSound).
const STACKED = 5;
const APP_ICON = '/static/images/icons/icon-192.png';

// One push at a time: each one reads the place's notification to stack onto it, two at once would
// read the same one and the second would drop the first's line
let pushes = Promise.resolve();

self.addEventListener('push', (event) => {
    let push;
    try { push = event.data.json(); } catch (e) { return; }
    pushes = pushes.catch(() => {}).then(() => showPush(push));
    event.waitUntil(pushes);
});

async function showPush({title = 'Mycelium', body = '', data = {}, account}) {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (windows.some((w) => w.focused && w.visibilityState === 'visible' && new URL(w.url).pathname === '/channels')) return;

    const call = data.type === 'call';
    const tag = call ? `call-${data.callId}` : `conv-${data.convId}`;
    // A group or a channel: titled by the place, each line says who wrote it
    const place = data.groupTitle ? (data.serverId ? `#${data.groupTitle}` : data.groupTitle) : null;
    const line = place ? `${title}: ${body}` : body;
    const [previous] = await self.registration.getNotifications({ tag });
    const lines = [...(previous?.data?.lines || []), line].slice(-STACKED);
    await self.registration.showNotification(place || title, {
        body: lines.join('\n'),
        tag,
        renotify: !!previous,
        icon: data.iconUrl || data.avatarUrl || APP_ICON,
        timestamp: Date.now(),
        data: { ...data, account, lines },
    });
}

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(openPlace(event.notification.data || {}));
});

/** The notification's place in a window of the app: the open one if any (focused, then told to
 *  go there: webpush.mjs), else a new one on its route. */
async function openPlace(data) {
    const route = placeRoute(data);
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = windows.find((w) => new URL(w.url).pathname === '/channels');
    if (app) {
        await app.focus().catch(() => {});
        app.postMessage({ type: 'open-notification', route, account: data.account });
    } else {
        await self.clients.openWindow(route ? `/channels#${route}` : '/channels');
    }
}

/** Same routes as the phones' taps (capacitor-bridge.mjs handleNotificationNavigation, routes.mjs). */
function placeRoute({ serverId, channelType, channelId, convId }) {
    if (serverId && channelType && channelId) {
        return [serverId, channelType, channelId, ...(channelType === 'vocal' ? ['chat'] : [])].join('/');
    }
    return convId ? `@me/${convId}` : '';
}

// The user asked for the waiting version (the update toast, static/sw-update.mjs).
self.addEventListener('message', (event) => {
    if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;            // writes (POST/PUT/…) pass through

    const url = new URL(req.url);
    const sameOrigin = url.origin === self.location.origin;

    // Navigations: the network (the server decides: the app, the login page, the suspended screen…),
    // the cached app shell offline. The app itself (/channels) as this version has it: a new main.html
    // with this version's code would mix two versions — the new one comes with the update (sw-update.mjs).
    if (req.mode === 'navigate') {
        event.respondWith(navigate(req, url));
        return;
    }

    // The app's code: this version's copy (complete since the install), the network only if it's missing.
    if (sameOrigin && !url.search && CODE_URLS.has(url.pathname)) {
        event.respondWith(caches.match(url.pathname, { cacheName: CODE }).then((hit) => hit || fetch(req)));
        return;
    }

    // Uploaded images (avatars, emojis, attachments…): on the content site, or through
    // /attachment for private ones (it redirects there).
    if (req.destination === 'image' && (!sameOrigin || url.pathname === '/attachment')) {
        event.respondWith(uploadedImage(event, req, url));
        return;
    }

    // The rest of /static (fonts, images, sounds): cached as used, refreshed in the background.
    if (sameOrigin && (url.pathname.startsWith('/static/') || url.pathname === '/capacitor.js')) {
        event.respondWith(staleWhileRevalidate(event, req));
    }
    // Anything else (the /get_* data API, cross-origin) → straight to network.
});

async function navigate(req, url) {
    const shell = await caches.match('/channels', { cacheName: CODE });
    let res;
    try {
        res = await fetch(req);
    } catch (e) {
        if (shell) return shell;   // offline
        throw e;
    }
    // Anything but the app's page as it is now (a redirect to the login page, an error, another page): as is
    if (url.pathname !== '/channels' || !shell || res.redirected || !res.ok) return res;
    // The same page as this version's: the network's (its headers are fresh). Another one: this version's.
    return (await res.clone().text()) === (await shell.clone().text()) ? res : shell;
}

async function staleWhileRevalidate(event, req) {
    const cache = await caches.open(RUNTIME);
    const hit = await cache.match(req);
    const network = fetch(req).then((res) => {
        if (res && res.ok) cache.put(req, res.clone());
        return res;
    }).catch(() => hit);
    if (hit) {
        event.waitUntil(network);   // keep the worker alive for the refresh
        return hit;
    }
    return network;
}

// The content site's origin, from /config (this version's copy first: offline too).
let contentOrigin;
function getContentOrigin() {
    contentOrigin ??= caches.match('/config', { cacheName: CODE })
        .then((hit) => hit || fetch('/config'))
        .then((res) => res.text())
        .then((js) => (js.match(/CONTENT_ORIGIN = "([^"]*)"/) || [])[1] || null)
        .catch(() => { contentOrigin = undefined; return null; });   // retried next time
    return contentOrigin;
}

// Uploads live on another site than the app (see static/attachment-url.mjs), so the
// same-origin asset rule above doesn't cover them — yet what was seen must stay
// available offline. Fetched in CORS mode (the content site allows it): an opaque
// copy couldn't be checked, and would weigh megabytes in the storage quota. Private
// ones are cached under their /attachment URL, whose signed target changes.
async function uploadedImage(event, req, url) {
    const sameOrigin = url.origin === self.location.origin;
    if (!sameOrigin && url.origin !== await getContentOrigin()) return fetch(req);   // another site's image
    const cache = await caches.open(MEDIA);
    const hit = await cache.match(req.url);
    const network = fetch(req.url, { mode: 'cors', credentials: sameOrigin ? 'same-origin' : 'omit' })
        .then((res) => {
            // Only an image is kept. Anything else — /attachment refusing (access revoked:
            // 403) or sending to the login page (logged out), a deleted file — drops the
            // copy, so it isn't shown again.
            // (Uploads are stored under a hash with no extension: the content site types
            // them application/octet-stream. The request is an <img>, so that's an image;
            // what must not be kept is a login page — text/html.)
            if (res.ok && /^(image\/|application\/octet-stream)/.test(res.headers.get('content-type') || '')) {
                event.waitUntil(keepMedia(cache, req.url, res.clone()));
            } else if (res.status !== 0 && res.status < 500) cache.delete(req.url);
            return res;
        })
        // Offline: the cached copy. A content site without CORS: as the page asked.
        .catch(() => hit || fetch(req));
    if (hit) {
        event.waitUntil(network.catch(() => {}));   // refresh in the background
        return hit;
    }
    return network;
}

/** Stores an upload as the most recent entry, and drops the oldest past MEDIA_MAX. Cache keys keep
 *  their insertion order: deleting before putting moves a refreshed image to the end. */
async function keepMedia(cache, url, res) {
    await cache.delete(url);
    await cache.put(url, res);
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - MEDIA_MAX)).map((k) => cache.delete(k)));
}
