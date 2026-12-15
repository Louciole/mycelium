import { test, expect } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createServerViaUi, openServerFromSidebarById } from './helpers/serverHelpers.mjs';

const TEST_TIMEOUT = 120000;
// A valid 1×1 GIF, made unique by a comment extension: the library stores a GIF once per
// content, so fixed bytes would find the previous run's GIF instead of uploading a new one.
const GIF_1x1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
function uniqueGif(text) {
    const comment = Buffer.from(text, 'ascii');
    return Buffer.concat([GIF_1x1.subarray(0, GIF_1x1.length - 1),   // all but the trailer (0x3B)
        Buffer.from([0x21, 0xFE, comment.length]), comment, Buffer.from([0x00, 0x3B])]);
}

const gifButton = page => page.locator('.chat-input [onclick="openGifBoard()"]').first();
const board = page => page.locator('#gif-board');
const tiles = (page, grid) => board(page).locator(`[data-gif-grid="${grid}"] .gif-tile`);

/** The board open on "search", or on Ajouter's "upload" or "mine" (sending a GIF closes it). */
async function openTab(page, tab) {
    if (!(await board(page).evaluate(el => el.classList.contains('visible')))) await gifButton(page).click();
    await expect(board(page)).toHaveClass(/visible/);
    await board(page).locator(`[data-gif-tab="${tab === 'search' ? 'search' : 'add'}"]`).click();
    if (tab !== 'search') await board(page).locator(`[data-gif-sub="${tab}"]`).click();
}

async function upload(page, bytes, name, tag) {
    await openTab(page, 'upload');
    await board(page).locator('input[data-gif-file]').setInputFiles({ name: 'a.gif', mimeType: 'image/gif', buffer: bytes });
    await expect(board(page).locator('[data-gif-preview]')).toBeVisible();
    await board(page).locator('[data-gif-field="name"]').fill(name);
    await board(page).locator('[data-gif-field="tags"]').fill(tag);
    await board(page).locator('[data-gif-field="tags"]').press('Enter');
    await expect(board(page).locator('.gif-token')).toContainText(tag);
    await board(page).locator('[data-gif-publish]').click();
    await expect(board(page).locator('[data-gif-pane="mine"]')).toBeVisible();
}

/** A tile's action sheet, confirmed: delete for one's own GIF (the board stays open). */
async function deleteFirstMine(page) {
    await tiles(page, 'mine').first().hover();
    await tiles(page, 'mine').first().locator('.gif-tile-action').click();
    await board(page).locator('[data-gif-confirm]').click();
    await expect(board(page).locator('[data-gif-sheet]')).toBeHidden();
}

test.describe('GIF library — E2E', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('Upload, find and send a GIF; delete it, used or not; take it back', async ({ page }) => {
        const pageErrors = [];
        page.on('pageerror', err => pageErrors.push(err.message));
        const suffix = Date.now();
        const tag = `gife2e${suffix}`;
        const sent = uniqueGif(`sent ${suffix}`);
        const unused = uniqueGif(`unused ${suffix}`);

        await loginUser(page, `e2e_gif_${suffix}`);
        await waitForAppReady(page);
        const serverId = await createServerViaUi(page);
        await openServerFromSidebarById(page, serverId);

        // ── Non-GIF files are refused in the board, before any upload ───────
        await openTab(page, 'upload');
        await board(page).locator('input[data-gif-file]').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: sent });
        await expect(board(page).locator('.gif-error')).toHaveText(/GIF/);

        // ── A GIF dropped on the board is for Importer, not a message attachment ─
        // A file dragged in passes over the conversation first: its "drop to attach" layer
        // is up (.dragging) when the file reaches the board, which must be above it.
        const dropped = await page.evaluate(async (b64) => {
            let attached = 0;
            const attach = window.dropFileMessage;
            window.dropFileMessage = (e) => { attached++; attach(e); };
            document.querySelector('#gif-board').closest('.neutral').classList.add('dragging');
            const zone = document.querySelector('#gif-board [data-gif-drop]').getBoundingClientRect();
            const at = () => document.elementFromPoint(zone.x + zone.width / 2, zone.y + zone.height / 2);
            const onBoard = !!at()?.closest('#gif-board');
            const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
            const data = new DataTransfer();
            data.items.add(new File([bytes], 'dropped.gif', { type: 'image/gif' }));
            // Like a browser, each event goes to what is under the pointer then (the drop
            // zone is repainted, highlighted, when the file comes over the board)
            for (const type of ['dragover', 'drop']) {
                at().dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
            }
            await new Promise(r => setTimeout(r, 300));
            window.dropFileMessage = attach;
            return { onBoard, attached, layerUp: !!document.querySelector('.neutral.dragging') };
        }, uniqueGif(`dropped ${suffix}`).toString('base64'));
        expect(dropped).toEqual({ onBoard: true, attached: 0, layerUp: false });
        await expect(board(page).locator('[data-gif-preview-name]')).toHaveText('dropped.gif');

        // ── Upload: it lands in "Mes GIF" ───────────────────────────────────
        await upload(page, sent, `Hello ${tag}`, tag);
        await expect(tiles(page, 'mine')).toHaveCount(1);

        // ── Search finds it by tag, a click sends it ────────────────────────
        await openTab(page, 'search');
        await board(page).locator('[data-gif-field="query"]').fill(tag);
        await expect(tiles(page, 'search')).toHaveCount(1, { timeout: 10000 });
        await tiles(page, 'search').locator('.gif-tile-send').first().click();
        const shown = page.locator('.message .image-attachment img').last();
        await expect(shown).toBeVisible({ timeout: 10000 });
        const shownSrc = await shown.getAttribute('src');

        // ── A GIF no message uses: deleted for good ─────────────────────────
        await upload(page, unused, `Unused ${tag}`, tag);
        await expect(tiles(page, 'mine')).toHaveCount(2);
        await deleteFirstMine(page);
        await expect(tiles(page, 'mine')).toHaveCount(1);

        // ── The GIF the message shows: hidden, the message keeps its picture ─
        await deleteFirstMine(page);
        await expect(board(page).locator('[data-gif-grid="mine"] .gif-empty')).toBeVisible();
        await openTab(page, 'search');
        await board(page).locator('[data-gif-field="query"]').fill(tag);
        await expect(board(page).locator('[data-gif-grid="search"] .gif-empty')).toBeVisible({ timeout: 10000 });
        expect((await page.request.get(shownSrc)).status()).toBe(200);

        // ── Uploaded again by its uploader: back in the library ─────────────
        await upload(page, sent, `Hello again ${tag}`, tag);
        await expect(tiles(page, 'mine')).toHaveCount(1);

        // ── A GIF and /todo answer the reply in progress, and close it ──────
        const answers = (id) => page.evaluate((id) => {
            const conv = window.global.convs[window.global.state.activeConv];
            return Object.values(conv.messages).filter(m => String(m.reply) === String(id)).length;
        }, id);
        const replied = await page.evaluate(() => {
            const conv = window.global.convs[window.global.state.activeConv];
            const id = Math.max(...Object.keys(conv.messages).map(Number).filter(n => !Number.isNaN(n)));
            window.reply(id);
            return id;
        });
        await tiles(page, 'mine').locator('.gif-tile-send').first().click();
        await expect.poll(() => answers(replied)).toBe(1);
        await expect(page.locator('#replyBox')).toBeHidden();
        await page.evaluate((id) => window.reply(id), replied);
        await page.locator('.chat-input textarea.selected').click();
        await page.keyboard.type('/todo');
        await page.keyboard.press('Enter');
        await expect.poll(() => answers(replied)).toBe(2);
        await expect(page.locator('#replyBox')).toBeHidden();
        expect(pageErrors).toEqual([]);
    });
});
