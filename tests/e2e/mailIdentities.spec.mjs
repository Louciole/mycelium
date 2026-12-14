import { test, expect } from '@playwright/test';
import { loginUser, APP_DEBUG } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createServerViaUi, openServerFromSidebarById, openServerSettings } from './helpers/serverHelpers.mjs';
import { acceptDialog } from './helpers/dialogHelpers.mjs';
import { reloadAndWaitForApp } from './helpers/messagingHelpers.mjs';

// Server settings › Adresses d'envoi (routes/mail.py, static/mailIdentities.mjs).
// The server runs in DEBUG: mailboxes on *.test hosts land in mailer.captured() (an outbox on disk the worker and the web processes share),
// read back through get_debug_mails; the password "wrong" is refused there. Endpoints that
// log in answer {job}: api() polls get_mail_job like the UI does.

const TEST_TIMEOUT = 120000;
const MAIL_TAB = '#server-mail-tab';

async function api(page, path, { method = 'POST', body } = {}) {
    return page.evaluate(async ({ path, method, body }) => {
        const init = { method, credentials: 'include' };
        if (body) { init.body = JSON.stringify(body); init.headers = { 'Content-Type': 'application/json' }; }
        let r = await fetch(path, init);
        let text = await r.text();
        const job = r.status === 200 && text.startsWith('{"job"') ? JSON.parse(text).job : null;
        if (job) {
            do {
                await new Promise((resolve) => setTimeout(resolve, 100));
                r = await fetch(`get_mail_job?job=${encodeURIComponent(job)}`, { method: 'POST', credentials: 'include' });
                text = await r.text();
            } while (r.status === 200 && text === '{"pending": true}');
        }
        return { status: r.status, text, job };
    }, { path, method, body });
}

/** The error code a refused request ends with ("400 BAD REQUEST auth" → "auth"). */
const errorOf = (res) => res.text.trim().split(/\s+/).pop();

async function lastCode(page, address) {
    const res = await api(page, 'get_debug_mails', { body: { address } });
    expect(res.status).toBe(200);
    const mails = JSON.parse(res.text);
    expect(mails.length).toBeGreaterThan(0);
    return { code: mails.at(-1).body.match(/\b(\d{6})\b/)[1], count: mails.length, mail: mails.at(-1) };
}

async function setup(page, account) {
    await loginUser(page, account);
    await waitForAppReady(page);
    const serverId = await createServerViaUi(page);
    await openServerFromSidebarById(page, serverId);
    return serverId;
}

async function openMailTab(page) {
    await openServerSettings(page);
    await page.locator(MAIL_TAB).click();
    await expect(page.locator('#mail-identity-list')).toContainText('No address yet');
}

async function closeAndReopenMailTab(page) {
    await page.locator('#server-params .close').click();
    await openServerSettings(page);
    await page.locator(MAIL_TAB).click();
    await expect(page.locator('.mail-identity-row').first()).toBeVisible();
}

test.describe('Server sending addresses', () => {
    // Reads the mails the server captured (get_debug_mails): only a DEBUG app has them
    test.skip(!APP_DEBUG, 'needs a DEBUG app (get_debug_mails)');
    test.setTimeout(TEST_TIMEOUT);

    test('add, refuse a wrong password, verify by code, rename and remove', async ({ page }) => {
        const serverId = await setup(page, `e2e_mail_id_${Date.now()}`);
        const address = `bureau.${Date.now()}@mon-asso.test`;
        const urls = [];
        page.on('request', (r) => urls.push(r.url()));

        await openMailTab(page);
        await page.locator('#mail-identity-add').click();
        await page.fill('#mail-address', address);
        await expect(page.locator('#mail-server-line')).toContainText('smtp.mon-asso.test:587');
        await page.fill('#mail-password', 'wrong');
        await page.fill('#mail-display-name', 'Le bureau');
        await page.locator('#mail-submit').click();
        await expect(page.locator('#mail-error')).toContainText('smtp.mon-asso.test refused the login');
        await expect(page.locator('#mail-error')).toContainText('app password');

        // "Changer" shows the server fields, prefilled with the guess
        await page.locator('#mail-server-line .mail-link').click();
        await expect(page.locator('#mail-smtp-host')).toHaveValue('smtp.mon-asso.test');
        await page.selectOption('#mail-smtp-port', '465');

        await page.fill('#mail-password', 'S3cret-pass');
        await page.locator('#mail-submit').click();
        await expect(page.locator('#mail-code-title')).toBeVisible();
        await expect(page.locator('.mail-dialog')).toContainText(address);
        await expect(page.locator('.mail-identity-row .mail-row-action.pending')).toHaveText('Enter the code');

        const { code, mail } = await lastCode(page, address);
        expect(mail.from).toBe(`Le bureau <${address}>`);
        expect(mail.to).toBe(address);

        await page.fill('#mail-code', code === '000000' ? '111111' : '000000');
        await page.locator('#mail-verify').click();
        await expect(page.locator('#mail-error')).toContainText("This code doesn't match");
        await page.fill('#mail-code', code);
        await page.locator('#mail-verify').click();
        await expect(page.locator('.mail-dialog')).toHaveCount(0);
        await expect(page.locator('.mail-identity-row')).toHaveCount(1);
        await expect(page.locator('.mail-identity-row .mail-identity-name')).toHaveText('Le bureau');
        await expect(page.locator('.mail-identity-row .mail-row-action')).toHaveText('Edit');

        // Nothing secret comes back, the password never was in a URL
        const listed = JSON.parse((await api(page, `get_mail_identities?server_id=${serverId}`, { method: 'GET' })).text);
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ address, smtp_host: 'smtp.mon-asso.test', smtp_port: 465, verified: true });
        for (const key of ['smtp_secret', 'code_hash', 'code_expires', 'code_tries']) expect(listed[0]).not.toHaveProperty(key);
        expect(urls.filter((u) => u.includes('S3cret') || u.includes('wrong'))).toEqual([]);

        await page.locator('.mail-identity-row .mail-row-action').click();
        await expect(page.locator('#mail-address-text')).toHaveText(address);
        await page.fill('#mail-display-name', 'Bureau <b>gras</b>');
        await page.locator('#mail-submit').click();
        await expect(page.locator('.mail-dialog')).toHaveCount(0);
        await expect(page.locator('.mail-identity-row .mail-identity-name')).toHaveText('Bureau <b>gras</b>');

        // A control character in the name is refused (it would break the From header)
        const nl = await api(page, `edit_mail_identity?identity_id=${listed[0].id}`, { body: { display_name: 'a\nBcc: x@y.fr' } });
        expect([nl.status, errorOf(nl)]).toEqual([400, 'invalid']);

        // Another SMTP server needs the password again: the stored one never goes to a new
        // host (a manager could otherwise point the address at their own server and read it)
        const id = listed[0].id;
        for (const change of [{ smtp_host: 'evil.mon-asso.test' }, { smtp_port: 587 }, { smtp_user: 'other@mon-asso.test' }]) {
            const moved = await api(page, `edit_mail_identity?identity_id=${id}`, { body: change });
            expect([moved.status, errorOf(moved)], JSON.stringify(change)).toEqual([400, 'password']);
        }
        expect(await api(page, 'get_debug_mails', { body: { address } }).then((r) => JSON.parse(r.text).length)).toBe(1);
        await page.locator('.mail-identity-row .mail-row-action').click();
        await page.locator('#mail-server-line .mail-link').click();
        await page.fill('#mail-smtp-host', 'relay.mon-asso.test');
        await page.locator('#mail-submit').click();
        await expect(page.locator('#mail-error')).toContainText('Type the mailbox password again');
        await page.fill('#mail-password', 'S3cret-pass');
        await page.locator('#mail-submit').click();
        await expect(page.locator('#mail-code-title')).toBeVisible();
        await expect(page.locator('.mail-identity-row .mail-row-action.pending')).toHaveText('Enter the code');
        const second = await lastCode(page, address);
        expect(second.count).toBe(2);
        await page.fill('#mail-code', second.code);
        await page.locator('#mail-verify').click();
        await expect(page.locator('.mail-identity-row .mail-row-action')).toHaveText('Edit');
        const moved = JSON.parse((await api(page, `get_mail_identities?server_id=${serverId}`, { method: 'GET' })).text)[0];
        expect(moved).toMatchObject({ smtp_host: 'relay.mon-asso.test', verified: true });

        // A wrong new password is refused and keeps the stored one
        await page.locator('.mail-identity-row .mail-row-action').click();
        await page.fill('#mail-password', 'wrong');
        await page.locator('#mail-submit').click();
        await expect(page.locator('#mail-error')).toContainText('refused the login');
        await page.screenshot({ path: 'test-results/mail-identities.png' });

        await page.locator('.mail-delete').click();
        await acceptDialog(page);
        await expect(page.locator('#mail-identity-list')).toContainText('No address yet');

        // A pending address can be removed from its code dialog
        const pending = `pending.${Date.now()}@mon-asso.test`;
        expect((await api(page, `add_mail_identity?server_id=${serverId}`, { body: { address: pending, password: 'ok' } })).status).toBe(200);
        await closeAndReopenMailTab(page);
        await page.locator('.mail-identity-row .mail-row-action.pending').click();
        await page.locator('.mail-dialog .mail-delete').click();
        await acceptDialog(page);
        await expect(page.locator('#mail-identity-list')).toContainText('No address yet');
    });

    test('codes expire after five wrong tries and resending is throttled', async ({ page }) => {
        const serverId = await setup(page, `e2e_mail_tries_${Date.now()}`);
        const address = `tries.${Date.now()}@mon-asso.test`;
        const added = await api(page, `add_mail_identity?server_id=${serverId}`, { body: { address, password: 'ok' } });
        expect(added.status).toBe(200);
        expect(added.job).toBeTruthy();          // logging in ran off the HTTP loop
        const id = JSON.parse(added.text).id;
        const { code } = await lastCode(page, address);
        const wrong = code === '000000' ? '111111' : '000000';
        for (let i = 0; i < 5; i++) {
            const r = await api(page, `verify_mail_identity?identity_id=${id}`, { body: { code: wrong } });
            expect(errorOf(r)).toBe('code');
        }
        const locked = await api(page, `verify_mail_identity?identity_id=${id}`, { body: { code } });
        expect(locked.status).toBe(400);
        expect(errorOf(locked)).toBe('tries');
        // A new code (resend, or re-adding the address, or deleting and re-adding it) waits
        // a minute, and there are CODES_PER_DAY a day: the tries can't be reset at will
        expect(errorOf(await api(page, `resend_mail_identity_code?identity_id=${id}`))).toBe('wait');
        expect(errorOf(await api(page, `add_mail_identity?server_id=${serverId}`, { body: { address, password: 'ok' } }))).toBe('wait');
        expect((await api(page, `delete_mail_identity?identity_id=${id}`)).status).toBe(200);
        expect(errorOf(await api(page, `add_mail_identity?server_id=${serverId}`, { body: { address, password: 'ok' } }))).toBe('wait');

        // A verified address can't be added twice
        const other = `other.${Date.now()}@mon-asso.test`;
        const otherId = JSON.parse((await api(page, `add_mail_identity?server_id=${serverId}`, { body: { address: other, password: 'ok' } })).text).id;
        const ok = await api(page, `verify_mail_identity?identity_id=${otherId}`, { body: { code: (await lastCode(page, other)).code } });
        expect(JSON.parse(ok.text).verified).toBe(true);
        expect(errorOf(await api(page, `add_mail_identity?server_id=${serverId}`, { body: { address: other, password: 'ok' } }))).toBe('exists');

        // SSRF guard: private hosts and other ports are refused before any connection
        for (const [host, port] of [['127.0.0.1', 587], ['localhost', 587], ['smtp.example.org', 25], ['metadata.google.internal', 587]]) {
            const r = await api(page, `add_mail_identity?server_id=${serverId}`,
                { body: { address: `x.${Date.now()}@example.org`, password: 'p', smtp_host: host, smtp_port: port } });
            expect(r.status, `${host}:${port}`).toBe(400);
            expect(['blocked', 'connect']).toContain(errorOf(r));
        }
    });

    test('members without manage-mail can neither see nor change the addresses', async ({ browser }) => {
        const ownerCtx = await browser.newContext();
        const memberCtx = await browser.newContext();
        const owner = await ownerCtx.newPage();
        const member = await memberCtx.newPage();
        try {
            const serverId = await setup(owner, `e2e_mail_own_${Date.now()}`);
            await api(owner, `edit_server_property?property=is_community&server_id=${serverId}&value=true`);
            const address = `own.${Date.now()}@mon-asso.test`;
            const id = JSON.parse((await api(owner, `add_mail_identity?server_id=${serverId}`, { body: { address, password: 'ok' } })).text).id;
            const created = await api(owner, `edit_server_channel?server_id=${serverId}&action=create&channel_type=note`);
            expect(created.status).toBe(200);
            const noteChannel = JSON.parse(created.text).channel.id;

            // The mail block's view: verified addresses only, needs send-mail in that notes channel
            let blockView = await api(owner, `get_mail_identities?server_id=${serverId}&channel_id=${noteChannel}`, { method: 'GET' });
            expect(JSON.parse(blockView.text)).toEqual([]);
            const { code } = await lastCode(owner, address);
            await api(owner, `verify_mail_identity?identity_id=${id}`, { body: { code } });
            blockView = await api(owner, `get_mail_identities?server_id=${serverId}&channel_id=${noteChannel}`, { method: 'GET' });
            expect(JSON.parse(blockView.text).map((i) => i.address)).toEqual([address]);

            await loginUser(member, `e2e_mail_mem_${Date.now()}`);
            await waitForAppReady(member);
            expect((await api(member, `join_community_server?server_id=${serverId}`)).status).toBe(200);

            const refused = [
                [`get_mail_identities?server_id=${serverId}`, { method: 'GET' }],
                [`get_mail_identities?server_id=${serverId}&channel_id=${noteChannel}`, { method: 'GET' }],
                [`detect_mail_server?server_id=${serverId}`, { body: { address: 'a@gmail.com' } }],
                ['get_debug_mails', { body: { address } }],
                [`add_mail_identity?server_id=${serverId}`, { body: { address: `m.${Date.now()}@mon-asso.test`, password: 'ok' } }],
                [`edit_mail_identity?identity_id=${id}`, { body: { display_name: 'pwned' } }],
                [`resend_mail_identity_code?identity_id=${id}`, {}],
                [`verify_mail_identity?identity_id=${id}`, { body: { code: '123456' } }],
                [`delete_mail_identity?identity_id=${id}`, {}],
            ];
            for (const [path, opts] of refused) {
                expect((await api(member, path, opts)).status, path).toBe(403);
            }
            const after = JSON.parse((await api(owner, `get_mail_identities?server_id=${serverId}`, { method: 'GET' })).text);
            expect(after.map((i) => [i.address, i.display_name])).toEqual([[address, '']]);

            // The tab is gated like the others
            await reloadAndWaitForApp(member);
            await openServerFromSidebarById(member, serverId);
            expect(await member.evaluate(() => window.canOpenServerSettings())).toBe(false);
        } finally {
            await ownerCtx.close();
            await memberCtx.close();
        }
    });
});
