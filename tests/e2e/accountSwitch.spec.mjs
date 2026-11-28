import { test, expect } from '@playwright/test';
import { loginUser, accountOf, SERVER_URL, TEST_PASSWORD } from './helpers/authHelpers.mjs';
import { waitForAppReady } from './helpers/callHelpers.mjs';
import { createServerViaUi, openServerFromSidebarById } from './helpers/serverHelpers.mjs';
import { createNoteChannelViaUi, openNoteChannel, waitForNoteChannelLoaded, getFirstBlockOfType } from './helpers/workspaceHelpers.mjs';

// Several accounts on one device (profile menu › Switch Accounts, static/accounts.mjs):
// Vesta keeps the inactive accounts' refresh tokens in the HttpOnly `accounts` cookie
// (the keyring), /switchAccount swaps them, each account keeps its own offline snapshot.

test.setTimeout(90000);

async function userId(page) {
    await page.waitForFunction(() => window.global?.user?.id !== undefined && window.global?.user?.username)
    return page.evaluate(() => Number(window.global.user.id))
}

/** Logs `username` in on a page of its own context: the account exists and is verified. */
async function createAccount(browser, username) {
    const context = await browser.newContext()
    const page = await context.newPage()
    await loginUser(page, username)
    await waitForAppReady(page)
    const id = await userId(page)
    const email = accountOf(page)
    await context.close()
    return { id, email }
}

async function openAccountsMenu(page) {
    await page.locator('#profil').click()
    await page.locator('.device-accounts-action').click()
    await expect(page.locator('#accounts-menu')).toBeVisible()
}

/** Fills the "Add an account" form; `navigates`: wait for the app to load for it. */
async function addAccount(page, email, { password = TEST_PASSWORD, navigates = true } = {}) {
    await openAccountsMenu(page)
    await page.locator('.device-accounts-add').click()
    await page.fill('#add-account-email', email)
    await page.fill('#add-account-password', password)
    if (!navigates) return page.locator('.add-account-submit').click()
    await Promise.all([page.waitForNavigation(), page.locator('.add-account-submit').click()])
    await waitForAppReady(page)
}

async function snapshotKeys(page) {
    return page.evaluate(() => new Promise((resolve) => {
        const req = indexedDB.open('mycelium')
        req.onsuccess = () => {
            const db = req.result
            if (!db.objectStoreNames.contains('global')) { db.close(); return resolve([]) }
            const keys = db.transaction('global').objectStore('global').getAllKeys()
            keys.onsuccess = () => { db.close(); resolve(keys.result.map(String).sort()) }
        }
        req.onerror = () => resolve([])
    }))
}

test('add an account, switch between both, log one out', async ({ page, browser }) => {
    const suffix = Date.now()
    const b = await createAccount(browser, 'e2e_switchB_' + suffix)

    await loginUser(page, 'e2e_switchA_' + suffix)
    await waitForAppReady(page)
    const a = await userId(page)

    // A wrong password changes nothing
    await addAccount(page, b.email, { password: 'not-the-password', navigates: false })
    await expect(page.locator('#add-account-error')).not.toBeEmpty()
    expect(await userId(page)).toBe(a)

    // The right one: B is active, A stays logged in on the device
    await page.fill('#add-account-password', TEST_PASSWORD)
    await Promise.all([page.waitForNavigation(), page.locator('.add-account-submit').click()])
    await waitForAppReady(page)
    expect(await userId(page)).toBe(b.id)

    await openAccountsMenu(page)
    const rows = page.locator('#accounts-menu .device-account-row')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toHaveAttribute('data-account', String(b.id))
    await expect(rows.nth(0).locator('.device-account-active')).toBeVisible()
    await expect(rows.nth(0).locator('.device-account-switch')).toHaveCount(0)

    // Back to A from the dialog
    await Promise.all([page.waitForNavigation(), rows.nth(1).locator('.device-account-switch').click()])
    await waitForAppReady(page)
    expect(await userId(page)).toBe(a)
    expect(await page.evaluate(() => document.cookie)).toContain(`auth=${a}`)

    // The hover menu lists both, A checked; B from there
    await page.locator('#profil').click()
    await page.locator('.device-accounts-action').hover()
    const items = page.locator('.device-accounts-hover .device-account-item')
    await expect(items).toHaveCount(2)
    await expect(page.locator(`.device-account-item.active[data-account="${a}"] .device-account-check`)).toBeVisible()
    await Promise.all([page.waitForNavigation(), page.locator(`.device-account-item[data-account="${b.id}"]`).click()])
    await waitForAppReady(page)
    expect(await userId(page)).toBe(b.id)

    // Each account has its own offline snapshot (written on pagehide)
    await expect.poll(() => snapshotKeys(page)).toEqual([`snapshot:${a}`, `snapshot:${b.id}`].sort())

    // Log A (inactive) out from its "…" menu
    await openAccountsMenu(page)
    await page.locator(`#accounts-menu .device-account-row[data-account="${a}"] .device-account-more`).click()
    await page.locator(`#accounts-menu .device-account-row[data-account="${a}"] .device-account-menu .item`).click()
    await expect(rows).toHaveCount(1)
    await expect.poll(() => snapshotKeys(page)).toEqual([`snapshot:${b.id}`])

    // A's session is revoked: it can't be switched to any more
    const res = await page.request.post(`${SERVER_URL}/switchAccount?account=${a}`)
    expect(res.status()).toBe(403)
})

/** The notes cache (workspaces/noteSync.mjs, db mycelium-notes): `seed` adds a note per account. */
async function notesCache(page, seed = []) {
    return page.evaluate((seed) => new Promise((resolve) => {
        const STORES = ['notes', 'ops', 'pending']
        const req = indexedDB.open('mycelium-notes', 2)
        req.onupgradeneeded = () => { for (const name of STORES) req.result.createObjectStore(name) }
        req.onsuccess = () => {
            const db = req.result
            const tx = db.transaction(STORES, 'readwrite')
            for (const account of seed) {
                tx.objectStore('notes').put({name: 'n', proj: {}}, [account, 1])
                tx.objectStore('ops').put({seq: 1}, [account, 1, 1])
                tx.objectStore('pending').put({client: 'c', ops: [{k: 1}]}, [account, 1, 'c'])
            }
            const accounts = {}
            for (const name of STORES) {
                tx.objectStore(name).getAllKeys().onsuccess = (e) => {
                    for (const key of e.target.result) (accounts[name] ??= []).push(Number(key[0]))
                }
            }
            tx.oncomplete = () => { db.close(); resolve(accounts) }
        }
        req.onerror = () => resolve(null)
    }), seed)
}

test('each account keeps its offline notes, logging one out takes only its own', async ({ page, browser }) => {
    const suffix = Date.now()
    const b = await createAccount(browser, 'e2e_switchNotesB_' + suffix)
    await loginUser(page, 'e2e_switchNotesA_' + suffix)
    await waitForAppReady(page)
    const a = await userId(page)
    await addAccount(page, b.email)
    expect(await userId(page)).toBe(b.id)

    // A's unsent note edits stay on the device while B is active (A sends them when it's back)
    const sorted = (cache) => Object.fromEntries(Object.entries(cache).map(([k, v]) => [k, v.sort((x, y) => x - y)]))
    const expected = (ids) => sorted({notes: [...ids], ops: [...ids], pending: [...ids]})
    expect(sorted(await notesCache(page, [a, b.id]))).toEqual(expected([a, b.id]))
    await page.reload()
    await waitForAppReady(page)
    expect(sorted(await notesCache(page))).toEqual(expected([a, b.id]))

    // Logging A (inactive) out takes A's notes only: B's stay, and its open syncs live on
    await openAccountsMenu(page)
    await page.locator(`#accounts-menu .device-account-row[data-account="${a}"] .device-account-more`).click()
    await page.locator(`#accounts-menu .device-account-row[data-account="${a}"] .device-account-menu .item`).click()
    await expect(page.locator('#accounts-menu .device-account-row')).toHaveCount(1)
    await expect.poll(async () => sorted(await notesCache(page))).toEqual(expected([b.id]))
})

/** The note's text as its op log holds it (the source of truth), read as the active account. */
const logText = (page, channelId, uuid) => page.evaluate(async ([id, u]) => {
    const {NoteDoc} = await import('/static/crdt/doc.mjs')
    const data = await fetch(`/note_sync?channel=${id}&after=0`).then((r) => r.json())
    const doc = new NoteDoc(1)
    for (const op of data.ops) doc.apply(op)
    return doc.text(u)
}, [channelId, uuid])

test('note edits not sent yet wait for their account, nothing goes out as the other one', async ({ page, browser }) => {
    const suffix = Date.now()
    const b = await createAccount(browser, 'e2e_switchPendB_' + suffix)
    await loginUser(page, 'e2e_switchPendA_' + suffix)
    await waitForAppReady(page)
    const a = await userId(page)
    const serverId = await createServerViaUi(page)
    await openServerFromSidebarById(page, serverId)
    const channelId = await createNoteChannelViaUi(page)
    await openNoteChannel(page, channelId)
    await waitForNoteChannelLoaded(page, channelId)
    const uuid = await getFirstBlockOfType(page, channelId, 'text')

    // Typed while the server can't be reached: this tab's client never pushed (unbound). It
    // stays unreachable until A's page is gone: a retry getting through first would send them
    // as A, nothing would be pending any more. Each push is noted with the account its cookies are
    const pushedAs = []
    await page.route('**/note_push*', async (route) => {
        const cookie = (await route.request().allHeaders()).cookie || ''
        pushedAs.push(Number(cookie.match(/(?:^|;\s*)auth=(\d+)/)?.[1]))
        await route.abort()
    })
    await page.locator(`[data-block-id="${uuid}"] .content`).click()
    await page.keyboard.type('pending')
    await expect(page.locator('.note-save-status')).toBeVisible({ timeout: 5000 })

    // Adding B: the page goes away with A's edits pending; none may be sent with B's cookies
    await page.locator('body').press('Escape')
    await addAccount(page, b.email)
    expect(await userId(page)).toBe(b.id)
    await page.waitForTimeout(1000)
    expect(pushedAs.filter((account) => account !== a)).toEqual([])
    await page.unroute('**/note_push*')
    // One sent anyway (another tab's, still showing A) is refused, nothing stored or bound to B
    const asB = await page.request.post(`${SERVER_URL}/note_push?channel=${channelId}`, { data: { client: 1, ops: [], account: a } })
    expect(asB.status()).toBe(409)

    // Back to A: the note sends them, as A
    await openAccountsMenu(page)
    await Promise.all([
        page.waitForNavigation(),
        page.locator(`#accounts-menu .device-account-row[data-account="${a}"] .device-account-switch`).click(),
    ])
    await waitForAppReady(page)
    expect(await userId(page)).toBe(a)
    await openServerFromSidebarById(page, serverId)
    await openNoteChannel(page, channelId)
    await expect.poll(() => logText(page, channelId, uuid), { timeout: 20000 }).toBe('pending')
})

test('logging out hands over to the other account, then to /auth', async ({ page, browser }) => {
    const suffix = Date.now()
    const b = await createAccount(browser, 'e2e_switchOutB_' + suffix)
    await loginUser(page, 'e2e_switchOutA_' + suffix)
    await waitForAppReady(page)
    const a = await userId(page)

    await addAccount(page, b.email)
    expect(await userId(page)).toBe(b.id)

    // Settings › Log out: B goes, A takes over
    await page.locator('div[onclick="openMenu(\'settings\')"]').click()
    await Promise.all([page.waitForNavigation(), page.locator('#account-actions').click()])
    await waitForAppReady(page)
    expect(await userId(page)).toBe(a)
    expect(await snapshotKeys(page)).not.toContain(`snapshot:${b.id}`)

    // The last account: back to /auth
    await page.locator('div[onclick="openMenu(\'settings\')"]').click()
    await page.locator('#account-actions').click()
    await page.locator('input[name="email"]').waitFor({ state: 'visible', timeout: 10000 })
    await expect(page).toHaveURL(/\/auth/)
})

test('a second tab follows the switch', async ({ page, browser }) => {
    const suffix = Date.now()
    const b = await createAccount(browser, 'e2e_switchTabB_' + suffix)
    await loginUser(page, 'e2e_switchTabA_' + suffix)
    await waitForAppReady(page)
    const a = await userId(page)
    await addAccount(page, b.email)

    const other = await page.context().newPage()
    await other.goto(`${SERVER_URL}/channels`)
    await waitForAppReady(other)
    expect(await userId(other)).toBe(b.id)

    await openAccountsMenu(page)
    await Promise.all([
        page.waitForNavigation(),
        page.locator(`#accounts-menu .device-account-row[data-account="${a}"] .device-account-switch`).click(),
    ])
    // The other tab reloads for A (BroadcastChannel), its socket included
    await expect.poll(() => other.evaluate(() => Number(window.global?.user?.id)), { timeout: 15000 }).toBe(a)
    await waitForAppReady(other)
})

test('the active account follows its username and picture live', async ({ page }) => {
    const suffix = Date.now()
    await loginUser(page, 'e2e_switchLive_' + suffix)
    await waitForAppReady(page)

    // Both lists rendered once (hover menu + Manage accounts dialog), then closed
    await page.locator('#profil').click()
    await page.locator('.device-accounts-action').hover()
    await expect(page.locator('.device-accounts-hover .device-account-item.active')).toHaveCount(1)
    await page.locator('.device-accounts-action').click()
    await expect(page.locator('#accounts-menu .device-account-row')).toHaveCount(1)
    await page.evaluate(() => window.closeAccountsMenu())

    // Settings › change the username (editProfile.spec's path)
    await page.locator('div[onclick="openMenu(\'settings\')"]').click()
    await page.locator('div[onclick="openMenu(\'change-username\')"]').click()
    const username = `live_${suffix}`
    await page.fill('#username-input', username)
    await page.locator('#change-username .btn.blue').click()
    await page.locator('#change-username').waitFor({ state: 'hidden', timeout: 5000 })
    // A new picture lands the way the profile settings set it (crud.mjs, after the upload)
    await page.evaluate(async () => {
        const { setElement } = await import('/static/framework/vesta.mjs')
        setElement('global.user.pfp', 'live-test.png')
    })

    // No new hover (it refetches): what's already rendered follows
    const lists = ['.device-accounts-hover .device-account-item.active', '#accounts-menu .device-account-row']
    for (const row of lists) {
        await expect(page.locator(`${row} .device-account-name`)).toHaveText(username)
        await expect(page.locator(`${row} .device-account-pfp`)).toHaveAttribute('style', /live-test\.png/)
    }
})

test('switchAccount only accepts the accounts of the device', async ({ page, browser }) => {
    const suffix = Date.now()
    const stranger = await createAccount(browser, 'e2e_switchStranger_' + suffix)
    await loginUser(page, 'e2e_switchSelf_' + suffix)
    await waitForAppReady(page)
    const self = await userId(page)

    expect((await page.request.post(`${SERVER_URL}/switchAccount?account=${stranger.id}`)).status()).toBe(403)
    expect((await page.request.post(`${SERVER_URL}/switchAccount?account=nope`)).status()).toBe(400)
    expect(await (await page.request.post(`${SERVER_URL}/switchAccount?account=${self}`)).text()).toBe('ok')

    const accounts = await (await page.request.get(`${SERVER_URL}/get_device_accounts`)).json()
    expect(accounts).toEqual([expect.objectContaining({ id: self, active: true, verified: true })])
})
