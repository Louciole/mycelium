import { test, expect } from '@playwright/test';
import { createHash, randomBytes } from 'node:crypto';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createServerViaUi, openServerFromSidebarById } from './helpers/serverHelpers.mjs';
import { reloadAndWaitForApp } from './helpers/messagingHelpers.mjs';
import { api, json, enc, createChannel, setupServer, openServer } from './helpers/permissionHelpers.mjs';
import { acceptDialog } from './helpers/dialogHelpers.mjs';

const TEST_TIMEOUT = 120000;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Uploads a text file through the API (same request as the UI). Returns its id. */
async function uploadText(page, driveId, filename, text, folderId = null) {
    return page.evaluate(async ({ driveId, filename, text, folderId }) => {
        const file = 'data:text/plain;base64,' + btoa(unescape(encodeURIComponent(text)));
        const url = `/upload_drive_file?drive_id=${driveId}&filename=${encodeURIComponent(filename)}`
            + (folderId ? `&parent_folder=${folderId}` : '');
        const r = await fetch(url, { method: 'POST', credentials: 'include',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file }) });
        if (!r.ok) throw new Error(`upload ${r.status}`);
        return (await r.json()).file_id;
    }, { driveId, filename, text, folderId });
}

const createFolder = async (page, driveId, name, parent = null) =>
    (await json(page, `/create_drive_folder?drive_id=${driveId}&foldername=${enc(name)}` + (parent ? `&parent_folder=${parent}` : ''))).folder_id;

const renameChannel = (page, serverId, chan, name, type) => api(page,
    `/edit_server_channel?server_id=${serverId}&action=edit&field=name&value=${enc(name)}&targetId=${chan}&channel_type=${type}`);

/** Opens a drive from the sidebar and waits for its listing. */
async function openDrive(page, driveId) {
    await page.locator(`#channel-drive-${driveId}`).click();
    await page.waitForFunction((id) => {
        const d = window.global?.drive;
        return d && Number(d.id) === Number(id) && !d.loading && document.getElementById('drive-view');
    }, driveId, { timeout: 10000 });
}

const fileItem = (page, id) => page.locator(`.drive-file-item[data-file-id="${id}"]`);
const folderItem = (page, id) => page.locator(`.drive-folder-item[data-folder-id="${id}"]`);
const menuItem = (page, label) => page.locator('.drive-context-menu .drive-context-item', { hasText: label });

/** Sends `text` in the open text channel and waits for the server-confirmed message. */
async function sendRaw(page, text) {
    const input = page.locator('.chat-input textarea.selected');
    await input.fill(text);
    await input.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction((body) => {
        const messages = window.global?.convs?.[window.global.state.activeConv]?.messages || {};
        return Object.values(messages).some(m => m?.body === body && !String(m.id).startsWith('tmp_'));
    }, text, { timeout: 10000 });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

test.describe('Drive — E2E', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('browse, upload, rename, move, view and delete like Google Drive', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_drive_${suffix}`);
        await waitForAppReady(page);

        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);
        const driveId = await createChannel(page, serverId, 'drive');
        await openServer(page, serverId);
        await openDrive(page, driveId);

        // ── URL follows the drive ─────────────────────────────────────────────
        await expect(page).toHaveURL(new RegExp(`#${serverId}/drive/${driveId}$`));
        await expect(page.locator('.drive-empty')).toBeVisible();

        // ── Menus toggle on their button; the member list (open by default) toggles ──
        await page.locator('.drive-chip[data-filter="type"]').click();
        await expect(page.locator('.drive-context-menu')).toBeVisible();
        await page.locator('.drive-chip[data-filter="type"]').click();
        await expect(page.locator('.drive-context-menu')).toHaveCount(0);
        await expect(page.locator('#member-list')).toBeVisible();
        await page.locator('#drive-view .selected-info img[src$="group.svg"]').click();
        await expect(page.locator('#member-list')).toHaveCount(0);
        await page.locator('#drive-view .selected-info img[src$="group.svg"]').click();
        await expect(page.locator('#member-list')).toBeVisible();

        // ── Upload through New › Upload files ─────────────────────────────────
        const filename = `rapport-${suffix}.txt`;
        await page.locator('#drive-new-btn').click();
        const [chooser] = await Promise.all([
            page.waitForEvent('filechooser'),
            menuItem(page, 'Upload files').click(),
        ]);
        await chooser.setFiles({ name: filename, mimeType: 'text/plain', buffer: Buffer.from(`Hello ${suffix}`) });
        const card = page.locator('.drive-file-item', { hasText: filename });
        await expect(card).toBeVisible({ timeout: 15000 });
        await expect(card.locator('.drive-preview-text pre')).toContainText(`Hello ${suffix}`);
        const fileId = Number(await card.getAttribute('data-file-id'));

        // ── New › New folder (prompt) ─────────────────────────────────────────
        await page.locator('#drive-new-btn').click();
        await menuItem(page, 'New folder').click();
        expect((await acceptDialog(page, `Dossier ${suffix}`)).kind).toBe('prompt');
        const folder = page.locator('.drive-folder-item', { hasText: `Dossier ${suffix}` });
        await expect(folder).toBeVisible();
        const folderId = Number(await folder.getAttribute('data-folder-id'));

        // Names are escaped (no HTML injection through a file name)
        await uploadText(page, driveId, `<img src=x onerror="window.__xss=1">.txt`, 'x');
        await page.evaluate(() => window.reloadDrive());
        await expect(page.locator('.drive-file-item', { hasText: '<img src=x' })).toBeVisible();
        expect(await page.evaluate(() => window.__xss)).toBeUndefined();

        // ── Rename via the ⋮ menu ─────────────────────────────────────────────
        await fileItem(page, fileId).locator('.drive-more').click();
        await menuItem(page, 'Rename').click();
        await acceptDialog(page, `final-${suffix}.txt`);
        await expect(fileItem(page, fileId).locator('.drive-item-name')).toHaveText(`final-${suffix}.txt`);

        // ── Selection bar + Move to… dialog ───────────────────────────────────
        await fileItem(page, fileId).click();
        await expect(page.locator('.drive-selection-count')).toBeVisible();
        await page.locator('.drive-selection-bar .drive-bar-btn', { hasText: 'Move' }).click();
        await expect(page.locator('#drive-dialog')).toBeVisible();
        await expect(page.locator('#drive-move-here')).toBeDisabled();   // already here
        await page.locator(`[data-move-folder="${folderId}"]`).click();
        await expect(page.locator('#drive-move-here')).toBeEnabled();
        await page.locator('#drive-move-here').click();
        await expect(fileItem(page, fileId)).toHaveCount(0);

        // ── Open the folder: URL, breadcrumb, back button ─────────────────────
        await folder.dblclick();
        await expect(page).toHaveURL(new RegExp(`#${serverId}/drive/${driveId}/folder/${folderId}$`));
        await expect(page.locator('.drive-crumb.current')).toContainText(`Dossier ${suffix}`);
        await expect(fileItem(page, fileId)).toBeVisible();

        await page.locator('.drive-crumb[data-crumb="null"]').click();
        await expect(folderItem(page, folderId)).toBeVisible();
        await page.goBack();
        await expect(fileItem(page, fileId)).toBeVisible();

        // ── A folder URL survives a reload ────────────────────────────────────
        await reloadAndWaitForApp(page);
        await page.waitForFunction((id) => Number(window.global?.drive?.folder) === Number(id) && !window.global.drive.loading, folderId, { timeout: 15000 });
        await expect(fileItem(page, fileId)).toBeVisible();

        // ── Viewer (double-click), its own URL, Escape closes ─────────────────
        await fileItem(page, fileId).dblclick();
        await expect(page.locator('#drive-viewer')).toBeVisible();
        await expect(page.locator('#drive-viewer .drive-viewer-text')).toContainText(`Hello ${suffix}`);
        await expect(page).toHaveURL(new RegExp(`#${serverId}/drive/${driveId}/file/${fileId}$`));
        await page.keyboard.press('Escape');
        await expect(page.locator('#drive-viewer')).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp(`/folder/${folderId}$`));

        // ── List view, kept after a reload ────────────────────────────────────
        await page.locator('#drive-view-list').click();
        await expect(page.locator(`.drive-row[data-file-id="${fileId}"]`)).toBeVisible();
        await expect(page.locator('.drive-list-head')).toContainText('Owner');
        await reloadAndWaitForApp(page);
        await expect(page.locator(`.drive-row[data-file-id="${fileId}"]`)).toBeVisible({ timeout: 15000 });
        await page.locator('#drive-view-grid').click();

        // ── Details panel ─────────────────────────────────────────────────────
        await fileItem(page, fileId).click();
        await page.locator('#drive-details-btn').click();
        await expect(page.locator(`.drive-details[data-details-id="${fileId}"]`)).toContainText('TXT');

        // ── Touch screens: a tap opens, a long press starts a selection ───────
        await page.keyboard.press('Escape');
        await page.evaluate(() => { window.global.state.isMobile = true; });
        await fileItem(page, fileId).dispatchEvent('touchstart');
        await page.waitForTimeout(700);
        await fileItem(page, fileId).dispatchEvent('touchend');
        await fileItem(page, fileId).click();                      // the click ending the press
        await expect(page.locator('.drive-selection-count')).toBeVisible();
        expect(await page.evaluate(() => window.global.driveSelection.length)).toBe(1);
        await page.evaluate(() => { window.global.state.isMobile = false; });
        await page.keyboard.press('Escape');

        // ── Type filter ───────────────────────────────────────────────────────
        await page.locator('.drive-crumb[data-crumb="null"]').click();
        await page.locator('.drive-chip[data-filter="type"]').click();
        await menuItem(page, 'Folders').click();
        await expect(folderItem(page, folderId)).toBeVisible();
        await expect(page.locator('.drive-file-item')).toHaveCount(0);
        await page.locator('.drive-chip[data-filter="type"] .drive-chip-clear').click();
        await expect(page.locator('.drive-file-item')).toHaveCount(1);

        // ── Delete the folder (and the file inside) from the selection bar ────
        await folderItem(page, folderId).click();
        await page.locator('.drive-selection-bar .drive-bar-btn.danger').click();
        expect((await acceptDialog(page)).kind).toBe('confirm');
        await expect(folderItem(page, folderId)).toHaveCount(0);
        const left = await json(page, `/list_drive?drive_id=${driveId}`);
        expect(left.folders).toHaveLength(0);
    });

    test('HTML/SVG files can be stored, but never run with the app origin', async ({ page, context }) => {
        await loginUser(page, `e2e_drive_active_${Date.now()}`);
        await waitForAppReady(page);
        const serverId = await createServerViaUi(page);
        const driveId = await createChannel(page, serverId, 'drive');

        // Scripts that would reach the session (storage, API) if they ran same-origin.
        const leak = `document.title='ran';fetch('/__pwned?'+localStorage.length)`;
        const htmlId = await uploadText(page, driveId, 'page.html', `<h1>hello html</h1><script>${leak}</script>`);
        const svgId = await uploadText(page, driveId, 'logo.svg',
            `<svg xmlns="http://www.w3.org/2000/svg"><text y="20">hello svg</text><script>${leak}</script></svg>`);
        const pdfId = await uploadText(page, driveId, 'doc.pdf', '%PDF-1.4');
        const paths = Object.fromEntries((await json(page, `/list_drive?drive_id=${driveId}`)).files
            .map(f => [f.id, f.filepath]));

        // Opened from the app's link: served by the content site (another site), rendered
        // (not refused, not downloaded) but sandboxed — no script runs.
        const contentOrigin = await page.evaluate(async () => (await import('/config')).CONTENT_ORIGIN);
        expect(contentOrigin).toBeTruthy();
        const linkOf = (id) => page.evaluate((p) => window.attachmentUrl(p), paths[id]);
        const viewer = await context.newPage();
        const pwned = [];
        viewer.on('request', r => { if (r.url().includes('/__pwned')) pwned.push(r.url()); });
        for (const [id, text] of [[htmlId, 'hello html'], [svgId, 'hello svg']]) {
            const res = await viewer.goto(await linkOf(id));
            expect(new URL(viewer.url()).origin).toBe(contentOrigin);
            expect(res.headers()['content-security-policy']).toMatch(/^sandbox;/);
            expect(res.headers()['x-content-type-options']).toBe('nosniff');
            await expect(viewer.getByText(text)).toBeVisible();
            expect(await viewer.title()).not.toBe('ran');
        }
        expect(pwned).toEqual([]);

        // PDFs are exempt (a sandboxed document can't render them; the drive frames them).
        const pdf = await context.request.get(await linkOf(pdfId));
        expect(pdf.status()).toBe(200);
        expect(pdf.headers()['content-security-policy']).toMatch(/^frame-ancestors /);
        // The download endpoint (on the app's origin) is sandboxed too.
        const dl = await page.evaluate(async (id) => {
            const r = await fetch(`/download_drive_file?file_id=${id}`, { method: 'POST', credentials: 'include' });
            return { status: r.status, csp: r.headers.get('content-security-policy') };
        }, htmlId);
        // Several Content-Security-Policy headers (the app's, and the one nginx adds in front of it on
        // staging) arrive joined by ", ": a browser enforces all of them, so the sandbox one must be there.
        expect(dl.status).toBe(200);
        expect(dl.csp.split(', ')).toContain("sandbox; default-src 'none'");
    });

    test('drive links in messages and notes, and the # autocomplete', async ({ browser }) => {
        const { owner, serverId, members, stamp, close } = await setupServer(browser, 'drivelinks', 1);
        const member = members[0].page;
        try {
            const driveName = `docs${stamp}`;
            const driveId = await createChannel(owner, serverId, 'drive');
            await renameChannel(owner, serverId, driveId, driveName, 'drive');
            const folderId = await createFolder(owner, driveId, 'Eseo');
            const fileId = await uploadText(owner, driveId, `rapport-${stamp}.txt`, 'contenu', folderId);

            const privateDrive = await createChannel(owner, serverId, 'drive');
            await api(owner, `/edit_channel_permissions?channelId=${privateDrive}&channelType=drive&action=togglePrivacy`);
            const secretId = await uploadText(owner, privateDrive, `secret-${stamp}.txt`, 'secret');
            const noteName = `memo${stamp}`;
            const noteId = await createChannel(owner, serverId, 'note');
            await renameChannel(owner, serverId, noteId, noteName, 'note');

            await openServer(owner, serverId);

            // ── # autocomplete browses the drive and inserts a file link ──────
            const input = owner.locator('.chat-input textarea.selected');
            await input.click();
            await owner.keyboard.type(`#${driveName.slice(0, 6)}`);
            await expect(owner.locator('.mention-ac-item', { hasText: driveName })).toBeVisible();
            await owner.keyboard.press('Tab');                      // "#docs…/" — inside the drive
            await expect(input).toHaveValue(`#${driveName}/`);
            await expect(owner.locator('.mention-ac-item', { hasText: 'Eseo' })).toBeVisible();
            await owner.keyboard.type('Eseo/rap');
            await expect(owner.locator('.mention-ac-item', { hasText: `rapport-${stamp}.txt` })).toBeVisible();
            await owner.keyboard.press('Enter');
            await expect(input).toHaveValue(`<#drive:${driveId}/f:${fileId}> `);
            await input.fill('');

            // Notes ids may equal textual ones: the token names the type
            await owner.keyboard.type(`#${noteName}`);
            await owner.locator('.mention-ac-item', { hasText: noteName }).first().waitFor();
            await owner.keyboard.press('Enter');
            await expect(input).toHaveValue(`<#notes:${noteId}> `);
            await input.fill('');
            await sendRaw(owner, `<#notes:${noteId}>`);
            await expect(owner.locator(`.mention-channel[data-channel-id="notes:${noteId}"]`).last()).toHaveText(`#${noteName}`);

            // ── A lone file link renders as a chip + a card ───────────────────
            const fileRef = `drive:${driveId}/f:${fileId}`;
            await sendRaw(owner, `<#${fileRef}>`);
            const chip = owner.locator(`.mention-channel[data-channel-id="${fileRef}"]`).last();
            await expect(chip).toHaveText(`#${driveName} › rapport-${stamp}.txt`);
            await expect(owner.locator(`.drive-link-card[data-drive-card="${fileRef}"]`).last()).toContainText('Eseo');

            // Folder link, drive link, and a link to a private drive's file
            await sendRaw(owner, `voir <#drive:${driveId}/d:${folderId}> et <#drive:${driveId}> et <#drive:${privateDrive}/f:${secretId}>`);
            await expect(owner.locator(`.mention-channel[data-channel-id="drive:${driveId}/d:${folderId}"]`).last()).toHaveText(`#${driveName} › Eseo`);
            await expect(owner.locator(`.mention-channel[data-channel-id="drive:${driveId}"]`).last()).toHaveText(`#${driveName}`);
            const privateName = await owner.evaluate((id) => window.global.state.currentServer.dirs.drives.find(d => d.id === id).name, privateDrive);
            await expect(owner.locator(`.mention-channel[data-channel-id="drive:${privateDrive}/f:${secretId}"]`).last()).toHaveText(`#${privateName} › secret-${stamp}.txt`);

            // The member can't see the private drive: no name, no card
            await openServer(member, serverId);
            const denied = member.locator(`.mention-channel[data-channel-id="drive:${privateDrive}/f:${secretId}"]`).last();
            await expect(denied).toHaveText('#inaccessible item');
            await expect(denied).toHaveClass(/mention-denied/);
            await expect(member.locator(`.mention-channel[data-channel-id="${fileRef}"]`).last()).toHaveText(`#${driveName} › rapport-${stamp}.txt`);

            // ── Clicking a file link opens the drive on that file ─────────────
            await member.locator(`.drive-link-card[data-drive-card="${fileRef}"]`).last().click();
            await expect(member.locator(`#drive-viewer[data-file-id="${fileId}"]`)).toBeVisible();
            await expect(member).toHaveURL(new RegExp(`#${serverId}/drive/${driveId}/file/${fileId}$`));
            await member.keyboard.press('Escape');
            await expect(member.locator('.drive-crumb.current')).toContainText('Eseo');

            // A folder link
            await member.goBack();
            await member.waitForFunction(() => window.global?.state?.activeChan?.type === 'conv', undefined, { timeout: 10000 });
            await member.locator(`.mention-channel[data-channel-id="drive:${driveId}/d:${folderId}"]`).last().click();
            await member.waitForFunction((id) => Number(window.global?.drive?.folder) === Number(id), folderId, { timeout: 10000 });

            // The viewer belongs to the drive view: Back to the conversation closes it
            await member.goBack();
            await member.waitForFunction(() => window.global?.state?.activeChan?.type === 'conv', undefined, { timeout: 10000 });
            await member.locator(`.drive-link-card[data-drive-card="${fileRef}"]`).last().click();
            await expect(member.locator(`#drive-viewer[data-file-id="${fileId}"]`)).toBeVisible();
            await member.goBack();
            await member.waitForFunction(() => window.global?.state?.activeChan?.type === 'conv', undefined, { timeout: 10000 });
            await expect(member.locator('#drive-viewer')).toHaveCount(0);

            // ── Notes render drive links too ──────────────────────────────────
            const rendered = await owner.evaluate(async (ref) => {
                await import('/static/workspaces/notes.mjs');   // loaded with the first notes channel
                return window.MDToPreview(`<#${ref}>`) + window.MDToRender(`<#${ref}>`);
            }, fileRef);
            expect(rendered).toContain(`data-channel-id='${fileRef}'`);
            expect(rendered).toContain(`rapport-${stamp}.txt`);
        } finally {
            await close();
        }
    });

    test('changes made by another member show up live', async ({ browser }) => {
        const { owner, serverId, members, stamp, close } = await setupServer(browser, 'drivelive', 1);
        const member = members[0].page;
        try {
            const driveId = await createChannel(owner, serverId, 'drive');
            await openServer(member, serverId);
            await openDrive(member, driveId);

            await createFolder(owner, driveId, `live-${stamp}`);
            await expect(member.locator('.drive-folder-item', { hasText: `live-${stamp}` })).toBeVisible({ timeout: 10000 });

            const fileId = await uploadText(owner, driveId, `live-${stamp}.txt`, 'x');
            await expect(fileItem(member, fileId)).toBeVisible({ timeout: 10000 });

            await api(owner, `/rename_drive_item?item_type=file&item_id=${fileId}&name=${enc(`renamed-${stamp}.txt`)}`);
            await expect(fileItem(member, fileId).locator('.drive-item-name')).toHaveText(`renamed-${stamp}.txt`, { timeout: 10000 });

            await api(owner, `/delete_drive_file?file_id=${fileId}`);
            await expect(fileItem(member, fileId)).toHaveCount(0, { timeout: 10000 });
        } finally {
            await close();
        }
    });
});

// ─── Chunked uploads (driveManager.py upload_start…, drive-upload.mjs) ───────

const MB = 1024 * 1024;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** sha256 + size of a drive file as /download_drive_file serves it. */
const downloaded = (page, fileId) => page.evaluate(async (id) => {
    const r = await fetch(`/download_drive_file?file_id=${id}`, { credentials: 'include' });
    const buf = await r.arrayBuffer();
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))]
        .map(b => b.toString(16).padStart(2, '0')).join('');
    return { status: r.status, size: buf.byteLength, hash };
}, fileId);

/** One request of the protocol from the page: {status, text, json}. `chunk` = byte count of a part. */
const uploadCall = (page, path, chunk = null) => page.evaluate(async ({ path, chunk }) => {
    let body;
    if (chunk !== null) {
        body = new FormData();
        body.append('chunk', new Blob([new Uint8Array(chunk).fill(0xe9)],
            { type: 'application/octet-stream;charset=latin1' }), 'chunk');
    }
    const r = await fetch(path, { method: 'POST', credentials: 'include', body });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text.slice(text.indexOf('{'))); } catch (e) {}
    return { status: r.status, text, json };
}, { path, chunk });

test.describe('Drive — chunked uploads', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('a 20 MB file goes up in chunks through the UI, survives cut chunks and comes back byte-identical', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_drivechunk_${suffix}`);
        await waitForAppReady(page);
        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);
        const driveId = await createChannel(page, serverId, 'drive');
        await openServer(page, serverId);
        await openDrive(page, driveId);

        // Every byte value, in no UTF-8-valid order: the multipart transport must be lossless
        const bytes = randomBytes(20 * MB + 12345);
        const chunks = [];
        let cut = 0;
        await page.route('**/drive_upload_chunk**', async (route) => {
            const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
            chunks.push(offset);
            if (chunks.length === 2) {
                cut++;
                return route.abort('connectionreset');         // lost on the way: never reached the server
            }
            if (chunks.length === 4) {
                cut++;
                await route.fetch();                            // stored by the server…
                return route.abort('connectionreset');         // …but the answer is lost
            }
            return route.continue();
        });

        const filename = `gros-${suffix}.bin`;
        await page.locator('#drive-new-btn').click();
        const [chooser] = await Promise.all([
            page.waitForEvent('filechooser'),
            menuItem(page, 'Upload files').click(),
        ]);
        await chooser.setFiles({ name: filename, mimeType: 'application/octet-stream', buffer: bytes });
        const card = page.locator('.drive-file-item', { hasText: filename });
        await expect(card).toBeVisible({ timeout: 60000 });
        const fileId = Number(await card.getAttribute('data-file-id'));

        expect(cut).toBe(2);
        // A small first chunk (1 MB) to measure the link, then bigger ones (≤ 8 MB here, on localhost)
        expect(chunks[0]).toBe(0);
        expect(chunks[1]).toBe(1 * MB);
        expect(chunks[2]).toBe(chunks[1]);                       // the lost one, sent again
        expect(chunks.filter(o => o === chunks[3])).toHaveLength(1); // answer lost, but the resync found it stored
        expect(Math.max(...chunks.slice(1).map((o, i, a) => (a[i + 1] ?? bytes.length) - o))).toBeLessThanOrEqual(8 * MB);
        const back = await downloaded(page, fileId);
        expect(back).toEqual({ status: 200, size: bytes.length, hash: sha256(bytes) });
        const usage = await json(page, `/get_storage_usage?server_id=${serverId}`);
        expect(usage.storage_usage).toBeGreaterThanOrEqual(bytes.length);
        await page.unroute('**/drive_upload_chunk**');

        // ── Protocol rules, straight on the endpoints ─────────────────────────
        const start = await uploadCall(page, `/drive_upload_start?drive_id=${driveId}&filename=p.bin&size=10`);
        expect(start.status).toBe(200);
        const id = enc(start.json.upload_id);
        expect((await uploadCall(page, `/drive_upload_finish?upload_id=${id}`)).status).toBe(409);  // nothing yet
        expect((await uploadCall(page, `/drive_upload_chunk?upload_id=${id}&offset=4&length=4`, 4)).status).toBe(409); // a gap
        expect((await uploadCall(page, `/drive_upload_chunk?upload_id=${id}&offset=0&length=11`, 11)).status).toBe(400); // past the size
        expect((await uploadCall(page, `/drive_upload_chunk?upload_id=${id}&offset=0&length=5`, 4)).status).toBe(400);   // length lies
        expect((await uploadCall(page, `/drive_upload_chunk?upload_id=${id}&offset=0&length=6`, 6)).json).toEqual({ received: 6 });
        expect((await uploadCall(page, `/drive_upload_chunk?upload_id=${id}&offset=0&length=6`, 6)).json).toEqual({ received: 6 }); // retry: no-op
        expect((await uploadCall(page, `/drive_upload_status?upload_id=${id}`)).json).toEqual({ received: 6, size: 10 });
        expect((await uploadCall(page, `/drive_upload_chunk?upload_id=${id}&offset=6&length=4`, 4)).json).toEqual({ received: 10 });
        const done = await uploadCall(page, `/drive_upload_finish?upload_id=${id}`);
        expect(done.status).toBe(200);
        expect(done.json.filename).toBe('p.bin');
        expect((await downloaded(page, done.json.file_id)).hash).toBe(sha256(Buffer.alloc(10, 0xe9)));
        // A finish whose answer was lost is asked again: same file, not a second one
        expect((await uploadCall(page, `/drive_upload_finish?upload_id=${id}`)).json).toEqual(done.json);
        const listing = await json(page, `/list_drive?drive_id=${driveId}`);
        expect(listing.files.filter(f => f.filename === 'p.bin')).toHaveLength(1);

        // Names never reach the disk path; "/" is refused like elsewhere in the drive
        expect((await uploadCall(page, `/drive_upload_start?drive_id=${driveId}&filename=${enc('../../x.bin')}&size=1`)).status).toBe(400);
    });

    test('the uploads panel follows a slow upload, then goes away', async ({ page }) => {
        const suffix = Date.now();
        await loginUser(page, `e2e_drivepanel_${suffix}`);
        await waitForAppReady(page);
        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);
        const driveId = await createChannel(page, serverId, 'drive');
        await openServer(page, serverId);
        await openDrive(page, driveId);

        // ~400 KB/s up: a 3 MB file takes several seconds, like a phone on a poor link
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40,
            downloadThroughput: 4 * MB, uploadThroughput: 400 * 1024 });

        const filename = `lent-${suffix}.bin`;
        await page.locator('#drive-new-btn').click();
        const [chooser] = await Promise.all([
            page.waitForEvent('filechooser'),
            menuItem(page, 'Upload files').click(),
        ]);
        await chooser.setFiles({ name: filename, mimeType: 'application/octet-stream', buffer: randomBytes(3 * MB) });

        const panel = page.locator('#drive-uploads');
        const row = panel.locator('.drive-upload-row', { hasText: filename });
        await expect(row).toHaveClass(/uploading/, { timeout: 5000 });
        // The bar moves while the bytes go (not only once per chunk)
        await page.waitForFunction(() => {
            const v = Number(document.querySelector('#drive-uploads .drive-upload-row.uploading [role=progressbar]')?.getAttribute('aria-valuenow'));
            return v > 0 && v < 100;
        }, null, { timeout: 15000 });
        await expect(row.locator('.drive-upload-status')).toContainText('/ 3 MB');
        // No closing while it runs
        await expect(panel.locator('.drive-uploads-close')).toHaveCount(0);

        await expect(row).toHaveClass(/done/, { timeout: 60000 });
        await expect(page.locator('.drive-file-item', { hasText: filename })).toBeVisible({ timeout: 10000 });
        await expect(panel.locator('.drive-uploads-close')).toBeVisible();
        await expect(panel).toHaveCount(0, { timeout: 10000 });   // all sent: it closes by itself
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    });

    test('an upload belongs to its uploader; the quota is checked on the declared size', async ({ browser }) => {
        const { owner, serverId, members, close } = await setupServer(browser, 'driveupl', 1);
        const member = members[0].page;
        try {
            const driveId = await createChannel(owner, serverId, 'drive');
            const start = await uploadCall(owner, `/drive_upload_start?drive_id=${driveId}&filename=a.bin&size=4`);
            const id = enc(start.json.upload_id);

            // A member of the same server, with write access to the drive, still can't touch it
            for (const path of [`/drive_upload_status?upload_id=${id}`, `/drive_upload_finish?upload_id=${id}`]) {
                expect((await uploadCall(member, path)).status).toBe(404);
            }
            expect((await uploadCall(member, `/drive_upload_chunk?upload_id=${id}&offset=0&length=4`, 4)).status).toBe(404);
            expect((await uploadCall(owner, `/drive_upload_status?upload_id=${id}`)).json).toEqual({ received: 0, size: 4 });
            expect((await uploadCall(member, `/drive_upload_status?upload_id=nope`)).status).toBe(404);

            // No access to a private drive → no upload in it
            const privateDrive = await createChannel(owner, serverId, 'drive');
            await api(owner, `/edit_channel_permissions?channelId=${privateDrive}&channelType=drive&action=togglePrivacy`);
            expect([403, 404]).toContain((await uploadCall(member, `/drive_upload_start?drive_id=${privateDrive}&filename=a.bin&size=4`)).status);

            // Open uploads reserve their size: two of 3 GB don't fit in a server's 5 GB;
            // a cancelled one frees its share
            const g3 = 3 * 1024 * MB;
            const first = await uploadCall(member, `/drive_upload_start?drive_id=${driveId}&filename=a.iso&size=${g3}`);
            expect(first.status).toBe(200);
            const second = await uploadCall(member, `/drive_upload_start?drive_id=${driveId}&filename=b.iso&size=${g3}`);
            expect(second.status).toBe(413);
            expect(second.json.error).toBe('storage_quota_exceeded');
            await uploadCall(member, `/drive_upload_cancel?upload_id=${enc(first.json.upload_id)}`);
            expect((await uploadCall(member, `/drive_upload_status?upload_id=${enc(first.json.upload_id)}`)).status).toBe(404);
            const third = await uploadCall(member, `/drive_upload_start?drive_id=${driveId}&filename=b.iso&size=${g3}`);
            expect(third.status).toBe(200);
            await uploadCall(member, `/drive_upload_cancel?upload_id=${enc(third.json.upload_id)}`);

            // Access is checked on every chunk: the drive turned private, the member's upload stops
            const later = await uploadCall(member, `/drive_upload_start?drive_id=${driveId}&filename=c.bin&size=8`);
            const laterId = enc(later.json.upload_id);
            expect((await uploadCall(member, `/drive_upload_chunk?upload_id=${laterId}&offset=0&length=4`, 4)).json).toEqual({ received: 4 });
            await api(owner, `/edit_channel_permissions?channelId=${driveId}&channelType=drive&action=togglePrivacy`);
            expect([403, 404]).toContain((await uploadCall(member, `/drive_upload_chunk?upload_id=${laterId}&offset=4&length=4`, 4)).status);
            await api(owner, `/edit_channel_permissions?channelId=${driveId}&channelType=drive&action=togglePrivacy`);

            // Over the quota (5 GB for a server): refused before a byte is sent…
            const big = await uploadCall(member, `/drive_upload_start?drive_id=${driveId}&filename=big.iso&size=${6 * 1024 * MB}`);
            expect(big.status).toBe(413);
            expect(big.json.error).toBe('storage_quota_exceeded');
            // …and the client rejects with Error("quota"), after the quota message
            const err = await member.evaluate(async (driveId) => {
                const { uploadSingleDriveFile } = await import('/static/servers/drive-upload.mjs');
                const huge = { name: 'big.iso', size: 6 * 1024 ** 3, slice: () => { throw new Error('sliced'); } };
                try { await uploadSingleDriveFile(huge, driveId, null); return 'resolved'; }
                catch (e) { return e.message; }
            }, driveId);
            expect(err).toBe('quota');
        } finally {
            await close();
        }
    });
});
