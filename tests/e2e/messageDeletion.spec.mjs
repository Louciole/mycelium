import { test, expect } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { setupServer, openServer } from './helpers/permissionHelpers.mjs';
import { deleteMessageById, sendMessageInActiveConversation, getMessageIdByBody } from './helpers/messagingHelpers.mjs';

// Deleting a message must take it off every screen showing it, live: the
// deleter's tab, their other devices (same account) and the other members. A
// messageGroup's first message sits inside the group header (pfp, name, time),
// so deleting it must not leave an empty header behind (removeMessageLocally, main.mjs).

const TEST_TIMEOUT = 120000;
// 1×1 PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Posts a message (optionally an image-only one) in `placeId`; returns its id. */
async function post(page, placeId, content, image = false) {
    return page.evaluate(async ({ placeId, content, image, PNG }) => {
        const r = await fetch(`/send_message?conv=${encodeURIComponent(JSON.stringify({ id: placeId }))}&content=${encodeURIComponent(content)}`, {
            method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ attachments: image ? [{ dataUrl: PNG, filename: 'pic.png', mimeType: 'image/png' }] : [] }),
        });
        if (!r.ok) throw new Error(`send_message ${r.status}`);
        return Number((await r.json()).message.id);
    }, { placeId, content, image, PNG });
}

/** What the page shows/holds for the active conv. */
const convState = (page, ids) => page.evaluate((ids) => {
    const conv = window.global.convs[window.global.state.activeConv];
    const grouped = conv.messageGroups.flatMap(g => g.messages.map(m => Number(m.id)));
    return {
        inDom: ids.filter(id => document.getElementById(`message-${id}`)),
        inData: ids.filter(id => conv.messages[id] !== undefined || grouped.includes(id)),
        // .message-group with no message left: the empty header of the bug
        emptyGroups: [...document.querySelectorAll('#content .message-group:not(.system-message)')]
            .filter(g => !g.querySelector('.message')).length,
        emptyDataGroups: conv.messageGroups.filter(g => !g.messages.length).length,
        groupIdsOk: conv.messageGroups.every((g, i) => g.id === i),
    };
}, ids);

/** Header (first-message slot) of the messageGroup holding message `id`. */
const isGroupHead = (page, id) => page.evaluate((id) =>
    !!document.querySelector(`#content .message-group .first-message #message-${id}`), id);

test.describe('Message deletion', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('live on every device, no empty group header left', async ({ browser }) => {
        const { owner, serverId, members, stamp, close } = await setupServer(browser, 'msgdel', 1);
        // The owner's second device: same account, another browser
        const otherCtx = await browser.newContext();
        const ownerDevice2 = await otherCtx.newPage();
        const member = members[0].page;
        try {
            await loginUser(ownerDevice2, `e2e_msgdel_owner_${stamp}`);
            await waitForAppReady(ownerDevice2);

            await openServer(owner, serverId);
            const place = await owner.evaluate(() => window.global.state.activeConv);

            // imgA alone in its group (a member message follows), then imgB + tail grouped
            const imgA = await post(owner, place, '', true);
            const between = await post(member, place, `between ${stamp}`);
            const imgB = await post(owner, place, '', true);
            const tail = await post(owner, place, `tail ${stamp}`);

            const pages = [owner, ownerDevice2, member];
            for (const page of pages) {
                await openServer(page, serverId);
                await expect(page.locator(`#message-${tail}`)).toBeVisible({ timeout: 10000 });
            }
            expect(await isGroupHead(member, imgB)).toBe(true);

            // 1) An image alone in its group: the whole group goes, header included
            await deleteMessageById(owner, imgA);
            for (const page of pages) {
                await expect.poll(() => convState(page, [imgA]), { timeout: 10000 })
                    .toEqual({ inDom: [], inData: [], emptyGroups: 0, emptyDataGroups: 0, groupIdsOk: true });
                await expect(page.locator(`#message-${between}`)).toBeVisible();
            }

            // 2) The first message of a group: the next one becomes the group head
            await deleteMessageById(owner, imgB);
            for (const page of pages) {
                await expect.poll(() => convState(page, [imgA, imgB]), { timeout: 10000 })
                    .toEqual({ inDom: [], inData: [], emptyGroups: 0, emptyDataGroups: 0, groupIdsOk: true });
                await expect.poll(() => isGroupHead(page, tail)).toBe(true);
            }

            // 3) The last message, then a new one from the same sender: the deleted
            // one must not come back with the repainted last group (repaintConv)
            await deleteMessageById(owner, tail);
            for (const page of pages) {
                await expect.poll(() => convState(page, [tail]), { timeout: 10000 })
                    .toEqual({ inDom: [], inData: [], emptyGroups: 0, emptyDataGroups: 0, groupIdsOk: true });
            }
            const fresh = `fresh ${stamp}`;
            await sendMessageInActiveConversation(owner, fresh);
            const freshId = await getMessageIdByBody(owner, fresh);
            for (const page of pages) {
                await expect(page.locator(`#message-${freshId}`)).toBeVisible({ timeout: 10000 });
                expect(await convState(page, [imgA, imgB, tail]))
                    .toEqual({ inDom: [], inData: [], emptyGroups: 0, emptyDataGroups: 0, groupIdsOk: true });
            }

            // And it's gone for good: a reload shows the same
            await openServer(member, serverId);
            await expect(member.locator(`#message-${freshId}`)).toBeVisible({ timeout: 10000 });
            expect((await convState(member, [imgA, imgB, tail])).inDom).toEqual([]);
        } finally {
            await otherCtx.close();
            await close();
        }
    });
});
