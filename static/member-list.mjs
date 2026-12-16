/**
 * Member list of a server channel (text, forum, drive, notes), as in Discord: online members
 * grouped under their highest role shown separately (role.hoist), then "Online", then "Offline";
 * a count per group, the custom status under each name.
 *
 * Markup: templates member-list-wrapper / member-list / member-list-group / member-list-item.
 * Desktop: a fixed-width column, open or closed as last chosen (localStorage). Mobile: a drawer
 * over the content, closed when another channel opens.
 */
import global from "./framework/global.mjs";
import {loadUsers} from "./crud.mjs";

const OPEN_KEY = "member_list_open"
const DEFAULT_STATUS_TEXTS = ["Online", "Idle", "Do not Disturb", "Offline"]

function memberListOpen() {
    // Mobile: open in the channel where it was opened, until the user leaves it (the hash names
    // the open channel): forgotten as soon as another one shows, so coming back finds it closed
    if (global.state.isMobile) {
        if (global.state.memberListMobileOpen !== location.hash) global.state.memberListMobileOpen = null
        return global.state.memberListMobileOpen === location.hash
    }
    try { return localStorage.getItem(OPEN_KEY) !== "false" } catch (e) { return true }
}
window.memberListOpen = memberListOpen

function toggleMemberList() {
    const open = !memberListOpen()
    if (global.state.isMobile) global.state.memberListMobileOpen = open ? location.hash : null
    else try { localStorage.setItem(OPEN_KEY, String(open)) } catch (e) { /* private mode */ }
    renderMemberList(true)
    if (open) document.getElementById("member-list-wrapper")?.classList.add("opening")   // the drawer slides in once
}
window.toggleMemberList = toggleMemberList

/** The status the list shows: the user's own detailed one for themselves. */
function memberStatus(uid) {
    return Number(uid) === Number(global.user?.id) ? global.user.status : global.users[uid]?.status
}

/** Online = connected and not invisible (the server sends "spymode" for both). */
function isOnline(uid) {
    const icon = memberStatus(uid)?.icon
    return Boolean(icon) && icon !== "spymode"
}
window.isMemberOnline = isOnline

/** Class of the status dot (style.css .activity): green, orange, RED or spymode (offline). */
function memberStatusIcon(uid) {
    return isOnline(uid) ? ["green", "orange", "RED"].find(c => c === memberStatus(uid).icon) || "green" : "spymode"
}
window.memberStatusIcon = memberStatusIcon

/** The custom status (emoji + text) or null: the default "Online"/"Idle"… texts are not shown. */
function memberCustomStatus(uid) {
    const status = memberStatus(uid)
    if (!status || !isOnline(uid)) return null
    const defaults = DEFAULT_STATUS_TEXTS.flatMap(t => [t, _t(t)])   // statusText() translates in place
    const text = status.text && !defaults.includes(status.text) ? status.text : ""
    const emoji = status.emoji || ""
    return text || emoji ? {text, emoji} : null
}
window.memberCustomStatus = memberCustomStatus

const displayName = uid => global.users[uid]?.display || global.users[uid]?.username || ""

/** The group a member is listed in: "role-<id>" (highest role shown separately), "online" or "offline". */
function memberGroupId(uid, serv = global.state.currentServer) {
    if (!isOnline(uid)) return "offline"
    const roles = serv?.roles || {}
    const top = window.memberRoleIds(uid, serv).find(id => roles[id]?.hoist)
    return top !== undefined ? `role-${Number(top)}` : "online"
}

/**
 * [{id, title, offline, members: [uid]}] for the open channel: a group per role shown
 * separately (online members whose highest such role it is), "Online", "Offline".
 * Empty groups are left out.
 */
function memberListGroups(serv = global.state.currentServer) {
    const roles = serv?.roles || {}
    const byName = (a, b) => displayName(a).localeCompare(displayName(b), undefined, {sensitivity: "base"}) || a - b
    const hoisted = new Map(window.sortedRoles(serv).filter(r => r.hoist).map(r => [Number(r.id), []]))
    const online = [], offline = []
    for (const member of window.channelMemberList(serv)) {
        const uid = Number(member.id)
        const id = memberGroupId(uid, serv)
        if (id === "offline") offline.push(uid)
        else if (id === "online") online.push(uid)
        else hoisted.get(Number(id.slice(5))).push(uid)
    }
    const groups = [...hoisted].map(([id, members]) => ({id: `role-${id}`, title: roles[id].name, members}))
    groups.push({id: "online", title: _t("Online"), members: online})
    groups.push({id: "offline", title: _t("Offline"), members: offline, offline: true})
    return groups.filter(g => g.members.length).map(g => ({...g, members: g.members.sort(byName)}))
}
window.memberListGroups = memberListGroups

let pending = null

/**
 * Repaint the open channel's member list (statuses, roles, members changed). Batched to one
 * paint per frame; `now` skips the batching (a click on the toggle).
 */
function renderMemberList(now = false) {
    if (pending) cancelAnimationFrame(pending)
    pending = null
    if (!now) {
        pending = requestAnimationFrame(() => { pending = null; renderMemberList(true) })
        return
    }
    const wrapper = document.getElementById("member-list-wrapper")
    if (!wrapper || !global.state.currentServer) return
    const scroll = document.getElementById("member-list")?.scrollTop || 0
    wrapper.outerHTML = window.includeTemplate("member-list-wrapper")
    const list = document.getElementById("member-list")
    if (list) list.scrollTop = scroll
    for (const toggle of document.querySelectorAll(".member-list-toggle")) {
        toggle.classList.toggle("active", memberListOpen())
    }
}
window.renderMemberList = renderMemberList

/**
 * A status changed (WS update_status): only that member's row is repainted while they stay in
 * the same group (dot, custom status); the whole list when they move (online ↔ offline).
 */
function onMemberStatus(uid) {
    if (!global.state.isServer || !global.state.currentServer?.members?.[uid]) return
    const row = document.querySelector(`#member-list .member[data-uid="${Number(uid)}"]`)
    if (!row) return   // list closed, or a member who can't see this channel
    if (pending || row.closest(".member-group")?.dataset.group !== memberGroupId(Number(uid))) return renderMemberList()
    row.outerHTML = window.fillWith("member-list-item", [Number(uid)])
}
window.onMemberStatus = onMemberStatus

/** WS server_member_added (routes/discovery.py): someone joined a server this user has loaded. */
function addServerMember(serverId, uid) {
    const serv = global.servers?.[serverId]
    if (!serv?.members || serv.members[uid]) return
    loadUsers([uid])   // and follows their status
    serv.members[uid] = {id: Number(uid), roles: []}
    const current = global.state.currentServer
    if (current && current !== serv && Number(current.id) === Number(serverId)) current.members[uid] = serv.members[uid]
    if (Number(current?.id) === Number(serverId)) renderMemberList()
}
window.addServerMember = addServerMember
