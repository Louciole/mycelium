import { test, expect } from '@playwright/test';
import { loginUser } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createServerViaUi, openServerFromSidebarById } from './helpers/serverHelpers.mjs';
import { getMessageIdByBody, sendMessageInActiveConversation } from './helpers/messagingHelpers.mjs';

const composer = page => page.locator('.chat-input textarea.selected');

async function setup(page, tag) {
    const suffix = Date.now();
    await loginUser(page, `e2e_emoji_${tag}_${suffix}`);
    await waitForAppReady(page);
    const serverId = await createServerViaUi(page);
    await openServerFromSidebarById(page, serverId);
    const body = `react to me ${suffix}`;
    await sendMessageInActiveConversation(page, body);
    const messageId = await getMessageIdByBody(page, body);
    return { messageId };
}

async function openReactionPicker(page, messageId) {
    const msg = page.locator(`#message-${messageId}`);
    await msg.hover({ force: true });
    await msg.locator('.icon-wrapper:has(img[src="/static/icons/material/emoji.svg"])').first().click({ force: true });
    await expect(page.locator('#reaction-picker')).toBeVisible();
}

test.describe('Emoji pickers — target isolation', () => {
    test.setTimeout(120000);

    test('reaction picker reacts even after the composer emoji board was opened', async ({ page }) => {
        const { messageId } = await setup(page, 'after');

        // Open then use the composer board once
        await page.locator('.chat-input .icon-wrapper:has(img[src="/static/icons/material/emoji.svg"])').first().click();
        await expect(page.locator('#conv-emoji-board')).toBeVisible();
        // The board covers the message toolbar: a click elsewhere closes it first
        await page.locator('.welcome, h1, .channel-header').first().click({ force: true }).catch(() => page.mouse.click(500, 300));
        await expect(page.locator('#conv-emoji-board')).toBeHidden();

        await openReactionPicker(page, messageId);
        await page.locator('#reaction-picker .scrollable .item').first().click({ force: true });

        await expect(page.locator(`#message-${messageId} .reaction-badge.reacted`)).toHaveCount(1, { timeout: 10000 });
        await expect(composer(page)).toHaveValue('');
    });

    test('searching in the reaction picker still reacts', async ({ page }) => {
        const { messageId } = await setup(page, 'search');
        await openReactionPicker(page, messageId);
        await page.locator('#reaction-picker input[type="text"]').fill('smile');
        await page.locator('#reaction-picker .scrollable .item').first().click({ force: true });

        await expect(page.locator(`#message-${messageId} .reaction-badge.reacted`)).toHaveCount(1, { timeout: 10000 });
        await expect(composer(page)).toHaveValue('');
    });

    test('category icons scroll their own board to the category, without touching the route', async ({ page }) => {
        await setup(page, 'nav');
        const hashBefore = await page.evaluate(() => location.hash);
        const board = page.locator('#conv-emoji-board');
        await page.locator('.chat-input .icon-wrapper:has(img[src="/static/icons/material/emoji.svg"])').first().click();
        await expect(board).toBeVisible();

        const icons = board.locator('.cat-selector > *');
        const n = await icons.count();
        expect(n).toBeGreaterThanOrEqual(9);
        // Forward, backward, then a few jumps — each must land its group at the top of this board's list
        const order = [...Array(n).keys(), ...[...Array(n).keys()].reverse(), 4, 0, 8, 2];
        const misses = [];
        for (const i of order) {
            await icons.nth(i).click();
            await page.waitForTimeout(150);
            const r = await board.evaluate((b, i) => {
                const groups = b.querySelectorAll('.scrollable > .group');
                const s = b.querySelector('.scrollable').getBoundingClientRect();
                const g = groups[i].getBoundingClientRect();
                return { name: groups[i].querySelector('h3')?.textContent, offset: Math.round(g.top - s.top), last: i === groups.length - 1 };
            }, i);
            // the last groups may not fill the list: they only need to be on screen
            if (Math.abs(r.offset) > 12 && !(r.last || i >= n - 2) ) misses.push(`${i}:${r.name}:${r.offset}`);
        }
        expect(misses).toEqual([]);
        expect(await page.evaluate(() => location.hash)).toBe(hashBefore);
    });

    test('reaction picker: a category icon during a search clears it and scrolls to the category', async ({ page }) => {
        const { messageId } = await setup(page, 'navsearch');
        await openReactionPicker(page, messageId);
        const picker = page.locator('#reaction-picker');
        await picker.locator('input[type="text"]').fill('smile');
        await expect(picker.locator('.search-results')).toBeVisible();

        await picker.locator('.cat-selector > [data-cat="food and beverage"]').click();
        await expect(picker.locator('input[type="text"]')).toHaveValue('');
        await expect.poll(() => picker.evaluate(b => {
            const g = b.querySelector('.scrollable > .group[data-cat="food and beverage"]');
            return Math.round(g.getBoundingClientRect().top - b.querySelector('.scrollable').getBoundingClientRect().top);
        })).toBe(0);
        await expect(picker).toBeVisible();   // the click inside didn't close it
    });

    test('composer board writes into the composer, browsing and searching', async ({ page }) => {
        const { messageId } = await setup(page, 'input');
        const board = page.locator('#conv-emoji-board');
        const toggle = page.locator('.chat-input .icon-wrapper:has(img[src="/static/icons/material/emoji.svg"])').first();

        await toggle.click();
        await expect(board).toBeVisible();
        const first = board.locator('.scrollable .item').first();
        const char = await first.getAttribute('data-text');
        await first.click();
        await expect(composer(page)).toHaveValue(char);

        await board.locator('input[type="text"]').fill('smile');
        const found = board.locator('.scrollable .item').first();
        const char2 = await found.getAttribute('data-text');
        await found.click();
        await expect(composer(page)).toHaveValue(char + char2);
        await expect(page.locator(`#message-${messageId} .reaction-badge`)).toHaveCount(0);
    });
});
