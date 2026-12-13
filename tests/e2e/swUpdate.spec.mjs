import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { loginUser, SERVER_URL } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';

// A deploy, played by editing a precached file on disk: the service worker's bytes change (its PRECACHE
// manifest, server.py sw_manifest), the browser installs the new version, which WAITS (static/sw.js).
// The page offers it in a toast (static/sw-update.mjs); a click applies it.
// Needs the app's files on this disk: local runs only.
const FILE = 'static/swipe.mjs';
const PROBE = '\n// e2e: service worker update probe\n';
const PAGE = 'static/main.html';   // the app's page (/channels)
const PAGE_PROBE = '<meta name="e2e-update-probe">';   // in its <head>
const hasPageProbe = (p) => p.evaluate(() => !!document.querySelector('meta[name="e2e-update-probe"]'));
const original = fs.readFileSync(FILE, 'utf8');
const originalPage = fs.readFileSync(PAGE, 'utf8');

/** A deploy: both files change on disk, and the server's DEBUG manifest (SW_DEBUG_TTL) sees it. */
async function deploy(page) {
    fs.writeFileSync(FILE, original + PROBE);
    fs.writeFileSync(PAGE, originalPage.replace('</head>', PAGE_PROBE + '</head>'));
    await page.waitForTimeout(2500);
}

/** Logged in, the app controlled by its service worker (the app registers it on load, except on localhost). */
async function controlledApp(page, name) {
    await loginUser(page, `${name}_${Date.now()}`);
    await waitForAppReady(page);
    await page.evaluate(async () => { await navigator.serviceWorker.register('/sw', { scope: '/' }); await navigator.serviceWorker.ready; });
    await page.reload();
    await waitForAppReady(page);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
}

test.describe('Service worker updates', () => {
    test.skip(!['localhost', '127.0.0.1'].includes(new URL(SERVER_URL).hostname), 'edits the served files: local only');
    test.describe.configure({ mode: 'serial' });
    // Here, not in a finally: a test that times out is abandoned, its finally never runs
    test.afterEach(() => {
        fs.writeFileSync(FILE, original);
        fs.writeFileSync(PAGE, originalPage);
    });

    test('a new version waits, is offered in a toast, and applies on click', async ({ page, context }) => {
        test.setTimeout(120000);
        {
            await controlledApp(page, 'e2e_swupd');
            const other = await context.newPage();   // a second tab of the app
            await other.goto('/channels');
            await waitForAppReady(other);
            const codeCaches = (p) => p.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith('mycelium-code-')));
            const [oldCode] = await codeCaches(page);

            const workerFetches = [];
            context.on('request', (r) => { if (r.serviceWorker() && new URL(r.url()).pathname !== '/sw') workerFetches.push(new URL(r.url()).pathname); });
            let reloads = 0;
            page.on('load', () => reloads++);

            await deploy(page);
            await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); });

            // Offered, not applied: same code, no reload
            await expect(page.locator('#update-toast[data-step="install"]')).toBeVisible({ timeout: 15000 });
            await expect(other.locator('#update-toast[data-step="install"]')).toBeVisible();
            expect(await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()).waiting)).toBe(true);
            expect(reloads).toBe(0);
            // Only the changed file was downloaded, the others were copied from the previous version
            expect(workerFetches.sort()).toEqual(['/channels', `/${PAGE}`, `/${FILE}`]);   // main.html: /channels and itself

            // Until then, reloading keeps the page of the version in use (not the new main.html over the old code)
            await other.reload();
            await waitForAppReady(other);
            expect(await hasPageProbe(other)).toBe(false);
            await expect(other.locator('#update-toast[data-step="install"]')).toBeVisible({ timeout: 15000 });

            await page.locator('#update-toast .update-toast-apply').click();
            await expect.poll(() => reloads, { timeout: 15000 }).toBe(1);
            await waitForAppReady(page);
            await expect(page.locator('#update-toast')).toHaveCount(0);
            expect(await page.evaluate(() => fetch('/static/swipe.mjs').then((r) => r.text()))).toContain('update probe');
            expect(await codeCaches(page)).not.toContain(oldCode);   // the previous version's code is gone
            expect(await codeCaches(page)).toHaveLength(1);
            expect(await hasPageProbe(page)).toBe(true);   // the new page with the new code

            // The other tab (visible) wasn't reloaded under its user: it offers a reload instead
            await expect(other.locator('#update-toast[data-step="reload"]')).toBeVisible();
            await Promise.all([other.waitForEvent('load'), other.locator('#update-toast .update-toast-apply').click()]);
            await waitForAppReady(other);
            await expect(other.locator('#update-toast')).toHaveCount(0);
        }
    });

    test('an update found by the page load itself is offered too', async ({ page }) => {
        test.setTimeout(120000);
        await controlledApp(page, 'e2e_swupd_load');
        await deploy(page);
        // No explicit update(): the browser checks at the navigation, while the app boots
        await page.reload();
        await waitForAppReady(page);
        await expect(page.locator('#update-toast[data-step="install"]')).toBeVisible({ timeout: 15000 });
        expect(await hasPageProbe(page)).toBe(false);   // still this version's page

        // Its cross closes it, and that's all: the new version still waits, the page isn't reloaded
        let reloads = 0;
        page.on('load', () => reloads++);
        await page.locator('#update-toast .close').click();
        await expect(page.locator('#update-toast')).toHaveCount(0);
        await page.waitForTimeout(1000);
        expect(reloads).toBe(0);
        expect(await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()).waiting)).toBe(true);
    });

    test('a forced reload (Ctrl+F5) starts afresh, as a first visit', async ({ page }) => {
        test.setTimeout(120000);
        await controlledApp(page, 'e2e_swupd_hard');
        await page.evaluate(async () => { await (await caches.open('mycelium-media')).put('/e2e-probe', new Response('x')); });

        // What Ctrl+F5 does: a reload that bypasses the caches — and the service worker
        const cdp = await page.context().newCDPSession(page);
        await Promise.all([page.waitForEvent('load'), cdp.send('Page.reload', { ignoreCache: true })]);
        await waitForAppReady(page);
        expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(false);

        // The worker and the cached code are gone (on localhost the app doesn't register it again); the uploads stay
        await expect.poll(() => page.evaluate(async () => ({
            registered: !!(await navigator.serviceWorker.getRegistration()),
            caches: (await caches.keys()).filter((k) => k.startsWith('mycelium-')).sort(),
        }))).toEqual({ registered: false, caches: ['mycelium-media'] });

        // Registered again (as the app does elsewhere): a fresh install takes the page over, quietly
        let reloads = 0;
        page.on('load', () => reloads++);
        await page.evaluate(async () => { await navigator.serviceWorker.register('/sw', { scope: '/' }); await navigator.serviceWorker.ready; });
        await page.waitForFunction(() => !!navigator.serviceWorker.controller);
        await page.waitForTimeout(1000);
        expect(reloads).toBe(0);
        await expect(page.locator('#update-toast')).toHaveCount(0);
    });
});
