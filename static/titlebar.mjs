// The installed app's title bar (templates/titlebar.html), Discord-style: when the user hides the
// window's own (Chrome/Edge "Hide title bar", manifest display_override: window-controls-overlay),
// the app draws a thin bar in its place — back/forward, the current place in the middle, the
// window's buttons on the right (drawn by the browser). CSS shows it only in that mode.
import global from "./framework/global.mjs"
import {escapeHTML} from "./framework/templating.mjs"
import {getConvName} from "./main.mjs"

export function initTitlebar() {
    document.body.insertAdjacentHTML('afterbegin', getTemplate('titlebar'))
    window.addEventListener('popstate', refreshTitlebar)
    refreshTitlebar()
}

/** The bar again: the route changed (pushRoute / replaceRoute / back, forward). */
export function refreshTitlebar() {
    const bar = document.getElementById('titlebar')
    if (bar) bar.outerHTML = getTemplate('titlebar')
}
window.refreshTitlebar = refreshTitlebar

/** Back (-1) / forward (1) stays in the app: the history entry there is one of its routes, not the
 *  page before it (the login page, the home page). Without the Navigation API (Firefox, Safari):
 *  the browser's canGoBack can't be read, both stay on. */
function titlebarCanGo(step) {
    const nav = window.navigation
    if (!nav?.currentEntry) return true
    const entry = nav.entries()[nav.currentEntry.index + step]
    return !!entry && new URL(entry.url).pathname === '/channels'
}
window.titlebarCanGo = titlebarCanGo

/** The place the route shows: a server (its picture and name), a DM or group, the friends, discover. */
function titlebarPlace() {
    const hash = decodeURIComponent(location.hash.slice(1))
    if (hash === 'discover') return `<span>${_t("Découvrir")}</span>`
    if (hash.startsWith('@me/')) {
        const conv = global.convs?.[hash.split('/')[1]]
        return conv ? `<span>${getConvName(conv)}</span>` : ''
    }
    if (!hash || hash === '@me') return `<span>${_t("Amis")}</span>`
    const server = global.servers?.[hash.split('/')[0]]
    if (!server) return ''
    const face = server.pfp ? `<img src="${escapeHTML(attachmentUrl(server.pfp))}" alt="">` : ''
    return `${face}<span>${escapeHTML(server.name)}</span>`
}
window.titlebarPlace = titlebarPlace
