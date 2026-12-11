import { test, expect } from '@playwright/test';
import { loginUser, SERVER_URL } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import {
    createServerViaUi,
    openServerFromSidebarById,
    expectServerLoadedWithDefaultChannel
} from './helpers/serverHelpers.mjs';
import { sendMessageInActiveConversation } from './helpers/messagingHelpers.mjs';

const TEST_TIMEOUT = 120000;

/**
 * Register the service worker explicitly and wait until it controls the page.
 *
 * The app skips SW registration on localhost (so it never disrupts the dev
 * edit-reload loop), so the test registers it manually to exercise the real
 * offline path.
 */
async function registerServiceWorker(page) {
    await page.evaluate(async () => {
        await navigator.serviceWorker.register('/sw', { scope: '/' });
        await navigator.serviceWorker.ready;
    });
}

/** The accounts' snapshot keys in IndexedDB, with the server ids each holds (null while the DB/store is not there yet). */
async function readSnapshots(page) {
    return page.evaluate(async () => {
        const db = await new Promise((res, rej) => { const r = indexedDB.open('mycelium'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        try {
            if (!db.objectStoreNames.contains('global')) return null;
            const store = db.transaction('global').objectStore('global');
            const keys = await new Promise((res) => { const r = store.getAllKeys(); r.onsuccess = () => res(r.result); });
            const out = {};
            for (const k of keys) out[k] = await new Promise((res) => { const r = store.get(k); r.onsuccess = () => res(Object.keys(r.result?.servers || {}).map(Number)); });
            return out;
        } finally { db.close(); }
    });
}

test.describe('Offline mode - E2E', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('App boots offline from the snapshot and shows cached data', async ({ page, context }) => {
        const suffix = Date.now();
        // An offline boot must not throw: an uncaught error before the snapshot is read is what failed on staging.
        const pageErrors = [];
        page.on('pageerror', (e) => pageErrors.push(e.message + ' @ ' + (e.stack || '').split('\n').slice(1, 4).join(' | ')));

        // 1) Log in and register the service worker, then reload ONCE while online
        //    so the page becomes SW-controlled and the shell is cached.
        await loginUser(page, `e2e_offline_${suffix}`);
        await waitForAppReady(page);

        await registerServiceWorker(page);
        await page.reload();
        await page.waitForURL('**/channels**', { timeout: 15000 });
        await waitForAppReady(page);

        // Confirm the SW is now controlling the page (otherwise offline can't work).
        await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });

        // 2) Build some navigable state: a server with a message in its default channel.
        //    Done online and after SW control, so every template/module it needs is cached.
        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);
        await expectServerLoadedWithDefaultChannel(page, serverId);

        const messageText = `offline-msg-${suffix}`;
        await sendMessageInActiveConversation(page, messageText);

        // 3) Snapshot through the real trigger (the page being hidden/closed) — not a hand-made saveSnapshot() —
        //    and wait for it to be in IndexedDB rather than sleeping.
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        await expect.poll(async () => Object.values((await readSnapshots(page)) || {}).flat(), { timeout: 5000 })
            .toContain(Number(serverId));

        // 4) GO OFFLINE and cold-reload.
        await context.setOffline(true);
        await page.reload();
        await page.waitForURL('**/channels**', { timeout: 15000 });

        // 5) The app must boot from the snapshot WITHOUT a websocket. `_ready` alone proves nothing (a 10 s fallback
        //    timer sets it too): the snapshot must have been read, and the servers painted from it.
        await page.waitForFunction(() => window.global?.state?.snapshotHydrated === true, null, { timeout: 15000 });
        await page.waitForFunction(() => window.global?.state?._ready === true, null, { timeout: 15000 });

        // Loading screen is gone.
        await expect(page.locator('#loading-screen')).toBeHidden();

        // Offline UI signals.
        await expect(page.locator('body')).toHaveClass(/offline/);
        await expect(page.locator('#offline-banner')).toBeVisible();

        // 6) Snapshot rehydrated: the created server is present in global state.
        const serverPresent = await page.evaluate((id) => {
            return Object.values(window.global?.servers || {})
                .some((s) => Number(s?.id) === Number(id));
        }, serverId);
        expect(serverPresent).toBe(true);

        // The server icon is rendered in the sidebar from cached state.
        await expect(page.locator(`#servers .item.serveur`).first()).toBeVisible();

        // 7) Snapshot rehydrated: the message we sent survived in global.convs.
        const messagePersisted = await page.evaluate((text) => {
            const convs = window.global?.convs || {};
            for (const conv of Object.values(convs)) {
                const messages = conv?.messages || {};
                if (Object.values(messages).some((m) => m?.body === text)) return true;
            }
            return false;
        }, messageText);
        expect(messagePersisted).toBe(true);

        expect(pageErrors, 'the offline boot threw').toEqual([]);

        // Restore connectivity for any teardown.
        await context.setOffline(false);
    });

    test('Uploaded images seen online stay visible offline (they live on the content site)', async ({ page, context }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_offline_img_${suffix}`);
        await waitForAppReady(page);
        await registerServiceWorker(page);
        await page.reload();
        await waitForAppReady(page);
        await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });

        // A private file (a channel attachment, through /attachment) and a public one (an avatar)
        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);
        await expectServerLoadedWithDefaultChannel(page, serverId);
        const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
        const urls = await page.evaluate(async (PNG) => {
            const post = (url, body) => fetch(url, { method: 'POST', credentials: 'include',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
            const sent = await post(`/send_message?conv=${encodeURIComponent(JSON.stringify({ id: window.global.state.activeConv }))}&content=pic`,
                { attachments: [{ dataUrl: PNG, filename: 'pic.png', mimeType: 'image/png' }] });
            let atts = sent.message.attachments;
            if (typeof atts === 'string') atts = JSON.parse(atts);
            const { pfp } = await post('/change_pfp', { value: PNG });
            return [window.attachmentUrl(atts[0].filepath), window.attachmentUrl(pfp)];
        }, PNG);
        expect(urls[0]).toMatch(/^\/attachment\?path=text_/);
        // The content site is another site than the app: locally frontServer plays it on 127.0.0.1
        if (['localhost', '127.0.0.1'].includes(new URL(SERVER_URL).hostname)) {
            expect(urls[1]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
        } else {
            expect(new URL(urls[1]).hostname).not.toBe(new URL(SERVER_URL).hostname);
        }

        const widths = () => page.evaluate((urls) => Promise.all(urls.map((src) => new Promise((resolve) => {
            const img = new Image();
            img.onload = () => resolve(img.naturalWidth);
            img.onerror = () => resolve(0);
            img.src = src;
        }))), urls);
        expect(await widths()).toEqual([1, 1]);   // seen online: cached by the service worker
        // (in its own cache — not merely the browser's HTTP/memory caches)
        await expect.poll(() => page.evaluate(async (urls) => {
            const cache = await caches.open((await caches.keys()).find((k) => k.startsWith('mycelium-shell-')));
            return Promise.all(urls.map(async (u) => !!(await cache.match(new URL(u, location.href).href))));
        }, urls)).toEqual([true, true]);

        await context.setOffline(true);
        try {
            await page.reload();   // a fresh document: nothing left in its memory cache
            await page.waitForFunction(() => window.global?.state?._ready === true, null, { timeout: 15000 });
            expect(await widths()).toEqual([1, 1]);
        } finally {
            await context.setOffline(false);
        }
    });

    test('Logout clears the offline snapshot of that account only', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_offline_clr_${suffix}`);
        await waitForAppReady(page);

        const account = await page.evaluate(() => /(?:^|;\s*)auth=(\d+)/.exec(document.cookie)?.[1]);
        expect(account).toBeTruthy();
        // Another account's record on the same device must survive this one's logout.
        await page.evaluate(async () => {
            const db = await new Promise((res) => { const r = indexedDB.open('mycelium'); r.onsuccess = () => res(r.result); });
            await new Promise((res) => { const tx = db.transaction('global', 'readwrite'); tx.objectStore('global').put({ _v: 1, servers: {} }, 'snapshot:424242'); tx.oncomplete = res; });
            db.close();
        });

        await page.evaluate(() => window.saveSnapshot());
        await expect.poll(async () => Object.keys((await readSnapshots(page)) || {}), { timeout: 5000 })
            .toEqual(expect.arrayContaining([`snapshot:${account}`, 'snapshot:424242']));

        // What logout does (main.mjs wraps clearSnapshot): this account's key goes, the other stays.
        await page.evaluate((a) => window.clearSnapshot(a), account);
        await expect.poll(async () => Object.keys((await readSnapshots(page)) || {}), { timeout: 5000 })
            .toEqual(['snapshot:424242']);
    });
});
