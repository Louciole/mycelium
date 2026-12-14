import { test, expect } from '@playwright/test';
import { loginUser, APP_DEBUG } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createServerViaUi, openServerFromSidebarById } from './helpers/serverHelpers.mjs';
import { createNoteChannelViaUi, openNoteChannel, waitForNoteChannelLoaded, getFirstBlockOfType } from './helpers/workspaceHelpers.mjs';
import { setupServer, openServer, createRole, giveRole } from './helpers/permissionHelpers.mjs';

// Notes › mail block (routes/mail_blocks.py, mail_worker.py, static/workspaces/mailBlock.mjs).
// The server runs in DEBUG: its sending address is on a .test host, so every mail lands in
// mailer.captured(), on disk: the worker sends them (read back with get_debug_mails); "bounce…" recipients are refused for
// good (550), "full…" ones for now (452). The worker sends .test mails without pacing.

const TEST_TIMEOUT = 150000;

/** JSON POST from the page's session; polls the mail jobs like the UI does. */
async function api(page, path, body) {
    return page.evaluate(async ({ path, body }) => {
        const init = { method: 'POST', credentials: 'include' };
        if (body) { init.body = JSON.stringify(body); init.headers = { 'Content-Type': 'application/json' }; }
        let r = await fetch(path, init);
        let text = await r.text();
        const job = r.status === 200 && text.startsWith('{"job"') ? JSON.parse(text).job : null;
        while (job && r.status === 200 && (text.startsWith('{"job"') || text === '{"pending": true}')) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            r = await fetch(`get_mail_job?job=${encodeURIComponent(job)}`, { method: 'POST', credentials: 'include' });
            text = await r.text();
        }
        return { status: r.status, text, json: (() => { try { return JSON.parse(text); } catch (e) { return null; } })() };
    }, { path, body });
}

const errorOf = (res) => res.text.trim().split(/\s+/).pop();

async function mailsOf(page, address) {
    const res = await api(page, 'get_debug_mails', { address });
    return res.status === 200 ? res.json : [];
}

/** A verified sending address of the server (add, then the code it mailed itself). */
async function addIdentity(page, serverId, address) {
    const added = await api(page, `add_mail_identity?server_id=${serverId}`, { address, password: 'ok', display_name: 'Le bureau' });
    expect(added.status, added.text).toBe(200);
    const code = (await mailsOf(page, address)).at(-1).body.match(/\b(\d{6})\b/)[1];
    const verified = await api(page, `verify_mail_identity?identity_id=${added.json.id}`, { code });
    expect(verified.json?.verified).toBe(true);
    return added.json.id;
}

/** The first text block of the note becomes a `type` block ("/mail", "/database"). */
async function turnInto(page, channelId, blockUuid, initiator, type) {
    const el = page.locator(`[data-block-id="${blockUuid}"] .content`);
    await el.click();
    await page.keyboard.type(initiator);
    await page.waitForFunction(({ id, uuid, type }) => window.global?.notes?.[id]?.blocks?.[uuid]?.type === type,
        { id: channelId, uuid: blockUuid, type }, { timeout: 10000 });
}

/** A database of three people (Name, Email) then a mail block under it. Returns their uuids. */
async function databaseAndMail(page, channelId, people) {
    await waitForNoteChannelLoaded(page, channelId);
    await page.waitForFunction((id) => Object.values(window.global?.notes?.[id]?.blocks || {}).some((b) => b.type === 'text'),
        channelId, { timeout: 10000 });
    const dbUuid = await getFirstBlockOfType(page, channelId, 'text');
    await turnInto(page, channelId, dbUuid, '/database', 'database');
    await page.waitForFunction((uuid) => window.global?.state?.databaseViews?.[uuid]?.database?.id !== undefined, dbUuid, { timeout: 15000 });

    const db = await page.evaluate((uuid) => {
        const view = window.global.state.databaseViews[uuid];
        return { id: view.database.id, name: view.columns[0].id, row: view.rows[0].id };
    }, dbUuid);
    const save = (what, body) => api(page, `save_database_${what}`, { channel: channelId, database_id: db.id, ...body });
    const email = Number((await save('column', { column: { name: 'Email', type: 'text', position: 1 } })).text);
    const rows = [db.row];
    for (let i = 1; i < people.length; i++) rows.push(Number((await save('row', { row: { position: 1 + i } })).text));
    for (const [i, [name, address]] of people.entries()) {
        await save('cell', { cell: { row_id: rows[i], column_id: db.name, value: name } });
        await save('cell', { cell: { row_id: rows[i], column_id: email, value: address } });
    }
    await page.evaluate((uuid) => window.global.state.databaseViews[uuid].load(), dbUuid);

    const mailUuid = await page.evaluate(({ id, after }) => {
        const editor = window.global.state.noteEditor;
        return editor.createBlock({ afterBlockId: after });
    }, { id: channelId, after: dbUuid });
    await turnInto(page, channelId, mailUuid, '/mail', 'mail');
    await expect(page.locator(`[data-block-id="${mailUuid}"] .mail-subject`)).toBeVisible({ timeout: 10000 });
    return { dbUuid, mailUuid, rows, emailColumn: email };
}

test.describe('Notes mail block', () => {
    // Reads the mails the server captured (get_debug_mails): only a DEBUG app has them
    test.skip(!APP_DEBUG, 'needs a DEBUG app (get_debug_mails)');
    test.setTimeout(TEST_TIMEOUT);

    test('a database of the page: variables, test, confirm, send, refusals, stamp, unsubscribe', async ({ page }) => {
        const stamp = Date.now();
        await loginUser(page, `e2e_mailblock_${stamp}`);
        await waitForAppReady(page);
        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);
        const sender = `bureau.${stamp}@mon-asso.test`;
        const identityId = await addIdentity(page, serverId, sender);

        const channelId = await createNoteChannelViaUi(page);
        await openNoteChannel(page, channelId);
        const alice = `alice.${stamp}@mon-asso.test`;
        const bounce = `bounce.${stamp}@mon-asso.test`;
        const { dbUuid, mailUuid, rows } = await databaseAndMail(page, channelId,
            [['Alice', alice], ['Bob', bounce], ['Chloé', 'pas-une-adresse']]);
        const block = page.locator(`[data-block-id="${mailUuid}"]`);

        await block.locator('.mail-from').selectOption(String(identityId));
        await block.locator('.mail-modes button').first().click();
        // The page's database, its address column found by name
        await expect(block.locator('.mail-database')).toHaveValue(dbUuid);
        await expect(block.locator('.mail-column option:checked')).toHaveText('Email');
        await expect(block.locator('.mail-count')).toContainText('2 of 3 rows');
        await expect(block.locator('.mail-count')).toContainText('1 invalid address');
        await expect(block.locator('.mail-chip.bad')).toHaveText('pas-une-adresse');

        await block.locator('.mail-subject').fill('Bonjour {{ROW("Name")}}');
        // "{{" in the body: the recipient's columns
        const body = block.locator('.mail-body');
        await body.click();
        await page.keyboard.type('Salut {{');
        const menu = block.locator('.mail-vars');
        await expect(menu).toBeVisible();
        await expect(menu.locator('.slash-menu-label')).toHaveText(['Name', 'Email', 'A cell of « Untitled Database »', 'Write a formula']);
        // Under the line being typed, not over it
        const [field, box] = [await body.boundingBox(), await menu.boundingBox()];
        expect(box.y).toBeGreaterThan(field.y + 16);
        expect(box.height).toBeLessThanOrEqual(340);   // .slash-menu max-height
        await page.screenshot({ path: 'test-results/mail-block-vars.png' });
        // What follows the braces filters it; arrows + Enter choose
        await page.keyboard.type('em');
        await expect(menu.locator('.slash-menu-label')).toHaveText(['Email', 'Write a formula']);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Enter');
        await expect(body).toHaveValue('Salut {{ROW("Email")}}');
        await expect(menu).toHaveCount(0);
        await body.fill('Salut {{');
        await body.press('End');
        await page.keyboard.type('N');
        await menu.locator('.slash-menu-item', { hasText: 'Name' }).click();
        await expect(body).toHaveValue('Salut {{ROW("Name")}}');
        await page.keyboard.type(', à bientôt.');
        await expect(block.locator('.mail-send')).toHaveText('Send to 2 people');

        // A test goes to the sender's own address, the first recipient's values in it
        await block.locator('.mail-test').click();
        await expect(block.locator('.mail-notice')).toContainText('Test sent to');
        const own = (await block.locator('.mail-notice').textContent()).replace(/.*Test sent to\s*/, '').trim();
        const test = (await mailsOf(page, own)).at(-1);
        expect(test.subject).toBe('[Test] Bonjour Alice');
        expect(test.body).toContain('Salut Alice, à bientôt.');

        // Confirm: each mail as it goes
        await block.locator('.mail-send').click();
        const confirm = page.locator('.mail-confirm');
        await expect(confirm.locator('.mail-preview-to')).toHaveText(alice);
        await expect(confirm.locator('.mail-preview-subject')).toHaveText('Bonjour Alice');
        await confirm.locator('.mail-next').click();
        await expect(confirm.locator('.mail-preview-to')).toHaveText(bounce);
        await expect(confirm.locator('.mail-preview-body')).toContainText('Salut Bob');
        await page.screenshot({ path: 'test-results/mail-block-confirm.png' });
        await confirm.locator('.mail-confirm-send').click();
        await expect(confirm).toHaveCount(0);

        // The worker sends: one delivered, one refused for good
        await expect(block.locator('.mail-status-text')).toContainText('Sent on', { timeout: 20000 });
        await expect(block.locator('.mail-status-text')).toContainText('to 1 person · 1 refused');
        await block.locator('.mail-details').click();
        await expect(block.locator('.mail-problems')).toContainText(bounce);
        await expect(block.locator('.mail-problems')).toContainText('550');
        await page.screenshot({ path: 'test-results/mail-block-sent.png' });

        const got = (await mailsOf(page, alice)).at(-1);
        expect(got.from).toBe(`Le bureau <${sender}>`);
        expect(got.subject).toBe('Bonjour Alice');
        expect(got.body).toContain('Salut Alice, à bientôt.');
        const link = got.body.match(/(\S*mail_unsubscribe\?t=(\S+))/);
        expect(link).toBeTruthy();
        expect(got.headers['List-Unsubscribe']).toBe(`<${link[1]}>`);
        expect(got.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
        expect(await mailsOf(page, bounce)).toEqual([]);

        // "Mail envoyé le": the date of the delivered row only; it is skipped next time
        const content = (await api(page, `get_database_content?channel=${channelId}&block_uuid=${dbUuid}`)).json;
        const sentColumn = content.columns.find((c) => c.name === 'Mail envoyé le');
        expect(sentColumn?.type).toBe('date');
        expect(content.cells[String(rows[0])][String(sentColumn.id)]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(content.cells[String(rows[1])]?.[String(sentColumn.id)] || '').toBe('');
        await expect(block.locator('.mail-count')).toContainText('1 of 3 rows');
        await expect(block.locator('.mail-count')).toContainText('1 already sent');

        // Unsubscribe: GET only asks, POST records it
        const token = decodeURIComponent(link[2]);
        const asked = await page.request.get(`/mail_unsubscribe?t=${encodeURIComponent(token)}`);
        expect(await asked.text()).toContain('<form method="post"');
        const done = await page.request.post(`/mail_unsubscribe?t=${encodeURIComponent(token)}`, { data: 'List-Unsubscribe=One-Click',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        expect(await done.text()).toContain(alice);
        const forged = await page.request.get(`/mail_unsubscribe?t=${encodeURIComponent(token.slice(0, -2) + '00')}`);
        expect(await forged.text()).not.toContain('<form');

        // A list now: the unsubscribed address is skipped, a full mailbox is retried later
        const full = `full.${stamp}@mon-asso.test`;
        await block.locator('.mail-modes button').nth(1).click();
        await block.locator('.mail-list').fill(`${alice}, ${full}\nnope`);
        await expect(block.locator('.mail-count')).toContainText('2 addresses');
        await block.locator('.mail-subject').fill('Rappel');
        await block.locator('.mail-body').fill('Pas de variable de ligne ici.');
        await block.locator('.mail-send').click();
        await page.locator('.mail-confirm-send').click();
        await expect(block.locator('.mail-status-text')).toContainText('0 / 2 sent', { timeout: 20000 });
        await expect(block.locator('.mail-problems')).toContainText(full, { timeout: 20000 });
        await expect(block.locator('.mail-problems')).toContainText('will try again later');
        expect((await mailsOf(page, alice)).length).toBe(1);
        // While it runs, it can't be sent again; pause, resume, cancel
        await expect(block.locator('.mail-send')).toBeDisabled();
        await block.locator('.mail-pause').click();
        await expect(block.locator('.mail-status-text')).toContainText('paused');
        await block.locator('.mail-resume').click();
        await expect(block.locator('.mail-pause')).toBeVisible();
        await block.locator('.mail-cancel').click();
        await expect(block.locator('.mail-status-text')).toContainText('Sending cancelled on');
        await expect(block.locator('.mail-send')).toBeEnabled();

        // Saved: a reload shows the block as it was left
        await page.reload();
        await waitForAppReady(page);
        await openServerFromSidebarById(page, serverId);
        await openNoteChannel(page, channelId);
        await expect(block.locator('.mail-list')).toHaveValue(`${alice}\n${full}\nnope`, { timeout: 15000 });
        await expect(block.locator('.mail-subject')).toHaveValue('Rappel');
        await expect(block.locator('.mail-from')).toHaveValue(String(identityId));
    });

    test('rights: send-mail, where mails may go, the block version', async ({ browser }) => {
        const { owner, serverId, members: [member], close } = await setupServer(browser, 'mailrights', 1);
        try {
            const stamp = Date.now();
            await openServer(owner, serverId);
            const identityId = await addIdentity(owner, serverId, `bureau.${stamp}@mon-asso.test`);
            const channelId = await createNoteChannelViaUi(owner);
            await openNoteChannel(owner, channelId);
            await waitForNoteChannelLoaded(owner, channelId);
            await owner.waitForFunction((id) => Object.values(window.global?.notes?.[id]?.blocks || {}).some((b) => b.type === 'text'),
                channelId, { timeout: 10000 });
            const mailUuid = await getFirstBlockOfType(owner, channelId, 'text');
            await turnInto(owner, channelId, mailUuid, '/mail', 'mail');
            const friend = `ami.${stamp}@mon-asso.test`;
            const saved = await api(owner, 'save_note_mail', { channel: channelId, block_uuid: mailUuid, identity: identityId,
                recipients: { mode: 'list', list: [friend] }, subject: 'Salut', body: 'Corps' });
            expect(saved.status, saved.text).toBe(200);
            const mail = { to: friend, row_id: null, subject: 'Salut', body: 'Corps' };

            // A member reads it, but sending needs send-mail
            const seen = await api(member.page, `get_note_mail?channel=${channelId}&block_uuid=${mailUuid}`);
            expect(seen.json).toMatchObject({ can_send: false, can_manage: false });
            const refused = await api(member.page, 'send_note_mail', { channel: channelId, block_uuid: mailUuid, version: saved.json.version, mails: [mail] });
            expect(refused.status).toBe(403);
            expect((await api(member.page, 'save_note_mail', { channel: channelId, block_uuid: mailUuid, subject: 'x' })).status).toBe(403);

            const roleId = await createRole(owner, serverId, { name: 'Mailers', perms: ['send-mail'] });
            await giveRole(owner, serverId, roleId, member.id);
            expect((await api(member.page, `get_note_mail?channel=${channelId}&block_uuid=${mailUuid}`)).json.can_send).toBe(true);

            // Only where the block says, as the version it was rendered from
            const send = (body) => api(member.page, 'send_note_mail', { channel: channelId, block_uuid: mailUuid, version: saved.json.version, ...body });
            expect(errorOf(await send({ mails: [{ ...mail, to: `autre.${stamp}@mon-asso.test` }] }))).toBe('recipients');
            expect(errorOf(await send({ version: saved.json.version - 1, mails: [mail] }))).toBe('changed');
            expect(errorOf(await send({ mails: [{ ...mail, subject: 'a\r\nBcc: x@y.fr' }] }))).toBe('invalid');
            const sent = await send({ mails: [mail, { ...mail, to: friend.toUpperCase() }] });
            expect(sent.status, sent.text).toBe(200);
            expect(sent.json.total).toBe(1);   // the same address once
            await expect.poll(async () => (await api(member.page, `get_mail_campaign?campaign_id=${sent.json.id}`)).json.status,
                { timeout: 20000 }).toBe('done');
            expect((await mailsOf(member.page, friend)).at(-1).subject).toBe('Salut');

            // A sending address of another server can't be used
            const other = await api(owner, 'save_note_mail', { channel: channelId, block_uuid: mailUuid, identity: identityId + 100000 });
            expect(other.status).toBe(400);
        } finally {
            await close();
        }
    });
});
