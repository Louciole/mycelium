import { test, expect, devices } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady, createConversation, openConversation } from './helpers/callHelpers.mjs';
import { setupServer } from './helpers/permissionHelpers.mjs';
import { sendMessageInActiveConversation, reloadAndWaitForApp } from './helpers/messagingHelpers.mjs';

// First-column DM bubbles (templates/convNotif.html): one per conv, from
// global.user.notifs whether the messages came live or while offline, with the
// sender's face, cleared on read on every device of the reader and for good.

const TEST_TIMEOUT = 120000;

const bubble = (page, convId) => page.locator(`#main-selector #conv-notif-${convId}`);
const bubbles = (page) => page.locator('#main-selector .conv-notif');

test.describe('DM notification bubbles', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('one bubble per conv with a count and a face, live or offline, gone once read everywhere', async ({ browser }) => {
        const { owner, members, stamp, close } = await setupServer(browser, 'convnotif', 1);
        const reader = members[0].page;
        const ctx2 = await browser.newContext();
        const reader2 = await ctx2.newPage();
        try {
            await loginUser(reader2, `e2e_convnotif_m0_${stamp}`);
            await waitForAppReady(reader2);
            const convId = await createConversation(owner, `notif ${stamp}`, [members[0].id]);
            for (const page of [owner, reader, reader2]) await reloadAndWaitForApp(page);
            await openConversation(owner, convId);

            // ── Live: two messages → ONE bubble saying 2, with the sender's face
            await sendMessageInActiveConversation(owner, `live 1 ${stamp}`);
            await sendMessageInActiveConversation(owner, `live 2 ${stamp}`);
            for (const page of [reader, reader2]) {
                await expect(bubble(page, convId).locator('.notifIndicator')).toHaveText('2', { timeout: 10000 });
                await expect(bubbles(page)).toHaveCount(1);
                const face = await bubble(page, convId).locator('.serveur').evaluate(e =>
                    e.querySelector('img')?.getAttribute('src') || e.textContent.trim());
                expect(face).toBeTruthy();
            }

            // ── Offline + live are the same bubble: after a reload it's still one, counting on
            await reloadAndWaitForApp(reader);
            await expect(bubble(reader, convId).locator('.notifIndicator')).toHaveText('2');
            await sendMessageInActiveConversation(owner, `live 3 ${stamp}`);
            await expect(bubble(reader, convId).locator('.notifIndicator')).toHaveText('3', { timeout: 10000 });
            await expect(bubbles(reader)).toHaveCount(1);

            // ── Read on device 1: gone there, on device 2, and after a reload
            await bubble(reader, convId).locator('.serveur').click();
            await reader.waitForFunction((id) => window.global?.state?.activeConv === id, convId);
            await expect(bubble(reader, convId)).toHaveCount(0);
            await expect(bubble(reader2, convId)).toHaveCount(0, { timeout: 10000 });
            await reloadAndWaitForApp(reader2);
            await expect(bubble(reader2, convId)).toHaveCount(0);

            // ── A message read live (conv open, tab visible) leaves no bubble behind
            await sendMessageInActiveConversation(owner, `seen live ${stamp}`);
            await expect(reader.locator('#content .mdBlock', { hasText: `seen live ${stamp}` })).toBeVisible({ timeout: 10000 });
            await expect(bubble(reader, convId)).toHaveCount(0);
            await reader.waitForTimeout(1500);   // the debounced mark_conv_read
            await reloadAndWaitForApp(reader);
            await expect(bubble(reader, convId)).toHaveCount(0);

            // ── The DM list row is flagged too while the bubble is up
            await reader.locator('#friendCat').click();   // the friends view: no conv open
            await expect.poll(() => reader.evaluate(() => window.global.state.activeConv)).toBeUndefined();
            await sendMessageInActiveConversation(owner, `row ${stamp}`);
            await expect(bubble(reader, convId)).toHaveCount(1, { timeout: 10000 });
            await expect(reader.locator(`#conv${convId}`)).toHaveClass(/unread/);

            // ── Legacy consult_notifs (bundles from before mark_conv_read) still clears it everywhere
            const rowId = await reader.evaluate(async () => {
                const r = await fetch('/get_user_info', { credentials: 'include' });
                return (await r.json()).notifs[0]?.id;
            });
            expect(rowId).toBeTruthy();
            expect((await reader.evaluate((id) => fetch(`/consult_notifs?notif_id=${id}`,
                { method: 'POST', credentials: 'include' }).then(r => r.status), rowId))).toBe(200);
            await expect(bubble(reader, convId)).toHaveCount(0, { timeout: 10000 });
            await expect(reader.locator(`#conv${convId}`)).not.toHaveClass(/unread/);
        } finally {
            await ctx2.close();
            await close();
        }
    });

    test('on a phone, back on the list: a message in the still-"active" conv is unread, not silently read', async ({ browser }) => {
        const { owner, members, stamp, close } = await setupServer(browser, 'convnotifm', 1);
        const phoneCtx = await browser.newContext({ ...devices['Pixel 7'] });
        try {
            const phone = await phoneCtx.newPage();
            await loginUser(phone, `e2e_convnotifm_m0_${stamp}`);
            await waitForAppReady(phone);
            const convId = await createConversation(owner, `phone ${stamp}`, [members[0].id]);
            for (const page of [owner, phone]) await reloadAndWaitForApp(page);
            await phone.evaluate((id) => window.goToConv(id), convId);
            await expect.poll(() => phone.evaluate(() => document.body.dataset.pane)).toBe('content');
            await phone.evaluate(() => window.mobileHideContent());   // the back gesture
            await openConversation(owner, convId);
            await sendMessageInActiveConversation(owner, `while on the list ${stamp}`);
            await expect(bubble(phone, convId).locator('.notifIndicator')).toHaveText('1', { timeout: 10000 });
            await phone.waitForTimeout(1500);
            expect(await phone.evaluate(() => fetch('/get_user_info', { credentials: 'include' })
                .then(r => r.json()).then(u => u.notifs.length))).toBe(1);
            // Back into it: read
            await phone.evaluate(() => window.mobileDisplayContent());
            await expect(bubble(phone, convId)).toHaveCount(0, { timeout: 10000 });
        } finally {
            await phoneCtx.close();
            await close();
        }
    });
});
