// Mycelium service worker — owns ASSET caching only (never app data).
//
// Strategy:
//   • shell assets (the minimum needed to render the first frame) are precached
//     on install;
//   • every other GET under /static (templates, lazily-imported modules, icons,
//     fonts, sounds) is cached on first fetch — "what has been loaded stays
//     available offline" — and so are uploaded images (uploadedImage);
//   • navigations fall back to the cached shell when the network is gone.
//
// App DATA (servers, convs, messages, …) is NOT cached here — it lives in the
// IndexedDB snapshot owned by framework/persistence.mjs. The /get_* API is left
// entirely to the network.
//
// Versioning: bump VERSION on every deploy (ideally a build-time content hash).
// Changing these bytes makes the browser/WebView re-install the worker and drop
// older caches — that is the self-updating "patch" loop.

const VERSION = 'v8';
const SHELL = `mycelium-shell-${VERSION}`;

// Minimal: only what the app needs to boot. Everything else is runtime-cached.
const SHELL_ASSETS = [
    '/channels',                 // navigation entry (server returns main.html)
    '/config',
    // '/capacitor.js' is intentionally omitted: it 404s on web (only injected by
    // the native shell). Runtime caching picks it up where it actually exists.
    '/static/main.html',
    '/static/style.css',
    '/static/workspaces/spreadsheet.css',
    // templates loaded unconditionally during boot (see main.mjs):
    '/static/templates/friends.html',
    '/static/templates/main-friend.html',
    '/static/templates/profile-info.html',
    '/static/templates/create-poll.html',
    '/static/templates/create-block.html',
    '/static/templates/block-picker-category.html',   // filled in by create-block.html
    '/static/templates/block-picker-section.html',
    '/static/templates/block-picker-option.html',
    '/static/templates/cb-glyph.html',
    '/static/templates/poll-voters.html',
    // templates the boot paints the sidebars/home with from the snapshot (measured: every /static/templates/ request
    // of a boot with a snapshot). Offline they must not depend on an earlier online visit having cached them.
    '/static/templates/server-icon.html',
    '/static/templates/column-perso.html',
    '/static/templates/privateMessage.html',
    '/static/templates/conversation_element.html',
    '/static/templates/friendCard.html',
    '/static/templates/offlineNotif.html',
    '/static/templates/device-account-item.html',
    '/static/templates/device-accounts-hover.html',
    '/static/templates/menu-custom-status.html',
    '/static/templates/emoji-board.html',
    '/static/templates/emoji-cat.html',
    '/static/templates/scroll-emoji.html',
    '/static/templates/role-element-modale.html',   // filled in by profile-info.html once a server is open
    // language packs: main.mjs awaits one (dynamic import) before it reads the offline snapshot
    '/static/translations/translation.mjs',
    '/static/translations/br.mjs',
    '/static/translations/de.mjs',
    '/static/translations/en.mjs',
    '/static/translations/eo.mjs',
    '/static/translations/fr.mjs',
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(SHELL)
            // addAll is atomic; allSettled-style add() keeps install resilient if
            // one optional shell URL 404s after a refactor.
            .then((cache) => Promise.all(SHELL_ASSETS.map((u) =>
                cache.add(u).catch((e) => console.warn('[sw] precache skipped', u, e))
            )))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys.filter((k) => !k.endsWith(VERSION)).map((k) => caches.delete(k))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;            // writes (POST/PUT/…) pass through

    const url = new URL(req.url);

    // Offline navigation → serve the cached app shell.
    if (req.mode === 'navigate') {
        event.respondWith(fetch(req).catch(() => caches.match('/channels')));
        return;
    }

    // Static assets → cache-first with runtime fill. Same-origin only.
    const isAsset = url.origin === self.location.origin &&
        (url.pathname.startsWith('/static/') ||
            url.pathname === '/config' ||
            url.pathname === '/capacitor.js');

    // Uploaded images (avatars, emojis, attachments…): on the content site, or through
    // /attachment for private ones (it redirects there). Cached like assets.
    if (req.destination === 'image' && (url.origin !== self.location.origin || url.pathname === '/attachment')) {
        event.respondWith(uploadedImage(event, req, url));
        return;
    }

    if (isAsset) {
event.respondWith(
            caches.open(SHELL).then((cache) =>
                cache.match(req).then((hit) => {
                    const network = fetch(req).then((res) => {
                        if (res && res.ok) cache.put(req, res.clone());
                        return res;
                    }).catch(() => hit);
                    if (hit) event.waitUntil(network);  // keep SW alive for bg refresh
                    return hit || network;
                })
            )
        );
    }
    // Anything else (the /get_* data API, cross-origin) → straight to network.
});

// The content site's origin, from /config (the cached one first: offline too).
let contentOrigin;
function getContentOrigin() {
    contentOrigin ??= caches.match('/config')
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
    const cache = await caches.open(SHELL);
    const hit = await cache.match(req.url);
    const network = fetch(req.url, { mode: 'cors', credentials: sameOrigin ? 'same-origin' : 'omit' })
        .then((res) => {
            // Only an image is kept. Anything else — /attachment refusing (access revoked:
            // 403) or sending to the login page (logged out), a deleted file — drops the
            // copy, so it isn't shown again.
            // (Uploads are stored under a hash with no extension: the content site types
            // them application/octet-stream. The request is an <img>, so that's an image;
            // what must not be kept is a login page — text/html.)
            if (res.ok && /^(image\/|application\/octet-stream)/.test(res.headers.get('content-type') || '')) cache.put(req.url, res.clone());
            else if (res.status !== 0 && res.status < 500) cache.delete(req.url);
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
