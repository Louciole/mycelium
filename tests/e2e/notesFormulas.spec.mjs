// Formulas in notes (static/workspaces/formulaEngine.mjs, notes.mjs): PROGRESS draws its bar from
// a value (no HTML out of a formula), DASHBOARD loads in the background ("…" until its data comes,
// then the text blocks and sheets calling it are drawn again).
import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { setupServer, openServer, createChannel } from './helpers/permissionHelpers.mjs';
import {
    openNoteChannel, waitForNoteChannelLoaded, createSpreadsheetBlock, editSpreadsheetCell,
    waitForSpreadsheetCellValue, reloadAndNavigateToNoteChannel, getFirstBlockOfType,
} from './helpers/workspaceHelpers.mjs';

const TEST_TIMEOUT = 120000;
const enc = encodeURIComponent;

const saveTextBlock = (page, channel, content, position) => page.evaluate(async (path) => {
    const r = await fetch(path, { method: 'POST', credentials: 'include' });
    return r.status;
}, `/save_block?channel=${channel}&op=create&block=${enc(JSON.stringify({ type: 'text', content, uuid: randomUUID(), position }))}`);

async function openNote(page, serverId, channel) {
    await openServer(page, serverId);
    await openNoteChannel(page, channel);
    await waitForNoteChannelLoaded(page, channel);
}

/** The rendered content of the note's block whose text is `content`. */
const blockShowing = async (page, channel, content) => {
    const uuid = await page.evaluate(([id, text]) => Object.values(window.global.notes[id].blocks)
        .find((b) => b.content === text)?.uuid, [channel, content]);
    expect(uuid).toBeTruthy();
    return page.locator(`[data-block-id="${uuid}"] > .content`);
};

/**
 * get_dashboard answers {"users": {"count": 21}} for service "board" once release() is called;
 * the other services reach the real endpoint (a non-op server: 403).
 */
async function holdDashboard(page) {
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    let calls = 0;
    await page.route('**/get_dashboard?*', async (route) => {
        if (!route.request().url().includes('service_id=board')) return route.continue();
        calls++;
        await released;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ users: { count: 21 } }) });
    });
    return { release, calls: () => calls };
}

test.describe('Notes - formulas', () => {
    test.setTimeout(TEST_TIMEOUT);

    test('PROGRESS draws a bar from its value; DASHBOARD shows … until its data comes', async ({ browser }) => {
        const s = await setupServer(browser, 'formulas', 0);
        const page = s.owner;
        const chan = await createChannel(page, s.serverId, 'note');
        const texts = {
            line: 'Avancement {{PROGRESS(3, 4)}}',
            circle: '{{PROGRESS(1, 4, "circular")}}',
            over: '{{PROGRESS(6, 4)}}',
            board: 'Inscrits : {{DASHBOARD("board")}}',
            denied: 'Refusé : {{DASHBOARD("mycelium")}}',
            literal: 'Rien à calculer : {{ name }}',
        };
        let position = 1;
        for (const text of Object.values(texts)) expect(await saveTextBlock(page, chan, text, position++)).toBe(200);

        const dashboard = await holdDashboard(page);
        await openNote(page, s.serverId, chan);

        const line = await blockShowing(page, chan, texts.line);
        await expect(line.locator('.block-progress-line')).toHaveAttribute('aria-valuenow', '75');
        await expect(line).toContainText('Avancement 75%');
        await expect(line.locator('.progress-bar > span').first()).toHaveAttribute('style', /width:\s*75%/);

        const circle = await blockShowing(page, chan, texts.circle);
        await expect(circle.locator('.block-progress-circle')).toContainText('25%');
        await expect(circle.locator('.progress-circle')).toHaveAttribute('style', /var\(--accent\) 25%/);

        // Over the goal: the text says so, the bar stops full
        const over = await blockShowing(page, chan, texts.over);
        await expect(over).toContainText('150%');
        await expect(over.locator('.progress-bar > span').first()).toHaveAttribute('style', /width:\s*100%/);

        // Loading: "…", then the value once the answer comes — without touching the block
        const board = await blockShowing(page, chan, texts.board);
        await expect(board).toHaveText('Inscrits : …');
        dashboard.release();
        await expect(board).toHaveText('Inscrits : 21');

        // Not an op server: the real endpoint refuses, the formula says #REF!
        await expect(await blockShowing(page, chan, texts.denied)).toHaveText('Refusé : #REF!');
        await expect(await blockShowing(page, chan, texts.literal)).toHaveText('Rien à calculer : {{ name }}');

        // Drawn again (blur of another block…): the answer is kept, no new request
        const before = dashboard.calls();
        await page.evaluate(() => window.global.state.noteEditor._relayout(new Set(Object.keys(window.global.state.noteEditor.blocks))));
        await expect(board).toHaveText('Inscrits : 21');
        expect(dashboard.calls()).toBe(before);
    });

    test('note text reads a sheet of the note, live; markdown, code and \\{{ keep their meaning', async ({ browser }) => {
        const s = await setupServer(browser, 'formulas_text', 0);
        const page = s.owner;
        const chan = await createChannel(page, s.serverId, 'note');
        await openNote(page, s.serverId, chan);
        const sheet = await createSpreadsheetBlock(page, chan);
        await editSpreadsheetCell(page, sheet, 'A1', '5');
        await waitForSpreadsheetCellValue(page, sheet, 'A1', '5');

        const text = `Total : {{TABLE("${sheet}").A1*2}} *{{2*3*4}}* '''{{1+1}}''' \\{{x}} {{IF(1<2,"a<b","")}}`;
        expect(await saveTextBlock(page, chan, text, 5)).toBe(200);
        await reloadAndNavigateToNoteChannel(page, s.serverId, chan, sheet);

        const block = await blockShowing(page, chan, text);
        await expect(block).toContainText('Total : 10');
        await expect(block.locator('i')).toHaveText('24');
        await expect(block.locator('code')).toHaveText('{{1+1}}');
        await expect(block).toContainText('{{x}} a<b');

        await editSpreadsheetCell(page, sheet, 'A1', '7');
        await expect(block).toContainText('Total : 14');
    });

    test('a sheet cell calling DASHBOARD is evaluated again when the data comes', async ({ browser }) => {
        const s = await setupServer(browser, 'formulas_sheet', 0);
        const page = s.owner;
        const chan = await createChannel(page, s.serverId, 'note');
        const dashboard = await holdDashboard(page);
        await openNote(page, s.serverId, chan);
        const sheet = await createSpreadsheetBlock(page, chan);

        await editSpreadsheetCell(page, sheet, 'A1', '=DASHBOARD("board")*2');
        await editSpreadsheetCell(page, sheet, 'A2', '=PROGRESS(1,8)');
        await waitForSpreadsheetCellValue(page, sheet, 'A1', '…');
        await waitForSpreadsheetCellValue(page, sheet, 'A2', '12.5%');
        dashboard.release();
        await waitForSpreadsheetCellValue(page, sheet, 'A1', '42');
    });

    test('database formula columns read their row (ROW), sheets read databases, cycles stop', async ({ browser }) => {
        const s = await setupServer(browser, 'formulas_db', 0);
        const page = s.owner;
        const chan = await createChannel(page, s.serverId, 'note');
        await openNote(page, s.serverId, chan);
        const sheet = await createSpreadsheetBlock(page, chan);
        // A text block under the sheet, to turn into the database
        expect(await saveTextBlock(page, chan, '', 10)).toBe(200);
        await reloadAndNavigateToNoteChannel(page, s.serverId, chan, sheet);
        const db = await createDatabaseBlock(page, chan);

        const { id: dbId, name: dbName } = await page.evaluate((uuid) => window.global.state.databaseViews[uuid].database, db);
        const api = (path, params) => page.evaluate(async ([path, params]) => {
            const r = await fetch(`/${path}?${new URLSearchParams(params)}`, { method: 'POST', credentials: 'include' });
            if (!r.ok) throw new Error(`${path} ${r.status}: ${await r.text()}`);
            return r.text();
        }, [path, params]);
        const column = async (name, type, position, options) => Number((await api('save_database_column', {
            channel: chan, database_id: dbId, op: 'create', column: JSON.stringify({ name, type, position, options }),
        })).replace(/"/g, ''));
        const row = async (position) => Number((await api('save_database_row', {
            channel: chan, database_id: dbId, op: 'create', row: JSON.stringify({ position }),
        })).replace(/"/g, ''));
        const cell = (rowId, columnId, value) => api('save_database_cell', {
            channel: chan, database_id: dbId, cell: JSON.stringify({ row_id: rowId, column_id: columnId, value }),
        });

        // A: Nom, B: Cotisation, C: Double = ROW("cotisation")*2 (case ignored), D: reads itself
        await column('Nom', 'text', 1, {});
        const fee = await column('Cotisation', 'number', 2, {});
        const double = await column('Double', 'formula', 3, { formula: '=ROW("cotisation")*2' });
        const loop = await column('Boucle', 'formula', 4, { formula: '=ROW("Boucle")+1' });
        const r1 = await row(1);
        const r2 = await row(2);
        await cell(r1, fee, '10');
        await cell(r2, fee, '25');
        await page.evaluate((uuid) => window.global.state.databaseViews[uuid].load(), db);

        const td = (rowId, colId) => page.locator(`#db-${db} tr[data-row-id="${rowId}"] td[data-col-id="${colId}"]`);
        await expect(td(r1, double)).toHaveText('20');
        await expect(td(r2, double)).toHaveText('50');
        await expect(td(r1, loop)).toHaveText('#CYCLE!');

        // The A1 name of a cell of the database, as it shows (it starts with columns of its own)
        const refOf = (rowId, colId) => page.evaluate(([uuid, rowId, colId]) => {
            const view = window.global.state.databaseViews[uuid];
            const col = view.columns.findIndex((c) => c.id === colId);
            const row = view._getSortedRows().findIndex((r) => r.id === rowId);
            return String.fromCharCode(65 + col) + (row + 1);
        }, [db, rowId, colId]);

        // A sheet reads the database by name (row 2's Cotisation) and by uuid (a computed cell)
        await editSpreadsheetCell(page, sheet, 'A1', `=TABLE("${dbName}").${await refOf(r2, fee)}+1`);
        await editSpreadsheetCell(page, sheet, 'A2', `=TABLE("${db}").${await refOf(r1, double)}`);
        await waitForSpreadsheetCellValue(page, sheet, 'A1', '26');
        await waitForSpreadsheetCellValue(page, sheet, 'A2', '20');

        // The database changes: the sheet follows
        await page.evaluate(([uuid, rowId, colId]) => window.global.state.databaseViews[uuid].onCellEdit(rowId, colId, '30'), [db, r2, fee]);
        await waitForSpreadsheetCellValue(page, sheet, 'A1', '31');
        await expect(td(r2, double)).toHaveText('60');

        // A sheet and a database reading each other: #CYCLE!, no frozen tab
        await api('save_database_column', {
            channel: chan, database_id: dbId, op: 'edit', column: JSON.stringify({ id: loop, options: { formula: `=TABLE("${sheet}").A3` } }),
        });
        await page.evaluate((uuid) => window.global.state.databaseViews[uuid].load(), db);
        await editSpreadsheetCell(page, sheet, 'A3', `=TABLE("${db}").${await refOf(r1, loop)}`);
        await waitForSpreadsheetCellValue(page, sheet, 'A3', '#CYCLE!');
    });

    test('the {{ menu names a cell of the page with a click, or starts a formula', async ({ browser }) => {
        const s = await setupServer(browser, 'formulas_menu', 0);
        const page = s.owner;
        const chan = await createChannel(page, s.serverId, 'note');
        await openNote(page, s.serverId, chan);
        const sheet = await createSpreadsheetBlock(page, chan);
        await editSpreadsheetCell(page, sheet, 'B2', '42');
        await waitForSpreadsheetCellValue(page, sheet, 'B2', '42');
        expect(await saveTextBlock(page, chan, '', 10)).toBe(200);
        await reloadAndNavigateToNoteChannel(page, s.serverId, chan, sheet);

        const textId = await getFirstBlockOfType(page, chan, 'text');
        const text = page.locator(`[data-block-id="${textId}"] .content.editable-block`);
        const content = () => page.evaluate(([c, id]) => window.global.notes[c].blocks[id].content, [chan, textId]);
        const menu = page.locator('.slash-menu');
        const pick = page.locator('.note-cell-pick');

        await text.click();
        await page.keyboard.type('Total : {{');
        await expect(menu).toContainText('A cell of « Spreadsheet 1 »');
        await expect(menu).toContainText('Write a formula');
        await page.keyboard.type('spr');   // filters the tables
        await expect(menu.locator('.slash-menu-item')).toHaveCount(2);
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');

        // A cell: the next click in the sheet names it, the text keeps its caret
        await menu.locator('.slash-menu-item', { hasText: 'A cell of' }).click();
        await expect(pick).toContainText('Click a cell of « Spreadsheet 1 »');
        await page.locator(`#sheet-${sheet} td[data-ref="B2"]`).click();
        await expect(pick).toHaveCount(0);
        expect(await content()).toBe(`Total : {{TABLE("${sheet}").B2}}`);
        expect(await page.evaluate((id) => window.global.state.spreadsheetViews[id].editingCell, sheet)).toBeFalsy();
        await page.keyboard.type(' €');
        expect(await content()).toBe(`Total : {{TABLE("${sheet}").B2}} €`);

        // A function: Enter takes it, the caret lands in its parentheses
        await page.keyboard.type(' {{SU');
        await expect(menu.locator('.slash-menu-item.selected')).toContainText('SUM(…)');
        await page.keyboard.press('Enter');
        await expect(menu).toHaveCount(0);
        await page.keyboard.type('1,2');
        expect(await content()).toBe(`Total : {{TABLE("${sheet}").B2}} € {{SUM(1,2)}}`);

        // Escape gives up choosing a cell, and the menu stays away for those braces
        await page.keyboard.press('End');
        await page.keyboard.type(' {{');
        await menu.locator('.slash-menu-item', { hasText: 'A cell of' }).click();
        await expect(pick).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(pick).toHaveCount(0);
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');
        expect(await content()).toBe(`Total : {{TABLE("${sheet}").B2}} € {{SUM(1,2)}}`);

        await page.evaluate(() => document.activeElement.blur());
        await expect(page.locator(`[data-block-id="${textId}"] > .content`)).toHaveText('Total : 42 € 3');
    });

    test('a formula never reaches markup; old texts with braces stay as they are', async ({ browser }) => {
        const s = await setupServer(browser, 'formulas_safe', 0);
        const page = s.owner;
        const chan = await createChannel(page, s.serverId, 'note');
        const texts = {
            mention: '<@{{")+(window.__pwned=1)+("}}> salut',
            legacy: 'Q {{Q4}} {{x*y}} {{ name }}',
            apostrophe: "{{ don't }} puis {{SUM(1,2)}}, it's",
            phone: 'Tél : {{"0612345678"}}',
        };
        let position = 1;
        for (const text of Object.values(texts)) expect(await saveTextBlock(page, chan, text, position++)).toBe(200);
        await openNote(page, s.serverId, chan);

        const mention = (await blockShowing(page, chan, texts.mention)).locator('.mention');
        await expect(mention).toHaveCount(1);
        expect(await mention.getAttribute('onclick')).not.toContain('pwned');
        await mention.click();
        expect(await page.evaluate(() => window.__pwned)).toBeUndefined();

        await expect(await blockShowing(page, chan, texts.legacy)).toHaveText(texts.legacy);
        await expect(await blockShowing(page, chan, texts.apostrophe)).toHaveText("{{ don't }} puis 3, it's");
        await expect(await blockShowing(page, chan, texts.phone)).toHaveText('Tél : 0612345678');
    });

    test('the {{ menu keeps its place after a mention', async ({ browser }) => {
        const s = await setupServer(browser, 'formulas_mention', 0);
        const page = s.owner;
        const chan = await createChannel(page, s.serverId, 'note');
        // A mention shows a name shorter than its token (<@id>)
        const uid = await page.evaluate(() => window.global.user.id);
        const text = `<@${uid}> voir `;
        expect(await saveTextBlock(page, chan, text, 1)).toBe(200);
        await openNote(page, s.serverId, chan);
        const block = await blockShowing(page, chan, text);
        const id = await block.evaluate((el) => el.closest('[data-block-id]').dataset.blockId);
        await block.click();
        await page.keyboard.press('End');
        await page.keyboard.type('{{SU');
        await expect(page.locator('.slash-menu-item.selected')).toContainText('SUM(…)');
        await page.keyboard.press('Enter');
        await page.keyboard.type('2,3');
        const content = await page.evaluate(([c, b]) => window.global.notes[c].blocks[b].content, [chan, id]);
        expect(content).toBe(`<@${uid}> voir {{SUM(2,3)}}`);
    });
});

/** The first text block of the note, turned into a database by typing /database (notesDatabase.spec.mjs). */
async function createDatabaseBlock(page, channelId) {
    const uuid = await getFirstBlockOfType(page, channelId, 'text');
    expect(uuid).toBeTruthy();
    await page.locator(`[data-block-id="${uuid}"] .content.editable-block`).click();
    await page.keyboard.type('/database');
    await page.waitForFunction((id) => window.global?.state?.databaseViews?.[id]?.database?.id !== undefined, uuid, { timeout: 15000 });
    return uuid;
}
