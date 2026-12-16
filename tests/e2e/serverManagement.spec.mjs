import { test, expect } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createServerViaUi, openServerFromSidebarById } from './helpers/serverHelpers.mjs';
import { reloadAndWaitForApp } from './helpers/messagingHelpers.mjs';
import { acceptDialog } from './helpers/dialogHelpers.mjs';

const TEST_TIMEOUT = 120000;

// ─── Thin API helpers (used only for ops that have no accessible UI path) ─────

async function apiPost(page, path) {
    return page.evaluate(async (path) => {
        const r = await fetch(path, { method: 'POST', credentials: 'include' });
        if (!r.ok) { const t = await r.text(); throw new Error(`POST ${path} → ${r.status}: ${t}`); }
        return r.json();
    }, path);
}

async function apiGet(page, path) {
    return page.evaluate(async (path) => {
        const r = await fetch(path, { credentials: 'include' });
        if (!r.ok) { const t = await r.text(); throw new Error(`GET ${path} → ${r.status}: ${t}`); }
        return r.json();
    }, path);
}

// ─── Channel helpers — creation via window.createChan (same as forum.spec) ────

/**
 * Creates a textual channel via the frontend helper, then waits for the
 * sidebar entry `#channel-conv-{id}` to appear. Returns the channel ID.
 */
async function createTextualChannelViaUi(page) {
    const before = await page.evaluate(() =>
        (window.global?.state?.currentServer?.dirs?.channels || []).map((c) => Number(c.id)),
    );

    await page.evaluate(() => window.createChan('textual'));

    await page.waitForFunction((prev) => {
        const channels = window.global?.state?.currentServer?.dirs?.channels || [];
        return channels.length > prev.length;
    }, before, { timeout: 10000 });

    const channelId = await page.evaluate((prev) => {
        const ch = (window.global?.state?.currentServer?.dirs?.channels || [])
            .find((c) => !prev.includes(Number(c.id)));
        return ch ? Number(ch.id) : null;
    }, before);

    expect(channelId).toBeTruthy();

    // Sidebar entry must be visible right away
    await expect(page.locator(`#channel-conv-${channelId}`)).toBeVisible({ timeout: 10000 });

    return channelId;
}

// ─── Sidebar UI helpers ───────────────────────────────────────────────────────

const MENU = '#channel-menu';

/** Right-click on a sidebar item, then one item of its menu (channel-menu-*.html). */
async function sidebarMenu(page, selector, itemId) {
    await page.locator(selector).click({ button: 'right' });
    await expect(page.locator(MENU)).toBeVisible();
    await page.locator(`${MENU} #${itemId}`).click();
}

/** Status of the `endpoint` request (its URL containing `marker`) that `trigger()` sends. */
async function requestStatus(page, endpoint, marker, trigger) {
    const response = page.waitForResponse((r) => r.url().includes(`/${endpoint}?`) && r.url().includes(marker));
    await trigger();
    return (await response).status();
}

/** Server menu › "Créer une catégorie". Returns the new category ({id, name}). */
async function createCategoryViaUi(page) {
    const ids = () => page.evaluate(() => (window.global?.state?.currentServer?.dirs?.cat || []).map((c) => Number(c.id)));
    const before = await ids();
    await page.locator('#server-infos').click();
    await page.locator('#server-settings .item[onclick="createCat()"]').click();
    await expect.poll(async () => (await ids()).length, { timeout: 10000 }).toBe(before.length + 1);
    return page.evaluate((prev) => (window.global.state.currentServer.dirs.cat)
        .find((c) => !prev.includes(Number(c.id))), before);
}

// ─── Channel permission helpers ───────────────────────────────────────────────

async function toggleChannelPrivacy(page, channelId, channelType) {
    return apiPost(page, `/edit_channel_permissions?channelId=${channelId}&channelType=${channelType}&action=togglePrivacy`);
}

async function addRoleToChannel(page, channelId, channelType, roleId) {
    const allow = encodeURIComponent(JSON.stringify(['view-channels', 'send-messages']));
    return apiPost(page, `/edit_channel_permissions?channelId=${channelId}&channelType=${channelType}&action=set&roleId=${roleId}&allow=${allow}`);
}

async function getChannelPermissions(page, channelId, channelType) {
    return apiGet(page, `/get_channel_permissions?channelId=${channelId}&channelType=${channelType}`);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

test.describe('Server management — E2E', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('Textual channel lifecycle: create via UI, sidebar appears, rename, delete → sidebar gone', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_smgmt_ch_${suffix}`);
        await waitForAppReady(page);

        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);

        // ── 1. Create channel via frontend function ────────────────────────────
        const channelId = await createTextualChannelViaUi(page);
        const sidebarEntry = page.locator(`#channel-conv-${channelId}`);
        await expect(sidebarEntry).toBeVisible();

        // ── 2. Rename in the channel settings (sidebar right-click › Overview › save bar) ──
        // Regression: the sidebar's data-type "conv" was sent as channel_type → 400
        const newName = `secret-room-${suffix}`;
        await sidebarMenu(page, `#channel-conv-${channelId}`, 'edit-channel-item');
        await expect(page.locator('#channels-params')).toBeVisible({ timeout: 5000 });
        await page.fill('#name-input', newName);
        expect(await requestStatus(page, 'edit_server_channel', 'field=name',
            () => page.press('#name-input', 'Enter'))).toBe(200);   // Enter = the save bar's button
        await expect(page.locator('#formChannel')).toBeHidden();
        await page.evaluate(() => window.closeMenu('#channels-params'));

        // Saved server side: still there once the server structure is reloaded
        await page.evaluate((id) => window.loadServer(id), serverId);
        await expect(sidebarEntry).toContainText(newName, { timeout: 10000 });

        // ── 3. Toggle privacy on/off ──────────────────────────────────────────
        const p1 = await toggleChannelPrivacy(page, channelId, 'textual');
        expect(p1.is_private).toBe(true);

        const p2 = await toggleChannelPrivacy(page, channelId, 'textual');
        expect(p2.is_private).toBe(false);

        // ── 4. Delete it from its settings ("Supprimer le salon") ─────────────
        // (the right-click menu's delete is covered by channelMenu.spec)
        await sidebarMenu(page, `#channel-conv-${channelId}`, 'edit-channel-item');
        await page.locator('#channels-params .settings-delete-item').click();
        expect(await requestStatus(page, 'edit_server_channel', 'action=delete', () => acceptDialog(page))).toBe(200);
        // The sidebar follows on its own, no reload
        await sidebarEntry.waitFor({ state: 'detached', timeout: 10000 });
        await expect(page.locator('#channels-params')).toBeHidden();

        // ── 5. Reload and confirm channel is gone from state ──────────────────
        await reloadAndWaitForApp(page);
        await openServerFromSidebarById(page, serverId);

        const stillExists = await page.evaluate(({ srvId, chId }) => {
            const server = window.global?.state?.currentServer;
            if (!server || Number(server.id) !== Number(srvId)) return false;
            return (server.dirs?.channels || []).some((c) => Number(c.id) === Number(chId));
        }, { srvId: serverId, chId: channelId });

        expect(stillExists).toBe(false);
    });

    test('Category lifecycle through the UI: create, rename, move a channel in, delete', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_smgmt_cat_${suffix}`);
        await waitForAppReady(page);

        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);

        // ── 1. Server menu › Créer une catégorie ──────────────────────────────
        const cat = await createCategoryViaUi(page);
        expect(cat.name).toBe('New Category');
        const catTitle = `.title[data-type="cat"][data-id="${cat.id}"]`;
        await expect(page.locator(catTitle)).toBeVisible();

        // ── 2. Rename it: right-click › Modifier la catégorie › save bar ──────
        const catName = `My Category ${suffix}`;
        await sidebarMenu(page, catTitle, 'edit-cat-item');
        await expect(page.locator('#cat-params')).toBeVisible({ timeout: 5000 });
        await page.fill('#cat-name-input', catName);
        expect(await requestStatus(page, 'edit_server_category', 'field=name',
            () => page.press('#cat-name-input', 'Enter'))).toBe(200);
        await expect(page.locator('#formCat')).toBeHidden();
        await page.evaluate(() => window.closeMenu('#cat-params'));
        await expect(page.locator(catTitle)).toContainText(catName.toUpperCase());

        // ── 3. A channel, moved in with right-click › Déplacer vers… ──────────
        const channelId = await createTextualChannelViaUi(page);
        await page.locator(`#channel-conv-${channelId}`).click({ button: 'right' });
        await page.locator('#channel-menu-move').hover();
        expect(await requestStatus(page, 'edit_server_channel', 'field=category',
            () => page.locator('.ctx-submenu .ctx-item').filter({ hasText: catName }).click())).toBe(200);
        await expect(page.locator(`.group:has(${catTitle}) #channel-conv-${channelId}`)).toBeVisible();

        // ── 4. Reload: the name and the channel's category were saved ─────────
        await reloadAndWaitForApp(page);
        await openServerFromSidebarById(page, serverId);

        const saved = await page.evaluate(({ srvId, catId, chId }) => {
            const server = window.global?.state?.currentServer;
            if (!server || Number(server.id) !== Number(srvId)) return null;
            return {
                name: (server.dirs?.cat || []).find((c) => Number(c.id) === Number(catId))?.name,
                category: (server.dirs?.channels || []).find((c) => Number(c.id) === Number(chId))?.category,
            };
        }, { srvId: serverId, catId: cat.id, chId: channelId });
        expect(saved).toEqual({ name: catName, category: cat.id });
        await expect(page.locator(`.group:has(${catTitle}) #channel-conv-${channelId}`)).toBeVisible({ timeout: 10000 });

        // ── 5. Delete it from its settings: its channel moves out, and stays ──
        // (the right-click menu's delete is covered by channelMenu.spec)
        await sidebarMenu(page, catTitle, 'edit-cat-item');
        await page.locator('#cat-params .item.crit').click();
        expect(await requestStatus(page, 'edit_server_category', 'action=delete', () => acceptDialog(page))).toBe(200);
        await expect(page.locator(catTitle)).toHaveCount(0, { timeout: 10000 });
        await expect(page.locator(`#channel-conv-${channelId}`)).toBeVisible();
        expect(await page.evaluate(({ catId }) =>
            (window.global.state.currentServer.dirs.cat || []).some((c) => Number(c.id) === Number(catId)), { catId: cat.id })).toBe(false);
    });

    test('Role lifecycle: create, assign to private channel, permissions visible, delete', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_smgmt_role_${suffix}`);
        await waitForAppReady(page);

        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);

        // Create a role
        const { id: roleId } = await apiPost(page, `/edit_server_role?server_id=${serverId}&action=create`);
        expect(roleId).toBeTruthy();

        // Create a textual channel via UI
        const channelId = await createTextualChannelViaUi(page);
        await expect(page.locator(`#channel-conv-${channelId}`)).toBeVisible();

        // Make it private and add the role
        const privacyResult = await toggleChannelPrivacy(page, channelId, 'textual');
        expect(privacyResult.is_private).toBe(true);

        await addRoleToChannel(page, channelId, 'textual', roleId);

        // get_channel_permissions shows the role entry
        const perms = await getChannelPermissions(page, channelId, 'textual');
        expect(Array.isArray(perms)).toBe(true);
        const roleEntry = perms.find((p) => Number(p.role) === Number(roleId));
        expect(roleEntry).toBeDefined();

        // Cleanup
        await apiPost(page, `/edit_server_channel?server_id=${serverId}&action=delete&targetId=${channelId}&channel_type=textual`);
        await apiPost(page, `/edit_server_role?server_id=${serverId}&action=delete&targetId=${roleId}`);
    });

    test('Non-textual channel types (vocal, drive): created, shown in the sidebar, deleted from it', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_smgmt_types_${suffix}`);
        await waitForAppReady(page);

        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);

        // ── vocal channel ─────────────────────────────────────────────────────
        const beforeVocal = await page.evaluate(() =>
            (window.global?.state?.currentServer?.dirs?.vocals || []).map((c) => Number(c.id)),
        );
        await page.evaluate(() => window.createChan('vocal'));
        await page.waitForFunction((prev) => {
            return (window.global?.state?.currentServer?.dirs?.vocals || []).length > prev.length;
        }, beforeVocal, { timeout: 10000 });

        const vocalId = await page.evaluate((prev) => {
            const ch = (window.global?.state?.currentServer?.dirs?.vocals || [])
                .find((c) => !prev.includes(Number(c.id)));
            return ch ? Number(ch.id) : null;
        }, beforeVocal);
        expect(vocalId).toBeTruthy();
        await expect(page.locator(`#channel-vocal-${vocalId}`)).toBeVisible({ timeout: 10000 });

        // ── drive channel ─────────────────────────────────────────────────────
        const beforeDrive = await page.evaluate(() =>
            (window.global?.state?.currentServer?.dirs?.drives || []).map((c) => Number(c.id)),
        );
        await page.evaluate(() => window.createChan('drive'));
        await page.waitForFunction((prev) => {
            return (window.global?.state?.currentServer?.dirs?.drives || []).length > prev.length;
        }, beforeDrive, { timeout: 10000 });

        const driveId = await page.evaluate((prev) => {
            const ch = (window.global?.state?.currentServer?.dirs?.drives || [])
                .find((c) => !prev.includes(Number(c.id)));
            return ch ? Number(ch.id) : null;
        }, beforeDrive);
        expect(driveId).toBeTruthy();
        await expect(page.locator(`#channel-drive-${driveId}`)).toBeVisible({ timeout: 10000 });

        // ── Delete both with right-click › Supprimer le salon ─────────────────
        for (const [type, id] of [['vocal', vocalId], ['drive', driveId]]) {
            await sidebarMenu(page, `#channel-${type}-${id}`, 'channel-menu-delete');
            expect(await requestStatus(page, 'edit_server_channel', `channel_type=${type}`, () => acceptDialog(page))).toBe(200);
            await page.locator(`#channel-${type}-${id}`).waitFor({ state: 'detached', timeout: 10000 });
        }

        // Gone server side too
        await reloadAndWaitForApp(page);
        await openServerFromSidebarById(page, serverId);
        const left = await page.evaluate(({ v, d }) => {
            const dirs = window.global.state.currentServer.dirs;
            return [(dirs.vocals || []).some((c) => Number(c.id) === v), (dirs.drives || []).some((c) => Number(c.id) === d)];
        }, { v: vocalId, d: driveId });
        expect(left).toEqual([false, false]);
    });
});
