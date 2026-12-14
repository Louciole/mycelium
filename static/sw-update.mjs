// Updates of the app's code (the service worker, sw.js). A new version installs in the background and
// WAITS: it never replaces the code of a page in use by itself. A toast (templates/update-toast.html)
// says it's there; a click on it has the worker take over, and the page reloads on the new version.
// Its cross closes it: the version stays waiting, and takes over at the next start of the app.
//
// The other tabs of the app lose their cached code at that moment (the worker's activation deletes it):
// a hidden one reloads right away, unless it's in a call; a visible one, or one in a call, shows the
// toast in its "reload" form instead — the user reloads it when it suits them.
//
// The service worker is registered in main.html (on load, not on localhost): without one, nothing here runs.

import global from "/static/framework/global.mjs"

const CHECK_EVERY = 60 * 60 * 1000   // a tab left open for days still hears of a deploy (the browser
                                     // itself checks only on navigations)
let registration = null
let applying = false                 // this tab asked for the update: it reloads as soon as it's applied

export function initUpdates() {
    const sw = navigator.serviceWorker
    if (!sw) return
    // A page's first install takes it over (clients.claim, sw.js): that's not an update, no reload.
    let controlled = !!sw.controller
    sw.addEventListener('controllerchange', () => {
        if (!controlled) { controlled = true; return }
        if (applying) return location.reload()
        if (document.visibilityState === 'hidden' && !inCall()) return location.reload()
        showToast('reload')
    })
    sw.ready.then((reg) => {
        registration = reg
        if (reg.waiting && sw.controller) showToast('install')
        // The browser looks for an update at every page load: one may be installing already (its
        // updatefound has fired before this page got here), or start later (hourly check below).
        watch(reg.installing)
        reg.addEventListener('updatefound', () => watch(reg.installing))
        setInterval(() => reg.update().catch(() => {}), CHECK_EVERY)
    })
}

// The server runs another release than this page (its websocket's hello said so): ask for the new worker now
export function checkForUpdate() {
    registration?.update().catch(() => {})
}

function watch(worker) {
    worker?.addEventListener('statechange', () => {
        // installed with a controller in place: a new version, waiting (without one: the first install)
        if (worker.state === 'installed' && navigator.serviceWorker.controller) showToast('install')
    })
}

function inCall() {
    const calls = global.state.callManager
    return !!calls?.currentCall && ['active', 'calling'].includes(calls.callState)
}

function showToast(step) {
    global.state.updateStep = step
    document.getElementById('update-toast')?.remove()
    document.body.insertAdjacentHTML('beforeend', getTemplate('update-toast'))
}

// Closed: until the next version found, or the next start (the waiting one is offered again then)
window.dismissUpdate = () => document.getElementById('update-toast')?.remove()

window.applyUpdate = async () => {
    // Both reload this page: a call in it would end
    if (inCall() && !await uiConfirm(_t("Recharger la page va couper l'appel en cours."), {
        title: _t("Installer la nouvelle version ?"), confirmLabel: _t("Installer"), danger: true,
    })) return
    const waiting = registration?.waiting
    // Nothing waiting: another tab applied it already (this one shows "reload") — just reload.
    if (!waiting || global.state.updateStep === 'reload') return location.reload()
    applying = true
    document.getElementById('update-toast')?.classList.add('applying')
    waiting.postMessage('SKIP_WAITING')
}
