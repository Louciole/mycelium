// Profile menu › "Switch Accounts": the accounts this device is logged into (Vesta's
// keyring, see framework/account.mjs). The hover menu lists them, the "Manage accounts"
// dialog (templates/accounts-menu.html) switches, logs one out, or adds one.
//
// global.state.deviceAccounts: [{id, active, verified, username, display, pfp}] (the
// active account first) or undefined until loaded; global.state.deviceAccountMenu: the
// account whose "…" menu is open. A switch reloads the app for the other account:
// every piece of state (global, the websocket, calls, caches) belongs to one account.

import global from "/static/framework/global.mjs";
import {updateElement} from "/static/framework/vesta.mjs";
import {xhr} from "/static/framework/templating.mjs";
import {closeFM} from "/static/framework/navigation.mjs";
import {switchAccount, logoutAccount, leaveAccount} from "/static/framework/account.mjs";
import {pruneSnapshots, saveSnapshot} from "/static/framework/persistence.mjs";
import {nativeLogout} from "/static/capacitor-bridge.mjs";
import {webPushLogout} from "/static/webpush.mjs";
import {inCall} from "/static/webrtc.mjs";
import {pruneNotesCache, saveNotes, holdNoteSends} from "/static/workspaces/noteSync.mjs";

const APP = '/channels'

// Logging out (Settings, or "…" › Log out on the active account): this phone stops
// receiving the account's pushes. Unregistered BEFORE /logout, while the cookies are still
// its own; when another account of the device takes over, it registers the token at boot.
// (A switch needs nothing: the new account's register_device takes the token.)
const frameworkLogout = window.logout
window.logout = async () => {
    try { await nativeLogout() } catch (e) { /* best effort: never block a logout */ }
    try { await webPushLogout() } catch (e) { /* the same for this browser */ }
    await forgetPrivateImages()
    return frameworkLogout()
}

/** The private images the service worker kept (sw.js, under their /attachment URL) go
 *  when the account leaves this page: they were this account's to see. Public ones stay. */
async function forgetPrivateImages() {
    try {
        for (const name of await caches.keys()) {
            const cache = await caches.open(name)
            for (const request of await cache.keys()) {
                if (new URL(request.url).pathname === '/attachment') await cache.delete(request)
            }
        }
    } catch (e) { /* no Cache API (insecure origin…): nothing was kept */ }
}

export function loadDeviceAccounts() {
    if (global.state.offline) return
    xhr("get_device_accounts", function () {
        if (this.status !== 200) return
        let accounts
        try { accounts = JSON.parse(this.responseText) } catch (e) { return }   // redirected: logged out
        global.state.deviceAccounts = accounts
        updateElement('global.state.deviceAccounts')
        // The offline snapshots and notes of accounts logged out meanwhile (expired, evicted) go
        pruneSnapshots(accounts.map(a => a.id))
        pruneNotesCache(accounts.map(a => a.id)).catch(() => {})
    }, "GET")
}
window.loadDeviceAccounts = loadDeviceAccounts

// Once per boot too, once the app is up: the notes and snapshots of an account whose
// session ended without a logout here (expired, evicted) must not wait for someone to
// open this menu to leave the device.
const pruneAtBoot = () => setTimeout(() => {
    const idle = window.requestIdleCallback || ((fn) => fn())
    idle(() => { if (global.state) loadDeviceAccounts() }, {timeout: 10000})
}, 5000)
if (document.readyState === 'complete') pruneAtBoot()
else window.addEventListener('load', pruneAtBoot, {once: true})

/** What to tell when a request of this menu failed: no network, or what the server refused. */
function failureText(error, refused) {
    const offline = error instanceof TypeError || global.state.offline || navigator.onLine === false
    return offline ? _t('Pas de connexion, réessaie.') : refused
}

async function switchToAccount(id) {
    if (inCall()) {
        if (!await uiConfirm(_t('Changer de compte mettra fin à ton appel.'), {confirmLabel: _t('Changer')})) return
        const cm = global.state.callManager
        await (cm.currentCall.vocal_channel_id ? window.leaveVocalChannel() : window.leaveCall())
    }
    try {
        // Switching back paints this account at once, and sends its unsent note edits
        // (once the cookies are the other account's, this page sends nothing: noteSync.mjs)
        await Promise.all([saveSnapshot(), saveNotes(), forgetPrivateImages()])
        holdNoteSends()   // from the request on: its answer changes the cookies
        await switchAccount(id, APP)
    } catch (e) {
        holdNoteSends(false)
        console.warn('[accounts] switch failed', e)
        await uiAlert(failureText(e, _t('Impossible de changer de compte, reconnecte-toi à celui-ci.')))
        loadDeviceAccounts()
    }
}
window.switchToAccount = switchToAccount

async function logoutDeviceAccount(id) {
    global.state.deviceAccountMenu = null
    const account = global.state.deviceAccounts?.find(a => a.id == id)
    if (account?.active) return window.logout()   // the next account of the device takes over
    try {
        await logoutAccount(id)
    } catch (e) {
        console.warn('[accounts] logout failed', e)
        await uiAlert(failureText(e, _t('Impossible de déconnecter ce compte, réessaie.')))
    }
    loadDeviceAccounts()
}
window.logoutDeviceAccount = logoutDeviceAccount

function toggleDeviceAccountMenu(id, event) {
    event?.stopPropagation()
    global.state.deviceAccountMenu = global.state.deviceAccountMenu == id ? null : id
    updateElement('global.state.deviceAccounts')
}
window.toggleDeviceAccountMenu = toggleDeviceAccountMenu

// ── Manage accounts dialog ────────────────────────────────────────────────────

function openAccountsMenu() {
    closeFM()
    global.state.deviceAccountMenu = null
    loadDeviceAccounts()
    const menu = document.getElementById('accounts-menu')
    if (menu) {
        showManageAccounts()
        menu.style.display = 'flex'
    } else {
        window.loadTemplate('accounts-menu.html', undefined, 'accounts-menu', false)
    }
}
window.openAccountsMenu = openAccountsMenu

function closeAccountsMenu() {
    const menu = document.getElementById('accounts-menu')
    if (!menu) return
    menu.style.display = 'none'
    showManageAccounts()
}
window.closeAccountsMenu = closeAccountsMenu

function showAccountsStep(step) {
    const steps = document.getElementById('accountsSteps')
    if (!steps) return
    steps.dataset.step = step
    window.gotoStep(step, 'accountsSteps')
}

function showManageAccounts() {
    showAccountsStep(0)
    const form = document.getElementById('add-account-form')
    if (form) {
        form.reset()
        setAddAccountError('')
    }
}
window.showManageAccounts = showManageAccounts

function showAddAccount() {
    showAccountsStep(1)
    // After the slide: focusing earlier scrolls the clipped step into view
    setTimeout(() => document.getElementById('add-account-email')?.focus({preventScroll: true}), 0)
}
window.showAddAccount = showAddAccount

function setAddAccountError(text) {
    const box = document.getElementById('add-account-error')
    if (box) box.textContent = text
}

function togglePasswordField(button) {
    const input = button.parentElement.querySelector('input')
    const show = input.type === 'password'
    input.type = show ? 'text' : 'password'
    button.classList.toggle('on', show)
    button.setAttribute('aria-label', show ? _t('Masquer le mot de passe') : _t('Afficher le mot de passe'))
}
window.togglePasswordField = togglePasswordField

async function submitAddAccount(event) {
    event.preventDefault()
    const form = event.target
    if (!form.reportValidity()) return
    const submit = form.querySelector('.add-account-submit')
    submit.disabled = true
    setAddAccountError('')
    try {
        // Same as the /auth page: an unknown email creates the account (then its verification)
        holdNoteSends()   // from the request on: its answer may change the cookies
        const response = await fetch('/login', {method: 'POST', body: new FormData(form)})
        const text = await response.text()
        if (text === 'ok' || text === 'verif') {
            // Vesta kept this account in the device's keyring: the new one is active
            // (the note edits not sent yet wait for this account in IndexedDB: noteSync.mjs)
            await Promise.all([saveSnapshot(), saveNotes(), forgetPrivateImages()])
            leaveAccount()
            window.location.href = text === 'ok' ? APP : '/verif'
            return
        }
        holdNoteSends(false)
        setAddAccountError(_t(text === 'invalid email or password' ? 'E-mail ou mot de passe invalide.' : text))
    } catch (e) {
        holdNoteSends(false)
        setAddAccountError(_t('La connexion a échoué, réessaie.'))
    }
    submit.disabled = false
}
window.submitAddAccount = submitAddAccount

async function forgotAddAccountPassword() {
    const email = document.getElementById('add-account-email')?.value.trim()
    if (!email) {
        setAddAccountError(_t('Entre ton e-mail pour réinitialiser ton mot de passe.'))
        return
    }
    let text
    try {
        const response = await fetch('/passwordReset?email=' + encodeURIComponent(email), {method: 'POST'})
        text = await response.text()
    } catch (e) {
        setAddAccountError(failureText(e, _t('La connexion a échoué, réessaie.')))
        return
    }
    if (text === 'ok') window.location.href = '/reset?email=' + encodeURIComponent(email)
    else setAddAccountError(_t(text))
}
window.forgotAddAccountPassword = forgotAddAccountPassword
