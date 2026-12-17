// In-app notifications and the first column's DM/group bubbles (global.user.notifs), read marks.
import global from "./framework/global.mjs"
import {setElement} from "./framework/vesta.mjs"
import {xhr, escapeHTML} from "./framework/templating.mjs"
import {isNative, pushActive} from "./capacitor-bridge.mjs"
import {getConvName, getSlug, notMe} from "./main.mjs"
import {closePlaceNotifications, osNotifies} from "./webpush.mjs"

// pushed: the server also sends this one as a push (a DM message): see playNotifSound
export function displayNotif(notif, pushed = true){
    // First-column notif bubbles are exclusively for DMs/group convs. A notif whose
    // "place" isn't a known conversation (e.g. a server channel that slipped through,
    // or a conv not yet loaded) must not render — it would produce a broken bubble
    // with no avatar/name. Channel messages are surfaced via the server badge instead.
    if (notif.content.place && !global.convs?.[notif.content.place]) {
        return
    }
    playNotifSound(pushed)
    if(notif.content.place){
        bumpConvNotif(notif.content.place)
    }else{
        for(let bubble of document.getElementsByClassName("notifIndicator")){
            bubble.style.display="flex"
        }
    }
}

// The in-app ping, unless in "do not disturb" — or, for what the server pushes (`pushed`: DM
// messages, mentions…), the app is in the phone's background, or out of focus on a computer with
// the browser's notifications on: the push's own notification rings (once is enough).
export function playNotifSound(pushed = true){
    if (global.user?.status?.mode === 2) return
    if (pushed && isNative && document.visibilityState === 'hidden' && pushActive()) return
    if (pushed && osNotifies()) return
    new Audio('static/sounds/notification.mp3').play().catch(() => {})
}

// Is the open place (global.state.activeConv) in front of the user? Not when the tab is
// hidden, nor on a phone back on the list pane (the conv stays "active" there).
export function placeOnScreen(){
    if (document.visibilityState !== 'visible') return false
    return !global.state.isMobile || document.body.dataset.pane !== 'selectors'
}
window.placeOnScreen = placeOnScreen

// First-column bubbles: one per DM/group conv with unread messages, in
// global.user.notifs ({conversation, number}). Seeded at boot from offline_notifs
// (get_user_info), bumped live like the server does (notifyConvMessage), cleared by
// markConvRead here or a "conv_read" notif from another of our tabs/devices.
function bumpConvNotif(convId){
    if (!global.user.notifs) global.user.notifs = []
    const entry = global.user.notifs.find(n => n.conversation == convId)
    if (entry) entry.number = (entry.number || 0) + 1
    else global.user.notifs.unshift({conversation: Number(convId), number: 1})
    setElement('global.user.notifs', global.user.notifs)
    document.getElementById('conv' + convId)?.classList.add('unread')   // the DM list's row
}

export function clearConvNotif(convId){
    document.getElementById('conv' + convId)?.classList.remove('unread')
    closePlaceNotifications(convId)   // and its browser notification, if one is shown
    if (!global.user?.notifs?.some(n => n.conversation == convId)) return false
    setElement('global.user.notifs', global.user.notifs.filter(n => n.conversation != convId))
    return true
}
window.clearConvNotif = clearConvNotif

// Reading a conv: drop its bubble now, and its offline_notifs row (debounced: a busy
// open conv doesn't fire a request per message). `force`: ask the server even without
// a local bubble — a message read live still bumped the row server-side.
const _convReadTimers = {}
export function markConvRead(convId, force = false){
    if (!convId || global.state.offline) return
    if (!clearConvNotif(convId) && !force) return
    clearTimeout(_convReadTimers[convId])
    _convReadTimers[convId] = setTimeout(() => {
        xhr(`mark_conv_read?conv_id=${convId}&client_id=${global.state.clientID ?? ''}`, () => {}, "POST")
    }, 600)
}
window.markConvRead = markConvRead

// Face of a conv bubble: the other member's avatar in a DM (or a group of two), else
// the group's picture, else its initials — same rule as conversation_element.html.
function convBubbleFace(convId){
    const conv = global.convs?.[convId]
    if (!conv?.members) return ''
    const others = conv.members.filter(id => id != global.user.id).length
    const pfp = (conv.private || others <= 1) ? global.users[notMe(conv.members, true)]?.pfp : conv.pfp
    if (pfp) return `<img src="${escapeHTML(attachmentUrl(pfp))}" alt="">`
    getConvName(conv)   // fills conv.name for unnamed groups
    return escapeHTML(getSlug(conv.name || '?'))
}
window.convBubbleFace = convBubbleFace

function convBubbleName(convId){
    const conv = global.convs?.[convId]
    return conv?.members ? getConvName(conv) : ''
}
window.convBubbleName = convBubbleName
