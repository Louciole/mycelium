import { test, expect, devices } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createConversation } from './helpers/callHelpers.mjs';
import { setupServer, openServer } from './helpers/permissionHelpers.mjs';
import { reloadAndWaitForApp } from './helpers/messagingHelpers.mjs';

// Tapping a phone notification: the native side opens mycelium://conv/<id> or
// mycelium://channel/<server>/<type>/<id> (NotificationHelper.contentIntent), which
// capacitor-bridge.mjs turns into cap:navigateToConv / cap:deepLinkChannel. The
// conv id arrives as a STRING (URL path). Same events here, without the native shell.

const TEST_TIMEOUT = 120000;

test.describe('Notification tap navigation', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('a DM notification opens the conversation, a channel one the channel', async ({ browser }) => {
        const { owner, members, serverId, stamp, close } = await setupServer(browser, 'notiftap', 1);
        const reader = members[0].page;
        try {
            const convId = await createConversation(owner, `tap ${stamp}`, [members[0].id]);
            await reloadAndWaitForApp(reader);

            // ── DM: from the home view, as the bridge dispatches it (string id)
            await reader.evaluate((id) => window.dispatchEvent(new CustomEvent('cap:navigateToConv',
                { detail: { convId: String(id) } })), convId);
            await expect.poll(() => reader.evaluate(() => window.global.state.activeConv), { timeout: 8000 }).toBe(convId);
            await expect(reader.locator('.chat-input textarea.selected')).toBeVisible({ timeout: 8000 });
            await expect(reader.locator(`#conv${convId}`)).toHaveClass(/selected/);
            expect(await reader.evaluate(() => location.hash)).toContain(`@me/${convId}`);

            // ── Channel: <server>/textual/<id> as NotificationHelper builds it, from a DM
            await openServer(owner, serverId);
            const chanId = await owner.evaluate(() => window.global.state.activeChan.id);
            await reader.evaluate((route) => window.dispatchEvent(new CustomEvent('cap:deepLinkChannel',
                { detail: { route } })), `${serverId}/textual/${chanId}`);
            await expect.poll(() => reader.evaluate(() => [
                Number(window.global.state.currentServer?.id), window.global.state.activeChan?.id, window.global.state.isServer,
            ]), { timeout: 10000 }).toEqual([serverId, chanId, true]);
            await expect(reader.locator(`#channel-conv-${chanId}`)).toHaveClass(/selected/);

            // ── DM again, from inside the server: back to the DM list and the conv
            await reader.evaluate((id) => window.dispatchEvent(new CustomEvent('cap:navigateToConv',
                { detail: { convId: String(id) } })), convId);
            await expect.poll(() => reader.evaluate(() => window.global.state.activeConv), { timeout: 8000 }).toBe(convId);
            await expect(reader.locator(`#conv${convId}`)).toHaveClass(/selected/, { timeout: 8000 });
            expect(await reader.evaluate(() => window.global.state.isServer)).toBe(false);

            // ── On a phone: the tap slides the conversation pane in
            const phoneCtx = await browser.newContext({ ...devices['Pixel 7'] });
            try {
                const phone = await phoneCtx.newPage();
                await loginUser(phone, `e2e_notiftap_m0_${stamp}`);
                await waitForAppReady(phone);
                await phone.evaluate((id) => window.dispatchEvent(new CustomEvent('cap:navigateToConv',
                    { detail: { convId: String(id) } })), convId);
                await expect.poll(() => phone.evaluate(() => [window.global.state.activeConv, document.body.dataset.pane]),
                    { timeout: 8000 }).toEqual([convId, 'content']);
                await expect(phone.locator('.chat-input textarea').first()).toBeInViewport({ timeout: 8000 });
            } finally {
                await phoneCtx.close();
            }
        } finally {
            await close();
        }
    });
});
