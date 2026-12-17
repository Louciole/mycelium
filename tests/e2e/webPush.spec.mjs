import { test, expect } from '@playwright/test';
import { loginUser, SERVER_URL } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { setupServer, openServer } from './helpers/permissionHelpers.mjs';

// The installed app and its notifications (Web Push): the manifest, Settings › Notifications,
// the subscription endpoints (webpush.py / routes/users.py), and the service worker showing the
// pushes (static/sw.js) — delivered here through DevTools, as a push service would.
// (Playwright's Chromium has no push service: pushManager.subscribe can't be exercised.)

const TEST_TIMEOUT = 90000;

// Notifications need Chromium's new headless mode: Playwright's default headless shell denies them
test.use({ channel: 'chromium' });

/** A browser's subscription keys, as PushSubscription.toJSON() gives them. */
const fakeKeys = (page) => page.evaluate(async () => {
    const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    return { p256dh: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) };
});

const notifications = (page) => page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/');
    return (await reg.getNotifications()).map((n) => ({ title: n.title, body: n.body, tag: n.tag }));
});

test.describe('Web Push and the installed app', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('manifest, VAPID key and the Notifications settings tab', async ({ page }) => {
        await loginUser(page, `webpush_settings_${Date.now()}`);
        await waitForAppReady(page);

        const manifest = await (await page.request.get(`${SERVER_URL}/static/manifest.webmanifest`)).json();
        expect(manifest).toMatchObject({ name: 'Mycelium', start_url: '/channels', display: 'standalone' });
        for (const icon of manifest.icons) expect((await page.request.get(SERVER_URL + icon.src)).status()).toBe(200);
        await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/static/manifest.webmanifest');

        const config = await (await page.request.get(`${SERVER_URL}/config`)).text();
        expect(config).toMatch(/const VAPID_PUBLIC_KEY = "[A-Za-z0-9_-]{87}";/);

        await page.locator('div[onclick="openMenu(\'settings\')"]').click();
        await page.locator('#settings .item', { hasText: /^Notifications$/ }).click();
        await expect(page.locator('#notifications-settings')).toBeVisible();
        const state = await page.evaluate(() => window.webPushState());
        expect(['off', 'denied']).toContain(state);   // nothing turned on yet
        await expect(page.locator('#webpush-switch')).not.toBeChecked();
    });

    test('a toast offers them once: closed, it stays closed', async ({ page }) => {
        await loginUser(page, `webpush_toast_${Date.now()}`);
        await waitForAppReady(page);
        expect(await page.evaluate(() => Notification.permission)).toBe('default');   // never asked
        await expect(page.locator('#notif-toast')).toBeVisible();
        await page.locator('#notif-toast .close').click();
        await expect(page.locator('#notif-toast')).toHaveCount(0);
        await page.reload();
        await waitForAppReady(page);
        await expect(page.locator('#notif-toast')).toHaveCount(0);
    });

    test("the installed app's title bar names the place, back goes back", async ({ browser }) => {
        // Shown only once the user hides the window's own (display-mode: window-controls-overlay,
        // which DevTools can't emulate): here, what it says
        const { owner, serverId, close } = await setupServer(browser, 'titlebar', 0);
        try {
            const place = owner.locator('#titlebar .titlebar-place');
            await expect(owner.locator('#titlebar')).toBeHidden();   // a plain tab: the browser's own bar
            await openServer(owner, serverId);
            const name = await owner.evaluate((id) => window.global.servers[id].name, serverId);
            await expect(place).toHaveText(name);
            await owner.goBack();
            await expect(place).not.toHaveText(name);
        } finally {
            await close();
        }
    });

    test('subscriptions: known push services only, valid keys, unregistered', async ({ page }) => {
        await loginUser(page, `webpush_api_${Date.now()}`);
        await waitForAppReady(page);
        const keys = await fakeKeys(page);
        const register = (body) => page.request.post(`${SERVER_URL}/register_web_push`, { data: body });
        const endpoint = `https://fcm.googleapis.com/fcm/send/e2e-${Date.now()}`;

        expect((await register({ endpoint, ...keys })).status()).toBe(200);
        expect((await register({ endpoint, ...keys })).status()).toBe(200);   // again at the next boot
        // The server POSTs to the endpoint: never one in our network, nor plain http
        for (const bad of ['https://127.0.0.1/x', 'http://fcm.googleapis.com/x', 'https://localhost:9876/x']) {
            expect((await register({ endpoint: bad, ...keys })).status(), bad).toBe(400);
        }
        expect((await register({ endpoint, p256dh: keys.p256dh.slice(0, 20), auth: keys.auth })).status()).toBe(400);
        expect((await page.request.post(`${SERVER_URL}/unregister_web_push`, { data: { endpoint } })).status()).toBe(200);
    });

    test.describe('the service worker', () => {
        test('shows pushes stacked per place, none over the app, and the app closes a read one', async ({ page, context }) => {
            const origin = new URL(SERVER_URL).origin;
            await context.grantPermissions(['notifications'], { origin });
            await loginUser(page, `webpush_sw_${Date.now()}`);
            await waitForAppReady(page);
            await page.evaluate(async () => { await navigator.serviceWorker.register('/sw', { scope: '/' }); await navigator.serviceWorker.ready; });

            // Pushes come from DevTools, as from a push service; another tab of the site reads the notifications
            const other = await context.newPage();
            await other.goto(`${SERVER_URL}/static/manifest.webmanifest`);
            const cdp = await context.newCDPSession(other);
            const registrations = [];
            cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations: r }) => registrations.push(...r));
            await cdp.send('ServiceWorker.enable');
            await expect.poll(() => registrations.find((r) => r.scopeURL === `${origin}/` && !r.isDeleted)).toBeTruthy();
            const { registrationId } = registrations.find((r) => r.scopeURL === `${origin}/` && !r.isDeleted);
            const push = (message) => cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data: JSON.stringify(message) });
            // DevTools sometimes drops a delivery (no push event reaches the worker at all, ~1 run in 3):
            // delivered again until its notification shows
            const pushShown = async (message, shown) => {
                for (let attempt = 0; attempt < 3; attempt++) {
                    await push(message);
                    if (await expect.poll(async () => shown(await notifications(other)), { timeout: 3000 }).toBe(true).then(() => true, () => false)) return;
                }
                throw new Error(`push never shown: ${JSON.stringify(message)}`);
            };

            // The app in front: it rings itself, no notification (and that other tab doesn't count)
            await page.bringToFront();
            await push({ title: 'Lou', body: 'seen live', data: { type: 'message', convId: '424242' } });
            await page.waitForTimeout(1500);
            expect(await notifications(other)).toEqual([]);

            // The app closed: one notification per place, its messages stacked
            await page.close();
            // …as the service worker sees it: a closing window still counts for a moment
            const worker = context.serviceWorkers()[0];
            await expect.poll(() => worker.evaluate(async () => (await self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
                .filter((w) => new URL(w.url).pathname === '/channels').length)).toBe(0);
            await pushShown({ title: 'Lou', body: 'salut', data: { type: 'message', convId: '424242' } }, (n) => n.length === 1);
            expect(await notifications(other)).toEqual([{ title: 'Lou', body: 'salut', tag: 'conv-424242' }]);
            await pushShown({ title: 'Lou', body: 'ça va ?', data: { type: 'message', convId: '424242' } }, (n) => n[0]?.body.includes('ça va'));
            expect(await notifications(other)).toEqual([{ title: 'Lou', body: 'salut\nça va ?', tag: 'conv-424242' }]);

            // A channel: titled by the channel, each line by its author
            await pushShown({ title: 'Lou', body: 'hey', data: { type: 'message', convId: '515151', serverId: '9', groupTitle: 'général', channelType: 'textual', channelId: '3' } },
                (n) => n.some((x) => x.tag === 'conv-515151'));
            expect((await notifications(other)).find((n) => n.tag === 'conv-515151')).toEqual({ title: '#général', body: 'Lou: hey', tag: 'conv-515151' });

            // Read in the app: its notification goes, the other place's stays
            const app = await context.newPage();
            await app.goto(`${SERVER_URL}/channels`);
            await waitForAppReady(app);
            await app.evaluate(() => window.clearConvNotif(424242));
            await expect.poll(async () => (await notifications(other)).map((n) => n.tag)).toEqual(['conv-515151']);
        });
    });
});
