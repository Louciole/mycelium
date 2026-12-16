// Member list beside server channels (static/member-list.mjs, templates member-list*.html):
// groups per role shown separately (role.hoist) / online / offline with counts, custom statuses,
// live presence and arrivals (routes/discovery.py notify_member_added, subscribe), the role
// editor's "display separately" switch, the open/closed state kept in localStorage, the drive
// layout and the mobile drawer.
import { test, expect, devices } from '@playwright/test';
import { loginUser, SERVER_URL } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { reloadAndWaitForApp } from './helpers/messagingHelpers.mjs';
import { api, json, enc, userId, giveRole, createRole, setupServer, openServer, createChannel } from './helpers/permissionHelpers.mjs';

const TEST_TIMEOUT = 150000;

const group = (page, id) => page.locator(`#member-list .member-group[data-group="${id}"]`);
const membersOf = (page, id) => group(page, id).locator('.member').evaluateAll(els => els.map(el => Number(el.dataset.uid)).sort());
const row = (page, uid) => page.locator(`#member-list .member[data-uid="${uid}"]`);
const setHoist = (page, serverId, roleId, on) => api(page, `/edit_server_role?server_id=${serverId}&targetId=${roleId}&field=hoist&value=${on}`);
const setStatus = (page, status) => api(page, `/change_status?value=${enc(JSON.stringify({ text: null, emoji: null, expiration: null, ...status }))}`);

test.describe('Member list', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('groups: roles shown separately, online, offline, counts and statuses, all live', async ({ browser }) => {
        const s = await setupServer(browser, 'mlist', 3);
        const [m0, m1, m2] = s.members;
        const top = await createRole(s.owner, s.serverId, { name: 'Top', color: '#e91e63' });
        const mid = await createRole(s.owner, s.serverId, { name: 'Mid', color: '#3498db' });
        const plain = await createRole(s.owner, s.serverId, { name: 'Plain', color: '#2ecc71' });
        await setHoist(s.owner, s.serverId, top, true);
        await setHoist(s.owner, s.serverId, mid, true);
        // m0 holds both roles shown separately: listed once, under the highest
        for (const [role, m] of [[top, m0], [mid, m0], [mid, m1], [plain, m2]]) await giveRole(s.owner, s.serverId, role, m.id);
        expect((await json(s.owner, `/get_serv_content?server_id=${s.serverId}`)).roles.find(r => r.id === top).hoist).toBe(true);
        await setStatus(m1.page, { mode: 2, text: 'En réunion', emoji: '📅' });
        await m2.page.context().close();   // m2 offline

        await openServer(s.owner, s.serverId);
        await expect(s.owner.locator('#member-list')).toBeVisible();   // open by default
        await expect(s.owner.locator('#member-list .member-list-total')).toHaveText('TOTAL — 4');
        await expect(s.owner.locator('#member-list .member-group')).toHaveCount(4);
        expect(await s.owner.locator('#member-list .member-group').evaluateAll(els => els.map(el => el.dataset.group)))
            .toEqual([`role-${top}`, `role-${mid}`, 'online', 'offline']);
        expect(await membersOf(s.owner, `role-${top}`)).toEqual([m0.id]);
        expect(await membersOf(s.owner, `role-${mid}`)).toEqual([m1.id]);
        expect(await membersOf(s.owner, 'online')).toEqual([s.ownerId]);
        expect(await membersOf(s.owner, 'offline')).toEqual([m2.id]);
        await expect(group(s.owner, `role-${top}`).locator('.member-group-title')).toHaveText('Top — 1');
        // Status: custom text under the name, dot per mode; offline rows dimmed, the role colour kept
        await expect(row(s.owner, m1.id).locator('.member-status')).toHaveText('📅 En réunion');
        await expect(row(s.owner, m1.id).locator('.activity')).toHaveClass(/RED/);
        await expect(row(s.owner, m2.id)).toHaveClass(/offline/);
        await expect(row(s.owner, m2.id).locator('.activity')).toHaveClass(/spymode/);
        await expect(row(s.owner, m2.id).locator('.name')).toHaveAttribute('style', /#2ecc71/);
        await expect(row(s.owner, s.ownerId).locator('.member-status')).toHaveCount(0);   // "Online" is not a custom status

        // Live: someone joins (loaded after the socket opened: their status is followed too)
        const ctx = await browser.newContext();
        const late = await ctx.newPage();
        await loginUser(late, `e2e_mlist_late_${s.stamp}`);
        await waitForAppReady(late);
        await api(late, `/join_community_server?server_id=${s.serverId}`);
        const lateId = await userId(late);
        await expect(row(s.owner, lateId)).toBeVisible({ timeout: 10000 });
        await expect.poll(() => membersOf(s.owner, 'online')).toEqual([s.ownerId, lateId].sort());
        // A status change in the same group repaints that row only (the others keep their DOM)
        await row(s.owner, m0.id).evaluate(el => { el.dataset.kept = '1'; });
        await setStatus(late, { mode: 0, text: 'Coucou', emoji: '🍄' });
        await expect(row(s.owner, lateId).locator('.member-status')).toHaveText('🍄 Coucou', { timeout: 10000 });
        await expect(row(s.owner, m0.id)).toHaveAttribute('data-kept', '1');
        // A malformed subscription is refused, not a server error
        const clientId = await late.evaluate(() => window.global.state.clientID);
        for (const items of ['["abc"]', 'not json', '{"a":1}']) {
            expect((await api(late, `/subscribe?client_id=${clientId}&cat=user&items=${enc(items)}`, { expectOk: false })).status).toBe(400);
        }
        expect((await api(late, `/subscribe?client_id=nope&cat=user&items=[1]`, { expectOk: false })).status).toBe(400);
        await ctx.close();
        await expect.poll(() => membersOf(s.owner, 'offline'), { timeout: 15000 }).toEqual([m2.id, lateId].sort());
        await expect(group(s.owner, 'offline').locator('.member-group-title')).toContainText('— 2');

        // Leaving the server: gone from the list, roles dropped
        await api(m1.page, `/leave_server?server_id=${s.serverId}`);
        await expect(row(s.owner, m1.id)).toHaveCount(0, { timeout: 10000 });
        await expect(group(s.owner, `role-${mid}`)).toHaveCount(0);
        await api(m1.page, `/join_community_server?server_id=${s.serverId}`);
        expect((await json(s.owner, `/get_serv_content?server_id=${s.serverId}`)).members.find(m => m.id === m1.id).roles).toEqual([]);
        await expect.poll(() => membersOf(s.owner, 'online'), { timeout: 10000 }).toEqual([s.ownerId, m1.id].sort());
        await s.close();
    });

    test('role editor: "display separately" regroups the list live, for every member', async ({ browser }) => {
        const s = await setupServer(browser, 'mlist_hoist', 1);
        const [m0] = s.members;
        const role = await createRole(s.owner, s.serverId, { name: 'Crew' });
        await giveRole(s.owner, s.serverId, role, m0.id);
        await openServer(s.owner, s.serverId);
        await openServer(m0.page, s.serverId);
        expect(await membersOf(m0.page, 'online')).toEqual([s.ownerId, m0.id].sort());

        await s.owner.evaluate(() => window.openServerParams());
        await s.owner.locator('#server-roles-tab').click();
        await s.owner.locator(`#role-list-rows .role-row[data-id="${role}"] .role-name`).click();
        const hoist = s.owner.locator('#role-hoist');
        await expect(hoist).not.toBeChecked();
        await s.owner.locator('.role-hoist-option .switch').click();
        await expect(hoist).toBeChecked();
        await expect.poll(() => membersOf(s.owner, `role-${role}`)).toEqual([m0.id]);
        await expect.poll(() => membersOf(m0.page, `role-${role}`), { timeout: 10000 }).toEqual([m0.id]);
        expect((await json(s.owner, `/get_serv_content?server_id=${s.serverId}`)).roles.find(r => r.id === role).hoist).toBe(true);
        // A member without manage-roles can't change it
        expect((await api(m0.page, `/edit_server_role?server_id=${s.serverId}&targetId=${role}&field=hoist&value=false`, { expectOk: false })).status).toBe(403);
        expect((await api(s.owner, `/edit_server_role?server_id=${s.serverId}&targetId=${role}&field=hoist&value=maybe`, { expectOk: false })).status).toBe(400);

        await s.owner.locator('.role-hoist-option .switch').click();
        await expect.poll(() => membersOf(m0.page, 'online'), { timeout: 10000 }).toEqual([s.ownerId, m0.id].sort());
        await expect(group(m0.page, `role-${role}`)).toHaveCount(0);
        await s.close();
    });

    test('fixed width, open/closed kept across reloads, beside the whole drive', async ({ browser }) => {
        const s = await setupServer(browser, 'mlist_layout', 0);
        const page = s.owner;
        await openServer(page, s.serverId);
        const list = page.locator('#member-list');
        await expect(list).toBeVisible();
        expect((await list.boundingBox()).width).toBe(240);
        await expect(page.locator('.member-list-toggle').first()).toHaveClass(/active/);

        await page.locator('.member-list-toggle').first().click();
        await expect(list).toHaveCount(0);
        expect(await page.evaluate(() => localStorage.getItem('member_list_open'))).toBe('false');
        await openServer(page, s.serverId);
        await expect(list).toHaveCount(0);
        await expect(page.locator('.member-list-toggle').first()).not.toHaveClass(/active/);
        await page.locator('.member-list-toggle').first().click();
        await expect(list).toBeVisible();

        // Drive: the list runs from under the header, beside the drive's own toolbar
        const drive = await createChannel(page, s.serverId, 'drive');
        await openServer(page, s.serverId);
        await page.evaluate((id) => { location.hash = `${location.hash.slice(1).split('/')[0]}/drive/${id}`; }, drive);
        await page.locator('.drive-top').waitFor({ state: 'visible', timeout: 10000 });
        const [header, top, box] = await page.evaluate(() => [
            document.querySelector('#drive-view > .selected-info').getBoundingClientRect().toJSON(),
            document.querySelector('.drive-top').getBoundingClientRect().toJSON(),
            document.querySelector('#member-list').getBoundingClientRect().toJSON()]);
        expect(Math.abs(box.top - header.bottom)).toBeLessThanOrEqual(1);
        expect(top.right).toBeLessThanOrEqual(box.left + 1);
        expect(box.width).toBe(240);
        await s.close();
    });

    test('mobile: a drawer over the channel, closed by the backdrop and on the next channel', async ({ browser }) => {
        const ctx = await browser.newContext({ ...devices['Pixel 7'] });
        const page = await ctx.newPage();
        const stamp = Date.now();
        await loginUser(page, `e2e_mlist_mobile_${stamp}`);
        await waitForAppReady(page);
        const server = await json(page, '/create_server?name=Mobile');
        const other = await createChannel(page, server.id);
        await reloadAndWaitForApp(page);
        await page.evaluate((id) => { location.hash = String(id); }, server.id);
        await page.waitForFunction(() => window.global?.state?.activeChan?.id);
        const general = await page.evaluate(() => window.global.state.activeChan.id);
        await page.evaluate(([sid, id]) => { location.hash = `${sid}/textual/${id}`; }, [server.id, general]);
        await expect(page.locator('.member-list-toggle').first()).toBeVisible({ timeout: 10000 });
        await expect(page.locator('#member-list')).toHaveCount(0);   // closed by default on a phone

        await page.locator('.member-list-toggle').first().click();
        const list = page.locator('#member-list');
        await expect(list).toBeVisible();
        const viewport = page.viewportSize();
        await expect.poll(async () => { const b = await list.boundingBox(); return Math.round(b.x + b.width); }).toBe(viewport.width);   // slid in
        const box = await list.boundingBox();
        expect(box.width).toBeLessThan(viewport.width);
        expect(box.height).toBeGreaterThanOrEqual(viewport.height - 1);
        await expect(list.locator('.member')).toHaveCount(1);

        await page.mouse.click(10, viewport.height / 2);   // the dimmed backdrop
        await expect(list).toHaveCount(0);
        await page.locator('.member-list-toggle').first().click();
        await expect(list).toBeVisible();
        // Another channel opens without it, coming back finds it closed, and nothing was stored
        expect(await page.evaluate(() => window.global.state.memberListMobileOpen)).toBe(`#${server.id}/textual/${general}`);
        await page.evaluate(([sid, id]) => { location.hash = `${sid}/textual/${id}`; }, [server.id, other]);
        await expect(page.locator(`#channel-conv-${other}`)).toHaveClass(/selected/);
        await expect(list).toHaveCount(0);
        await page.evaluate(([sid, id]) => { location.hash = `${sid}/textual/${id}`; }, [server.id, general]);
        await expect(page.locator(`#channel-conv-${general}`)).toHaveClass(/selected/);
        await expect(page.locator('.member-list-toggle').first()).toBeVisible();
        await expect(list).toHaveCount(0);
        expect(await page.evaluate(() => localStorage.getItem('member_list_open'))).toBeNull();
        await ctx.close();
    });
});
