// Server rail: per-account order and folders, Discord-like (routes/server_folders.py,
// static/rail.mjs, static/rail-drag.mjs, triggers rail_place_on_join / rail_dissolve_small_folder).
// A drop sends one request; a folder holds two servers or more.
import { test, expect } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { reloadAndWaitForApp } from './helpers/messagingHelpers.mjs';
import { recordCreatedServer } from './helpers/cleanupHelpers.mjs';
import { api, json, status } from './helpers/permissionHelpers.mjs';

const TEST_TIMEOUT = 120000;
const RAIL_WRITE = /\/(move_server|create_server_folder|edit_server_folder)\?/;

/** A fresh account with servers `names` (each new one goes first: the rail shows them reversed). */
async function account(browser, label, names) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await loginUser(page, `e2e_rail_${label}_${Date.now()}`);
    await waitForAppReady(page);
    const ids = {};
    for (const name of names) {
        const server = await json(page, `/create_server?name=${name}`);
        recordCreatedServer(page, server.id);
        ids[name] = server.id;
    }
    await reloadAndWaitForApp(page);
    const icon = (name) => `#server-item-${ids[name]}`;
    /** The rail as shown: a server's name, a folder as [its servers]; only this test's servers. */
    const rail = () => page.evaluate((mine) => [...document.querySelectorAll('#servers > *')]
        .map(el => el.classList.contains('rail-folder')
            ? [...el.querySelectorAll('.folder-servers .serveur')].map(i => window.global.servers[i.id.slice(12)]?.name)
            : window.global.servers[el.dataset.id]?.name)
        .filter(e => Array.isArray(e) || mine.includes(e)), names);
    /** Rail requests sent while running `fn`. */
    const writes = async (fn) => {
        const sent = [];
        const onRequest = (r) => { if (RAIL_WRITE.test(r.url())) sent.push(r.url()); };
        page.on('request', onRequest);
        await fn();
        await page.waitForTimeout(500);
        page.off('request', onRequest);
        return sent;
    };
    return { ctx, page, ids, icon, rail, writes };
}

/** Mouse drag of `source` to `where` (before | after | center) of `target` (selectors of .item). */
async function drag(page, source, target, where) {
    await page.locator(source).hover();   // actionable: the loading screen has faded out
    const s = await page.locator(source).boundingBox();
    await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
    await page.mouse.down();
    await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2 + 8, { steps: 3 });
    await expect(page.locator('.rail-ghost')).toHaveCount(1);
    const t = await page.locator(target).boundingBox();
    const y = where === 'before' ? t.y + 3 : where === 'after' ? t.y + t.height - 3 : t.y + t.height / 2;
    await page.mouse.move(t.x + t.width / 2, y, { steps: 8 });
    await page.mouse.up();
    await expect(page.locator('.rail-ghost')).toHaveCount(0);
}

test.describe('Server rail folders', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('a joined server goes first; a drag reorders with one request and stays', async ({ browser }) => {
        const { ctx, page, icon, rail, writes } = await account(browser, 'order', ['ra', 'rb', 'rc']);
        expect(await rail()).toEqual(['rc', 'rb', 'ra']);

        // Its slot stays, empty; a green line shows where it lands
        await page.locator(icon('ra')).hover();
        const s = await page.locator(icon('ra')).boundingBox();
        await page.mouse.move(s.x + 25, s.y + 25);
        await page.mouse.down();
        await page.mouse.move(s.x + 25, s.y + 35, { steps: 3 });
        const t = await page.locator(icon('rc')).boundingBox();
        await page.mouse.move(t.x + 25, t.y + 3, { steps: 8 });
        await expect(page.locator('#servers > .rail-source')).toHaveCount(1);
        await expect(page.locator('#servers > *').first()).toHaveAttribute('data-id', String(await page.locator(icon('rc')).evaluate(el => el.parentElement.dataset.id)));
        const line = await page.locator('.rail-drop-line.on').boundingBox();
        expect(line.y + line.height).toBeLessThanOrEqual(t.y + 1);   // above rc
        expect(line.y).toBeGreaterThan(t.y - 12);
        expect(await writes(() => page.mouse.up())).toHaveLength(1);

        expect(await rail()).toEqual(['ra', 'rc', 'rb']);
        await reloadAndWaitForApp(page);
        expect(await rail()).toEqual(['ra', 'rc', 'rb']);

        // The rail repainted under a drag (a socket update): the drag stops, nothing is written
        await page.locator(icon('rb')).hover();
        const b = await page.locator(icon('rb')).boundingBox();
        await page.mouse.down();
        await page.mouse.move(b.x + 25, b.y - 60, { steps: 5 });
        await expect(page.locator('.rail-ghost')).toHaveCount(1);
        await page.evaluate(async () => (await import('/static/rail.mjs')).renderRail());
        await expect(page.locator('.rail-ghost, .rail-drop-line, .rail-source')).toHaveCount(0);
        expect(await writes(() => page.mouse.up())).toHaveLength(0);
        expect(await rail()).toEqual(['ra', 'rc', 'rb']);
        await ctx.close();
    });

    test('dropping a server on another makes a folder, which opens, takes more and dissolves', async ({ browser }) => {
        const { ctx, page, ids, icon, rail, writes } = await account(browser, 'folder', ['fa', 'fb', 'fc', 'fd']);
        expect(await rail()).toEqual(['fd', 'fc', 'fb', 'fa']);

        // On the middle of a server: highlighted, then one request makes the folder at its place
        expect(await writes(() => drag(page, icon('fa'), icon('fc'), 'center'))).toHaveLength(1);
        await expect(page.locator('.rail-folder')).toHaveCount(1);
        expect(await rail()).toEqual(['fd', ['fc', 'fa'], 'fb']);
        const folder = page.locator('.rail-folder .folder-head');
        await expect(page.locator('.rail-folder .folder-thumb')).toHaveCount(2);
        await expect(page.locator(icon('fc'))).toBeHidden();   // closed

        // A click opens it (kept for the account)
        await folder.click();
        await expect(page.locator(icon('fc'))).toBeVisible();
        // On the middle of the folder: at its end
        expect(await writes(() => drag(page, icon('fd'), '.rail-folder .folder-head', 'center'))).toHaveLength(1);
        expect(await rail()).toEqual([['fc', 'fa', 'fd'], 'fb']);
        // Inside the open folder: reordered there
        expect(await writes(() => drag(page, icon('fd'), icon('fc'), 'before'))).toHaveLength(1);
        expect(await rail()).toEqual([['fd', 'fc', 'fa'], 'fb']);

        await reloadAndWaitForApp(page);
        expect(await rail()).toEqual([['fd', 'fc', 'fa'], 'fb']);
        await expect(page.locator(icon('fc'))).toBeVisible();   // still open

        // Out of the folder, after fb: one request; a folder of one is dissolved where it was
        expect(await writes(() => drag(page, icon('fd'), icon('fb'), 'after'))).toHaveLength(1);
        expect(await rail()).toEqual([['fc', 'fa'], 'fb', 'fd']);
        expect(await writes(() => drag(page, icon('fa'), icon('fb'), 'before'))).toHaveLength(1);
        expect(await rail()).toEqual(['fc', 'fa', 'fb', 'fd']);
        await expect(page.locator('.rail-folder')).toHaveCount(0);
        await reloadAndWaitForApp(page);
        expect(await rail()).toEqual(['fc', 'fa', 'fb', 'fd']);
        expect((await json(page, '/get_server_rail')).folders).toEqual([]);

        // Leaving a server of a folder of two dissolves it too (DB trigger)
        await drag(page, icon('fb'), icon('fd'), 'center');
        await expect(page.locator('.rail-folder')).toHaveCount(1);
        await api(page, `/leave_server?server_id=${ids.fb}`);
        await reloadAndWaitForApp(page);
        expect(await rail()).toEqual(['fc', 'fa', 'fd']);
        await ctx.close();
    });

    test('the folder menu and its settings, as on Discord', async ({ browser }) => {
        const { ctx, page, icon, rail, writes } = await account(browser, 'menu', ['ma', 'mb', 'mc', 'md']);
        await drag(page, icon('ma'), icon('mb'), 'center');
        await expect(page.locator('.rail-folder')).toHaveCount(1);   // once the server made it
        expect(await rail()).toEqual(['md', 'mc', ['mb', 'ma']]);
        const head = page.locator('.rail-folder .folder-head');
        const tooltip = page.locator('.rail-folder > .container > .tooltip');
        await expect(tooltip).toHaveText('mb, ma');   // no name: its servers'

        // The context menu: mark as read (nothing unread here), Move to…, settings, collapse all
        await head.click({ button: 'right' });
        expect(await page.locator('#folder-menu .ctx-item').evaluateAll(els => els.map(el => el.id)))
            .toEqual(['folder-menu-read', 'folder-menu-move', 'folder-menu-settings', 'folder-menu-close-all']);
        await expect(page.locator('#folder-menu-read')).toBeDisabled();
        await page.locator('#folder-menu-move').hover();
        await expect(page.locator('#folder-move-down')).toBeDisabled();   // already last
        expect(await writes(() => page.locator('#folder-move-top').click())).toHaveLength(1);
        expect(await rail()).toEqual([['mb', 'ma'], 'md', 'mc']);

        // Settings: name, a preset colour, "Done"; nothing is saved before it
        await head.click({ button: 'right' });
        await page.locator('#folder-menu-settings').click();
        await expect(page.locator('#folder-settings')).toBeVisible();
        await expect(page.locator('#folder-color-default')).toHaveClass(/on/);
        await page.locator('#folder-settings-name').fill('Jeux');
        await page.locator('.folder-swatches .folder-swatch').nth(7).click();   // #e74c3c
        await expect(page.locator('#folder-settings-name')).toHaveValue('Jeux');   // kept over the repaint
        await expect(page.locator('.folder-swatches .folder-swatch').nth(7)).toHaveClass(/on/);
        await expect(tooltip).toHaveText('mb, ma');
        expect(await writes(() => page.locator('#folder-settings-done').click())).toHaveLength(2);
        await expect(page.locator('#folder-settings')).toHaveCount(0);
        await expect(tooltip).toHaveText('Jeux');
        await expect(page.locator('.rail-folder')).toHaveAttribute('style', /--folder-color: #e74c3c/);

        // Collapse all (opened from the keyboard: Enter on the focused folder)
        await head.focus();
        await page.keyboard.press('Enter');
        await expect(head).toBeFocused();
        await expect(page.locator(icon('mb'))).toBeVisible();
        await head.click({ button: 'right' });
        await page.locator('#folder-menu-close-all').click();
        await expect(page.locator(icon('mb'))).toBeHidden();

        await reloadAndWaitForApp(page);
        await expect(tooltip).toHaveText('Jeux');
        await expect(page.locator('.rail-folder')).toHaveAttribute('style', /#e74c3c/);
        expect(await rail()).toEqual([['mb', 'ma'], 'md', 'mc']);
        const folderId = await page.locator('.rail-folder').getAttribute('data-folder-id');
        expect(await json(page, `/mark_server_folder_read?folder_id=${folderId}`)).toEqual({ ok: true, channels: [] });
        await ctx.close();
    });

    test('touch: a long press drags, a short swipe does not', async ({ browser }) => {
        const { ctx, page, icon, rail, writes } = await account(browser, 'touch', ['ta', 'tb', 'tc']);
        // Synthetic pointer events: the browser's own touch handling isn't what is tested here
        const touch = (sel, type, y) => page.locator(sel).evaluate((el, [type, y]) => {
            const r = el.getBoundingClientRect();
            const target = type === 'pointerdown' ? el : document;
            target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', button: 0,
                clientX: r.left + r.width / 2, clientY: y ?? r.top + r.height / 2 }));
        }, [type, y]);
        const yOf = async (sel, f) => { const b = await page.locator(sel).boundingBox(); return b.y + b.height * f; };

        // Moving at once = a scroll: nothing is dragged
        await touch(icon('ta'), 'pointerdown');
        await touch(icon('ta'), 'pointermove', await yOf(icon('tc'), 0.1));
        await expect(page.locator('.rail-ghost')).toHaveCount(0);
        await touch(icon('ta'), 'pointerup');

        // Held still: it lifts, then follows the finger
        await touch(icon('ta'), 'pointerdown');
        await page.waitForTimeout(500);
        await expect(page.locator('.rail-ghost')).toHaveCount(1);
        const y = await yOf(icon('tc'), 0.05);
        expect(await writes(async () => {
            await touch(icon('ta'), 'pointermove', y);
            await touch(icon('ta'), 'pointerup', y);
        })).toHaveLength(1);
        expect(await rail()).toEqual(['ta', 'tc', 'tb']);
        await ctx.close();
    });

    test('rail endpoints only touch the account\'s own rail; other tabs follow', async ({ browser }) => {
        const a = await account(browser, 'authz_a', ['aa', 'ab']);
        const b = await account(browser, 'authz_b', ['ba']);
        // Not a member of that server
        expect(await status(b.page, `/move_server?server_id=${a.ids.aa}&place=1`)).toBe(403);
        expect(await status(b.page, `/create_server_folder?target_id=${b.ids.ba}&server_id=${a.ids.aa}`)).toBe(403);
        // Someone else's folder: unknown
        const folder = await json(a.page, `/create_server_folder?target_id=${a.ids.aa}&server_id=${a.ids.ab}`);
        expect(await status(b.page, `/edit_server_folder?folder_id=${folder.id}&field=name&value=x`)).toBe(404);
        expect(await status(b.page, `/mark_server_folder_read?folder_id=${folder.id}`)).toBe(404);
        expect(await status(b.page, `/move_server?server_id=abc&place=1`)).toBe(400);
        expect(await status(b.page, `/move_server?server_id=${b.ids.ba}&place=1&folder=${folder.id}`)).toBe(404);
        expect(await status(a.page, `/move_server?server_id=${a.ids.aa}&place=nan`)).toBe(400);
        expect(await status(a.page, `/edit_server_folder?folder_id=${folder.id}&field=color&value=red`)).toBe(400);
        expect(await status(a.page, `/edit_server_folder?folder_id=${folder.id}&field=account&value=1`)).toBe(400);

        // A second tab of the account gets the change over its socket
        await reloadAndWaitForApp(a.page);
        const other = await a.ctx.newPage();
        await other.goto(a.page.url());
        await waitForAppReady(other);
        await expect(other.locator('.rail-folder')).toHaveCount(1);
        await a.page.locator('.rail-folder .folder-head').click({ button: 'right' });
        await a.page.locator('#folder-menu-settings').click();
        await a.page.locator('#folder-settings-name').fill('Partagé');
        await a.page.locator('#folder-settings-done').click();
        await expect(other.locator('.rail-folder > .container > .tooltip')).toHaveText('Partagé');
        // Only the rail changed there: the servers it loaded are the same objects
        expect(await other.evaluate((id) => window.global.servers[id].__mark = 1, a.ids.aa)).toBe(1);
        await api(a.page, `/edit_server_folder?folder_id=${folder.id}&field=open&value=true&client_id=`);
        await expect(other.locator(`#server-item-${a.ids.aa}`)).toBeVisible();
        expect(await other.evaluate((id) => window.global.servers[id].__mark, a.ids.aa)).toBe(1);

        // « Marquer le dossier comme lu »: b writes in aa, a reads the whole folder at once
        await api(a.page, `/edit_server_property?property=is_community&server_id=${a.ids.aa}&value=true`);
        await api(b.page, `/join_community_server?server_id=${a.ids.aa}`);
        const general = (await json(a.page, `/get_serv_content?server_id=${a.ids.aa}`)).channels[0].id;
        await api(b.page, `/send_message?conv=${encodeURIComponent(JSON.stringify({ id: general }))}&content=hi&reply=`);
        await reloadAndWaitForApp(a.page);
        await expect(a.page.locator('.rail-folder > .container > .indicator')).toHaveClass(/smol/);
        await a.page.locator('.rail-folder .folder-head').click({ button: 'right' });
        await a.page.locator('#folder-menu-read').click();
        await expect(a.page.locator('.rail-folder > .container > .indicator')).not.toHaveClass(/smol/);
        await reloadAndWaitForApp(a.page);
        await expect(a.page.locator('.rail-folder > .container > .indicator')).not.toHaveClass(/smol/);
        await a.ctx.close();
        await b.ctx.close();
    });
});
