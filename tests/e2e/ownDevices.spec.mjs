import { test, expect } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady, createConversation, openConversation } from './helpers/callHelpers.mjs';
import { setupServer, openServer } from './helpers/permissionHelpers.mjs';
import { sendMessageInActiveConversation, getMessageIdByBody, editMessageById, reloadAndWaitForApp } from './helpers/messagingHelpers.mjs';

// What a user does on one device shows up live on their other ones (same account,
// another browser), and only once on the device that did it: the server echoes it
// to the sender's sockets except the requesting tab's (client_id param,
// Mycelium.notifyOwnDevices). The other members get it as before.

const TEST_TIMEOUT = 120000;

/** Messages of the active conv with this body: in the data, and on screen. */
const copiesOf = (page, body) => page.evaluate((body) => {
    const conv = window.global.convs[window.global.state.activeConv];
    const data = Object.values(conv.messages).filter(m => m.body === body);
    const grouped = conv.messageGroups.flatMap(g => g.messages).filter(m => m.body === body);
    const dom = [...document.querySelectorAll('#content .message .mdBlock')].filter(e => e.textContent.trim() === body);
    return { data: data.length, grouped: grouped.length, dom: dom.length, pending: data.filter(m => String(m.id).startsWith('tmp_')).length };
}, body);

const ONE = { data: 1, grouped: 1, dom: 1, pending: 0 };

const reactionsOf = (page, id) => page.evaluate((id) =>
    window.global.convs[window.global.state.activeConv].messages[id]?.reactions || {}, id);

const pollOptions = (page, id) => page.evaluate((id) => ({
    data: window.global.convs[window.global.state.activeConv].messages[id]?.poll?.options?.map(o => o.text) || [],
    dom: [...document.querySelectorAll(`#message-${id} .poll-option span`)].map(s => s.textContent),
}), id);

test.describe('Own actions on the other devices', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('message, edit, reaction, poll option: live on device 2, once on device 1', async ({ browser }) => {
        const { owner: device1, ownerId, serverId, members, stamp, close } = await setupServer(browser, 'owndev', 1);
        const ctx2 = await browser.newContext();
        const device2 = await ctx2.newPage();
        const member = members[0].page;
        try {
            await loginUser(device2, `e2e_owndev_owner_${stamp}`);
            await waitForAppReady(device2);
            // ── A message in a conversation (not a channel; first: the pages are still on the home view)
            const convId = await createConversation(device1, `own ${stamp}`, [members[0].id]);
            for (const page of [device1, device2]) {
                await reloadAndWaitForApp(page);
                await openConversation(page, convId);
            }
            const dm = `conv msg ${stamp}`;
            await sendMessageInActiveConversation(device1, dm);
            const dmId = await getMessageIdByBody(device1, dm);
            await expect(device2.locator(`#message-${dmId}`)).toBeVisible({ timeout: 10000 });
            await device1.waitForTimeout(1000);
            for (const page of [device1, device2]) expect(await copiesOf(page, dm)).toEqual(ONE);

            for (const page of [device1, device2, member]) await openServer(page, serverId);
            const place = await device1.evaluate(() => window.global.state.activeConv);

            // ── A message (server channel): device 2 and the member get it, device 1 once
            const body = `from device1 ${stamp}`;
            await sendMessageInActiveConversation(device1, body);
            const msgId = await getMessageIdByBody(device1, body);
            for (const page of [device2, member]) {
                await expect(page.locator(`#message-${msgId}`)).toBeVisible({ timeout: 10000 });
            }
            await device1.waitForTimeout(1000);   // a duplicate would have arrived by now
            for (const page of [device1, device2, member]) expect(await copiesOf(page, body)).toEqual(ONE);

            // ── An edit
            const edited = `edited on device1 ${stamp}`;
            await editMessageById(device1, msgId, edited);
            for (const page of [device2, member]) {
                await expect(page.locator(`#message-${msgId} .mdBlock`)).toContainText(edited, { timeout: 10000 });
            }

            // ── A reaction
            await device1.evaluate((id) => window.toggleReaction(id, '👍'), msgId);
            for (const page of [device1, device2, member]) {
                await expect.poll(() => reactionsOf(page, msgId), { timeout: 10000 }).toEqual({ '👍': [ownerId] });
            }

            // ── A poll option (the handler appends: a second copy on device 1 would show)
            const pollMsg = await device1.evaluate(async ({ place, stamp }) => {
                const r = await fetch(`/send_message?conv=${encodeURIComponent(JSON.stringify({ id: place }))}&content=`, {
                    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ poll: { question: `poll ${stamp}`, options: ['a', 'b'], allowUserOptions: true } }),
                });
                return (await r.json()).message;
            }, { place, stamp });
            for (const page of [device1, device2]) await openServer(page, serverId);
            await expect(device1.locator(`#message-${pollMsg.id} .poll-add-option-input`)).toBeVisible({ timeout: 10000 });
            await device1.locator(`#message-${pollMsg.id} .poll-add-option-input`).fill('c');
            await device1.evaluate(({ pollId, id }) => window.addUserPollOption(pollId, id), { pollId: pollMsg.poll.id, id: pollMsg.id });
            for (const page of [device1, device2]) {
                await expect.poll(() => pollOptions(page, pollMsg.id), { timeout: 10000 })
                    .toEqual({ data: ['a', 'b', 'c'], dom: ['a', 'b', 'c'] });
            }
            await device1.waitForTimeout(1000);
            expect(await pollOptions(device1, pollMsg.id)).toEqual({ data: ['a', 'b', 'c'], dom: ['a', 'b', 'c'] });

        } finally {
            await ctx2.close();
            await close();
        }
    });
});
