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

// TEMPORARY diagnostic (staging offline failure): what the page and its IndexedDB snapshot hold.
async function snapshotInfo(page, label) {
    const info = await page.evaluate(async () => {
        const out = { cookie: document.cookie, url: location.href, servers: Object.keys(window.global?.servers || {}) };
        try {
            const db = await new Promise((res, rej) => { const r = indexedDB.open('mycelium'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
            if (db.objectStoreNames.contains('global')) {
                const store = db.transaction('global').objectStore('global');
                const keys = await new Promise((res) => { const r = store.getAllKeys(); r.onsuccess = () => res(r.result); });
                out.idbKeys = keys;
                out.idbServers = {};
                for (const k of keys) out.idbServers[k] = await new Promise((res) => { const r = store.get(k); r.onsuccess = () => res(Object.keys(r.result?.servers || {})); });
            } else out.idbKeys = 'no store';
            db.close();
        } catch (e) { out.idbError = String(e); }
        return out;
    }).catch((e) => ({ error: String(e) }));
    console.log(`[offline diag] ${label}: ${JSON.stringify(info)}`);
}

test.describe('Offline mode - E2E', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('App boots offline from the snapshot and shows cached data', async ({ page, context }) => {
        const suffix = Date.now();
        // TEMPORARY diagnostic: uncaught errors of the page (a boot that dies before the snapshot is read)
        page.on('pageerror', (e) => console.log(`[offline diag] pageerror: ${e.message}`));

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

        // 3) Force a snapshot of global now that it holds the server + message.
        await page.evaluate(() => window.saveSnapshot());
        // Let the IndexedDB write settle.
        await page.waitForTimeout(500);
        await snapshotInfo(page, 'before offline');

        // 4) GO OFFLINE and cold-reload.
        await context.setOffline(true);
        await page.reload();
        await page.waitForURL('**/channels**', { timeout: 15000 });

        // 5) The app must become ready WITHOUT a websocket (offline boot path).
        await page.waitForFunction(() => window.global?.state?._ready === true, null, { timeout: 15000 });

        // Loading screen is gone.
        await expect(page.locator('#loading-screen')).toBeHidden();

        // Offline UI signals.
        await expect(page.locator('body')).toHaveClass(/offline/);
        await expect(page.locator('#offline-banner')).toBeVisible();

        await snapshotInfo(page, 'after offline reload');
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

    test('Logout clears the offline snapshot', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_offline_clr_${suffix}`);
        await waitForAppReady(page);

        // Write a snapshot, confirm it exists.
        await page.evaluate(() => window.saveSnapshot());
        await page.waitForTimeout(300);

        const existsBefore = await page.evaluate(async () => {
            const dbs = (await indexedDB.databases?.()) || [];
            return dbs.some((d) => d.name === 'mycelium');
        });
        expect(existsBefore).toBe(true);

        // Clear (what logout does) and confirm it's gone — no private data left behind.
        await page.evaluate(() => window.clearSnapshot());
        await page.waitForTimeout(300);

        const existsAfter = await page.evaluate(async () => {
            const dbs = (await indexedDB.databases?.()) || [];
            return dbs.some((d) => d.name === 'mycelium');
        });
        expect(existsAfter).toBe(false);
    });
});
