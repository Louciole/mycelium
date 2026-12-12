import { test, expect } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createServerViaUi } from './helpers/serverHelpers.mjs';

/**
 * Offline boot, failure modes reproduced locally and deterministically.
 *
 * Why this file exists: on staging the offline cold start showed the "offline" banner with an
 * empty state although the IndexedDB snapshot was intact (job 18866568482: the boot died on a
 * synchronous template XHR before `loadSnapshot()` ran). Each test here breaks ONE thing the way
 * staging did, then checks the snapshot still paints. They deliberately avoid calling
 * `window.saveSnapshot()` unless the test is about something else, and poll instead of sleeping.
 */

const TEST_TIMEOUT = 120000;

async function registerServiceWorker(page) {
    await page.evaluate(async () => {
        await navigator.serviceWorker.register('/sw', { scope: '/' });
        await navigator.serviceWorker.ready;
    });
}

/** Logs in, registers the SW (the app does not on localhost), creates a server, waits for control. */
async function bootOnlineWithServer(page, label) {
    await loginUser(page, `e2e_offboot_${label}_${Date.now()}`);
    await waitForAppReady(page);
    await registerServiceWorker(page);
    await page.reload();
    await page.waitForURL('**/channels**', { timeout: 15000 });
    await waitForAppReady(page);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 15000 });
    return createServerViaUi(page);
}

/** The server ids held by the persisted snapshot (null when there is none). */
async function persistedServerIds(page) {
    return page.evaluate(async () => {
        const db = await new Promise((res, rej) => {
            const r = indexedDB.open('mycelium');
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
        });
        try {
            if (!db.objectStoreNames.contains('global')) return null;
            const store = db.transaction('global').objectStore('global');
            const keys = await new Promise((res) => { const r = store.getAllKeys(); r.onsuccess = () => res(r.result); });
            const key = keys.find((k) => String(k).startsWith('snapshot:'));
            if (!key) return null;
            const rec = await new Promise((res) => { const r = store.get(key); r.onsuccess = () => res(r.result); });
            return Object.keys(rec?.servers || {}).map(Number);
        } finally { db.close(); }
    });
}

/**
 * Removes cached URLs matching `prefix` from every Cache Storage entry; returns how many went.
 * Also empties the browser's HTTP cache: the SW's own fetch() goes through it, so a file evicted from
 * Cache Storage would otherwise still be served "offline" from the HTTP cache (as on localhost, where
 * nginx sends no Cache-Control). Staging does not have that safety net.
 */
async function evictFromServiceWorkerCache(page, prefix) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.clearBrowserCache');
    await cdp.detach();
    return page.evaluate(async (p) => {
        let removed = 0;
        for (const name of await caches.keys()) {
            const cache = await caches.open(name);
            for (const req of await cache.keys()) {
                if (new URL(req.url).pathname.startsWith(p) && await cache.delete(req)) removed++;
            }
        }
        return removed;
    }, prefix);
}

async function bootOfflineAndGetServers(page, context) {
    await context.setOffline(true);
    await page.reload();
    await page.waitForURL('**/channels**', { timeout: 15000 });
    // `_ready` is no proof: the 10 s fallback timer sets it too. The servers must really be in global.
    return page.waitForFunction(
        () => { const ids = Object.keys(window.global?.servers || {}); return ids.length ? ids.map(Number) : null; },
        null, { timeout: 15000, polling: 250 },
    ).then((h) => h.jsonValue()).catch(() => []);
}

test.describe('Offline boot - failure modes', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('baseline: the snapshot paints offline when every asset is cached', async ({ page, context }) => {
        const serverId = await bootOnlineWithServer(page, 'base');
        await page.evaluate(() => window.saveSnapshot());
        await expect.poll(() => persistedServerIds(page)).toContain(Number(serverId));

        const servers = await bootOfflineAndGetServers(page, context);
        expect(servers).toContain(Number(serverId));
        await context.setOffline(false);
    });

    // Staging: a boot template (friends.html) missing from the SW cache made the sync XHR in main.mjs throw
    // before loadSnapshot() — the app showed up (10 s fallback) with no data. The templates are one asset
    // now (/templates, read at boot by framework/templating.mjs): without it, every template is missing.
    test('the template bundle missing from the SW cache must not prevent the snapshot from painting', async ({ page, context }) => {
        const serverId = await bootOnlineWithServer(page, 'tpl');
        await page.evaluate(() => window.saveSnapshot());
        await expect.poll(() => persistedServerIds(page)).toContain(Number(serverId));

        const removed = await evictFromServiceWorkerCache(page, '/templates');
        expect(removed).toBeGreaterThan(0);   // it WAS cached: we are reproducing its absence, not testing nothing

        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        const servers = await bootOfflineAndGetServers(page, context);
        expect(errors.filter((m) => /XMLHttpRequest/.test(m)), 'boot threw on a template XHR').toEqual([]);
        expect(servers).toContain(Number(serverId));
        await context.setOffline(false);
    });

    // main.mjs awaits initTranslations() (a dynamic import of /static/translations/<lang>.mjs) before loadSnapshot().
    test('a language pack missing from the SW cache must not prevent the snapshot from painting', async ({ page, context }) => {
        const serverId = await bootOnlineWithServer(page, 'lang');
        await page.evaluate(() => window.saveSnapshot());
        await expect.poll(() => persistedServerIds(page)).toContain(Number(serverId));

        await evictFromServiceWorkerCache(page, '/static/translations/');

        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        const servers = await bootOfflineAndGetServers(page, context);
        expect(errors, 'boot threw before the snapshot was read').toEqual([]);
        expect(servers).toContain(Number(serverId));
        await context.setOffline(false);
    });

    // The real triggers are visibilitychange/pagehide (main.mjs): nothing calls saveSnapshot() by hand.
    test('the snapshot is written by the page-hide path alone', async ({ page }) => {
        const serverId = await bootOnlineWithServer(page, 'hide');
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        await expect.poll(() => persistedServerIds(page), { timeout: 5000 }).toContain(Number(serverId));
    });

    // A page hidden while its boot is still in flight (global holds no servers yet) must not replace a good snapshot.
    test('an early hide, before the boot has data, must not overwrite a good snapshot', async ({ page }) => {
        const serverId = await bootOnlineWithServer(page, 'wipe');
        await page.evaluate(() => window.saveSnapshot());
        await expect.poll(() => persistedServerIds(page)).toContain(Number(serverId));

        // Hold the language pack so the boot stays parked at its first await, then hide the page.
        await page.route('**/static/translations/**', async (route) => { await new Promise((r) => setTimeout(r, 3000)); await route.continue(); });
        await page.goto('/channels', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => typeof window.saveSnapshot === 'function' && window.global?.state);
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        await page.waitForTimeout(500);   // a write, if one wrongly happens, lands well within this
        await page.unroute('**/static/translations/**');

        expect(await persistedServerIds(page)).toContain(Number(serverId));
    });

    // Data shaped by another build must not be fed to the current templates: it is dropped, and the app still boots.
    test('a snapshot of another schema version is ignored, not rendered', async ({ page }) => {
        await bootOnlineWithServer(page, 'schema');
        await page.evaluate(() => window.saveSnapshot());
        await expect.poll(() => persistedServerIds(page)).not.toBeNull();
        await page.evaluate(async () => {
            const db = await new Promise((res) => { const r = indexedDB.open('mycelium'); r.onsuccess = () => res(r.result); });
            const store = db.transaction('global', 'readwrite').objectStore('global');
            const keys = await new Promise((res) => { const r = store.getAllKeys(); r.onsuccess = () => res(r.result); });
            const rec = await new Promise((res) => { const r = store.get(keys[0]); r.onsuccess = () => res(r.result); });
            await new Promise((res) => { const r = store.put({ ...rec, _v: 999 }, keys[0]); r.onsuccess = () => res(); });
            db.close();
        });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.reload();
        await waitForAppReady(page);
        expect(await page.evaluate(() => window.global.state.snapshotHydrated)).toBe(false);
        expect(errors).toEqual([]);
    });

    test('a boot with a hydrated snapshot says so (the signal the other tests rely on)', async ({ page }) => {
        await bootOnlineWithServer(page, 'signal');
        await page.evaluate(() => window.saveSnapshot());
        await expect.poll(() => persistedServerIds(page)).not.toBeNull();
        await page.reload();
        await waitForAppReady(page);
        expect(await page.evaluate(() => window.global.state.snapshotHydrated)).toBe(true);
    });
});
