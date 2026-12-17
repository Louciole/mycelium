// Browser notifications (Web Push, sent by webpush.py, shown by sw.js) and the installed app (PWA):
// this browser's subscription, the Settings › Notifications tab, the toast offering to turn them on.
//
// A browser notifies one account, the active one: it registers its subscription at every boot
// (the server moves the endpoint to whoever registers it last), and unregisters it at logout.
// The phones keep FCM (capacitor-bridge.mjs): none of this runs in the native app.
import global from "./framework/global.mjs"
import {pageAccount} from "./framework/account.mjs"
import {isNative} from "./capacitor-bridge.mjs"
import {handleHashRoute} from "./navigation.mjs"
// A namespace import: a /config cached by the service worker from before VAPID_PUBLIC_KEY still loads
import * as config from '/config'

const OFF = 'webpush-off'   // the user turned them off here (a page can't take a permission back)
const OFFERED = 'webpush-offered'   // the toast offering them was closed: not shown again

// This page's subscription: registered (the server pushes to this browser), or why not
let subscribed = false
let subscribeFailed = false

export function webPushSupported() {
    return !isNative && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
        && !!config.VAPID_PUBLIC_KEY
}

/** 'unsupported' | 'denied' (blocked in the browser) | 'on' | 'off' */
export function webPushState() {
    if (!webPushSupported()) return 'unsupported'
    if (Notification.permission === 'denied') return 'denied'
    return Notification.permission === 'granted' && !localStorage.getItem(OFF) ? 'on' : 'off'
}
window.webPushState = webPushState

/** Turned on, but this page couldn't subscribe (the browser's push service, the network…). */
window.webPushFailed = () => subscribeFailed && webPushState() === 'on'

/** Called once the app is up (main.mjs postWS). */
export function startWebPush() {
    if (!webPushSupported()) return
    appReady = true
    if (pendingRoute) openRoute(pendingRoute)
    if (webPushState() === 'on') subscribe().catch((e) => console.warn('[webpush] subscribe failed', e))
    // Turned off here, but a subscription is left (an unsubscribe that didn't finish): it goes
    else if (Notification.permission === 'granted') unsubscribe().catch((e) => console.warn('[webpush]', e))
    // Never asked in this browser: offered once (the browser asks only on a click: the toast's)
    else if (Notification.permission === 'default' && !localStorage.getItem(OFFERED)) {
        document.body.insertAdjacentHTML('beforeend', getTemplate('notif-toast'))
    }
}

/** Does this browser show the notifications itself while the app's window has no focus? (sw.js
 *  shows them unless /channels has the focus.) Then the app doesn't ring too (conv-notifs.mjs):
 *  only once this page knows the server pushes to it. */
export function osNotifies() {
    return subscribed && webPushState() === 'on' && !document.hasFocus()
}

window.acceptNotifToast = async () => {
    document.getElementById('notif-toast')?.remove()
    localStorage.setItem(OFFERED, '1')
    await setWebPush(true)
}
window.dismissNotifToast = () => {
    document.getElementById('notif-toast')?.remove()
    localStorage.setItem(OFFERED, '1')
}

// The service worker: main.html registers it, except on localhost (the dev edit-reload loop),
// where turning notifications on is what registers it.
async function registration() {
    const reg = await navigator.serviceWorker.getRegistration('/')
        || await navigator.serviceWorker.register('/sw', {scope: '/'})
    await navigator.serviceWorker.ready
    return reg
}

/** This browser's subscription, made with the server's current key, registered for this account. */
async function subscribe() {
    const reg = await registration()
    const key = decodeKey(config.VAPID_PUBLIC_KEY)
    let subscription = await reg.pushManager.getSubscription()
    // Made with another key (the server's was replaced): the push services would refuse our pushes
    if (subscription && !sameKey(subscription.options?.applicationServerKey, key)) {
        await subscription.unsubscribe()
        subscription = null
    }
    try {
        subscription ??= await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: key})
        const {endpoint, keys} = subscription.toJSON()
        await post('register_web_push', {endpoint, p256dh: keys.p256dh, auth: keys.auth})
    } catch (e) {
        subscribed = false
        subscribeFailed = true
        refreshSettings()
        throw e
    }
    subscribed = true
    subscribeFailed = false
    refreshSettings()
}

/** Settings › Notifications switch. Turning on asks the browser's permission (this click). */
export async function setWebPush(on) {
    try {
        if (on) {
            localStorage.removeItem(OFF)
            if (await Notification.requestPermission() === 'granted') await subscribe()
        } else {
            localStorage.setItem(OFF, '1')
            await unsubscribe()
        }
    } catch (e) {
        // No subscription (the browser's push service refused, offline…): the tab says so
        // (webPushFailed), the next start tries again
        console.warn('[webpush]', e)
    }
    refreshSettings()
}
window.setWebPush = setWebPush

/** The browser's subscription goes first (no network needed: the push service then answers the
 *  server 410, which forgets it), the server is told right away when it can be. */
async function unsubscribe() {
    subscribed = false
    subscribeFailed = false
    const reg = await navigator.serviceWorker.getRegistration('/')
    const subscription = await reg?.pushManager.getSubscription()
    if (!subscription) return
    const {endpoint} = subscription
    await subscription.unsubscribe()
    await post('unregister_web_push', {endpoint}).catch((e) => console.warn('[webpush]', e))
}

/** Logging out: this browser stops getting the account's notifications (accounts.mjs). The
 *  subscription stays: the account that takes over registers it at its boot. */
export async function webPushLogout() {
    if (!webPushSupported()) return
    const reg = await navigator.serviceWorker.getRegistration('/')
    const subscription = await reg?.pushManager.getSubscription()
    if (subscription) await post('unregister_web_push', {endpoint: subscription.endpoint})
}

/** A place was read (here, or on another device: "conv_read"): its notification goes. */
export function closePlaceNotifications(convId) {
    return closeNotifications(`conv-${convId}`)
}

/** A call ended (WS call_ended): its "incoming call" notification goes. */
export function closeCallNotifications(callId) {
    return closeNotifications(`call-${callId}`)
}
window.closeCallNotifications = closeCallNotifications

async function closeNotifications(tag) {
    if (!webPushSupported()) return
    try {
        const reg = await navigator.serviceWorker.getRegistration('/')
        for (const notification of await reg?.getNotifications({tag}) ?? []) notification.close()
    } catch (e) {
        console.warn('[webpush] closing notifications failed', e)
    }
}

// A notification clicked while the app was open (sw.js openPlace): its place, as a back/forward.
// Listened to from the start: a click during the app's boot opens the place once it's up.
let appReady = false
let pendingRoute = null
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', onWorkerMessage)

function onWorkerMessage(event) {
    const {type, route, account} = event.data || {}
    if (type !== 'open-notification' || !route) return
    if (account && String(account) !== String(pageAccount)) return   // another account's, from before a switch
    if (appReady) openRoute(route)
    else pendingRoute = route
}

function openRoute(route) {
    pendingRoute = null
    handleHashRoute(route)
    window.pushRoute?.(route)   // handleHashRoute never pushes
}

// ─── Installed app ────────────────────────────────────────────────────────────

// Chrome/Edge offer the install through this event: kept for the Settings button
let installPrompt = null
window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault()
    installPrompt = event
    refreshSettings()
})
window.addEventListener('appinstalled', () => {
    installPrompt = null
    refreshSettings()
})

/** 'installed' (running as the app) | 'available' | 'unavailable' (the browser offers none) */
export function installState() {
    if (matchMedia('(display-mode: standalone)').matches) return 'installed'
    return installPrompt ? 'available' : 'unavailable'
}
window.installState = installState

window.installApp = async () => {
    if (!installPrompt) return
    await installPrompt.prompt()
    installPrompt = null
    refreshSettings()
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function refreshSettings() {
    const tab = document.getElementById('notifications-settings')
    if (tab) tab.outerHTML = getTemplate('notifications-settings')
}

function post(endpoint, body) {
    return fetch('/' + endpoint, {
        method: 'POST', credentials: 'include',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
    }).then((res) => { if (!res.ok) throw new Error(`${endpoint}: ${res.status}`) })
}

function decodeKey(base64url) {
    const raw = atob(base64url.replaceAll('-', '+').replaceAll('_', '/'))
    return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

function sameKey(buffer, key) {
    if (!buffer) return false
    const bytes = new Uint8Array(buffer)
    return bytes.length === key.length && bytes.every((b, i) => b === key[i])
}
