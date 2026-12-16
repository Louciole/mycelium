// Server rail (left column): its order and its folders, per account (routes/server_folders.py).
// Same model as the channel sidebar (drag.mjs): `place` floats, one list per container — the
// top level (folders + servers outside one) and each folder. global.servers keeps its servers
// (rail_place, rail_folder), global.serverFolders its folders; railOrder() is what #servers
// shows. The drag is rail-drag.mjs; this module holds the order, the folder actions, the
// folder's right-click menu (templates/server-folder-menu.html) and its settings
// (templates/server-folder-settings.html).

import global from "./framework/global.mjs"
import {setElement, updateElement} from "./framework/vesta.mjs"
import {xhr} from "./framework/templating.mjs"
import {computePlace, normalizeIfNeeded} from "./drag.mjs"

const byPlace = (a, b) => (a.place - b.place) || (a.id - b.id)

// The folder settings' presets (Discord's), two rows; no colour (null) = the accent
export const FOLDER_COLORS = ["#1abc9c", "#2ecc71", "#3498db", "#9b59b6", "#e91e63", "#f1c40f", "#e67e22", "#e74c3c", "#95a5a6", "#607d8b",
    "#11806a", "#1f8b4c", "#206694", "#71368a", "#ad1457", "#c27c0e", "#a84300", "#992d22", "#979c9f", "#546e7a"]
window.FOLDER_COLORS = FOLDER_COLORS

/** The requests of the rail carry this tab's socket: the account's other tabs get the change. */
export const clientParam = () => `&client_id=${global.state.clientID ?? ""}`

/** The servers of folder `id`, in their order. */
export function folderServers(id) {
    return Object.values(global.servers || {})
        .filter(s => s?.rail_folder === Number(id))
        .sort((a, b) => (a.rail_place - b.rail_place) || (a.id - b.id))
}
window.folderServers = folderServers

/**
 * The top level of the rail, in order: {kind: "server", id, place, server} and
 * {kind: "folder", id, place, folder, servers}. A folder holds two servers or more: one left
 * alone (a server left, was kicked…) takes the folder's place, as the DB does
 * (trigger rail_dissolve_small_folder).
 */
export function railOrder() {
    // A repaint replaces the icons a drag holds: it stops (rail-drag.mjs)
    if (global.state.railDragging) window.cancelRailDrag?.()
    const folders = global.serverFolders || {}
    const members = {}
    const top = []
    for (const s of Object.values(global.servers || {})) {
        if (!s?.id) continue
        if (s.rail_folder != null && folders[s.rail_folder]) (members[s.rail_folder] ||= []).push(s)
        else top.push({kind: "server", id: s.id, place: s.rail_place ?? 0, server: s})
    }
    for (const folder of Object.values(folders)) {
        const servers = (members[folder.id] || []).sort((a, b) => (a.rail_place - b.rail_place) || (a.id - b.id))
        if (servers.length >= 2) {
            top.push({kind: "folder", id: folder.id, place: folder.place, folder, servers})
        } else {
            for (const s of servers) {
                s.rail_folder = null
                s.rail_place = folder.place
                top.push({kind: "server", id: s.id, place: s.rail_place, server: s})
            }
        }
    }
    // A repaint replaces the icons: the selected one (navigation's currentTab) is the new one
    queueMicrotask(() => {
        const tab = global.state.currentTab
        if (tab && !tab.isConnected && tab.id) global.state.currentTab = document.getElementById(tab.id) || tab
    })
    return top.sort(byPlace)
}
window.railOrder = railOrder

export const renderRail = () => updateElement("global.servers")

/** The rail as the server has it (routes/server_folders.py _rail): at load, and when another
 *  tab of the account changed it. Only the rail's fields of the servers change. */
export function applyRail({folders, servers}) {
    global.serverFolders = Object.fromEntries(folders.map(f => [f.id, f]))
    for (const {id, place, folder} of servers) {
        const server = global.servers?.[id]
        if (server) Object.assign(server, {rail_place: place, rail_folder: folder})
    }
    renderRail()
}
window.onServerRailChanged = applyRail

// ── What the templates ask ───────────────────────────────────────────────────

/** "selected" for the icon of the server shown (repaints keep it). */
window.railSelected = (id) => global.state.isServer && global.state.currentServer?.id === Number(id) ? "selected" : ""

window.folderHasUnread = (id) => folderServers(id).some(s => (global.user?.server_unread?.[String(s.id)] || 0) > 0)
window.folderMentions = (id) => folderServers(id).reduce((n, s) => n + (global.user?.server_mention_counts?.[String(s.id)] || 0), 0)
/** Its name, else its servers' (as on Discord). */
window.folderLabel = (id) => global.serverFolders?.[id]?.name || folderServers(id).map(s => s.name).join(", ")

// ── Folder actions ───────────────────────────────────────────────────────────

function editFolder(id, field, value) {
    xhr(`edit_server_folder?folder_id=${id}&field=${field}&value=${encodeURIComponent(value ?? "")}${clientParam()}`, undefined, "POST")
}

/** A click on a folder opens or closes it (kept for the account, every device). */
window.toggleServerFolder = (event, id) => {
    event?.stopPropagation()
    const folder = global.serverFolders?.[id]
    if (!folder) return
    folder.open = !folder.open
    renderRail()
    if (event?.type === "keydown") document.getElementById("server-folder-" + id)?.focus()   // the repaint replaced it
    editFolder(id, "open", folder.open)
}

/** Its servers' unread channels and mentions are read (routes/server_folders.py). */
window.markServerFolderRead = (id) => {
    const servers = folderServers(id).map(s => String(s.id))
    xhr(`mark_server_folder_read?folder_id=${id}`, function () {
        if (this.status !== 200) return
        const {channels} = JSON.parse(this.responseText)
        if (global.user?.channel_unreads) global.user.channel_unreads = global.user.channel_unreads.filter(u => !channels.includes(u.channel))
        for (const channel of channels) document.getElementById("channel-conv-" + channel)?.classList.remove("unread")
        const unread = {...(global.user?.server_unread || {})}, mentions = {...(global.user?.server_mention_counts || {})}
        for (const sid of servers) { delete unread[sid]; delete mentions[sid] }
        setElement("global.user.server_unread", unread)
        setElement("global.user.server_mention_counts", mentions)
    }, "POST")
}

window.closeAllServerFolders = () => {
    for (const {folder} of railOrder().filter(e => e.kind === "folder")) {
        if (!folder.open) continue
        folder.open = false
        editFolder(folder.id, "open", false)
    }
    renderRail()
}

/** Where "Déplacer vers…" can take the folder at the top level of the rail. */
const MOVES = {up: (i) => i - 1, down: (i) => i + 1, top: () => 0, bottom: (i, n) => n - 1}
window.canMoveServerFolder = (id, where) => {
    const entries = railOrder()
    const i = entries.findIndex(e => e.kind === "folder" && e.id === Number(id))
    const j = MOVES[where](i, entries.length)
    return i !== -1 && j !== i && j >= 0 && j < entries.length
}

/** One write, like a drop (rail-drag.mjs): the midpoint of its new neighbours. */
window.moveServerFolder = (id, where) => {
    if (!canMoveServerFolder(id, where)) return
    const entries = railOrder()
    const i = entries.findIndex(e => e.kind === "folder" && e.id === Number(id))
    const j = MOVES[where](i, entries.length)
    const [entry] = entries.splice(i, 1)
    entries.splice(j, 0, entry)
    const save = (e, place) => {
        e.place = place
        if (e.kind === "folder") {
            global.serverFolders[e.id].place = place
            editFolder(e.id, "place", place)
        } else {
            global.servers[e.id].rail_place = place
            xhr(`move_server?server_id=${e.id}&place=${place}&folder=${clientParam()}`, undefined, "POST")
        }
    }
    const place = computePlace(entries[j - 1]?.place ?? null, entries[j + 1]?.place ?? null)
    entry.place = place
    if (!normalizeIfNeeded(entries, "place", save)) save(entry, place)
    renderRail()
}

// ── The folder's menu: global.state.folderMenu = {id, x, y, sub: {x, y} | null, panel} ──
// (templates/server-folder-menu.html; the same look and behaviour as channel-menu.mjs)

window.folderMenuHtml = () => global.state.folderMenu ? fillWith("server-folder-menu", [global.state.folderMenu]) : ""

const MARGIN = 8
const fit = (pos, size, max) => pos + size > max - MARGIN ? Math.max(MARGIN, max - size - MARGIN) : pos

function closeFolderMenu(event) {
    event?.stopPropagation()
    if (global.state.folderMenu) setElement("global.state.folderMenu", null)
}
window.closeFolderMenu = closeFolderMenu

/** Repaint, then pull the menu and its submenu back inside the viewport. */
function renderFolderMenu() {
    const menu = global.state.folderMenu
    setElement("global.state.folderMenu", menu)
    const main = document.getElementById("folder-menu")?.getBoundingClientRect()
    if (!menu || !main) return
    let moved = false
    const x = fit(menu.x, main.width, window.innerWidth), y = fit(menu.y, main.height, window.innerHeight)
    if (x !== menu.x || y !== menu.y) { Object.assign(menu, {x, y}); moved = true }
    const sub = document.getElementById("folder-submenu")?.getBoundingClientRect()
    if (menu.sub && sub) {
        const right = x + main.width + 4
        const subX = right + sub.width > window.innerWidth - MARGIN ? Math.max(MARGIN, x - sub.width - 4) : right
        const subY = fit(menu.sub.y, sub.height, window.innerHeight)
        if (subX !== menu.sub.x || subY !== menu.sub.y) { Object.assign(menu.sub, {x: subX, y: subY}); moved = true }
    }
    if (moved) setElement("global.state.folderMenu", menu)
}

/** Right-click on a folder (a long press on a phone: rail-drag.mjs). */
export function openFolderMenu(event, id, x = event.clientX, y = event.clientY) {
    event?.preventDefault?.()
    event?.stopPropagation?.()
    window.closeChannelMenu?.()
    const rect = document.getElementById("server-folder-" + id)?.getBoundingClientRect()
    if (!x && !y && rect) { x = rect.right; y = rect.top }   // the context menu key
    global.state.folderMenu = {id, x, y, sub: null, panel: false}
    renderFolderMenu()
}
window.openFolderMenu = openFolderMenu

/** "Déplacer vers…": flies out on desktop, replaces the menu on a phone. */
window.openFolderSubmenu = (event) => {
    const menu = global.state.folderMenu
    if (!menu || menu.sub || menu.panel) return
    if (global.state.isMobile) menu.panel = true
    else menu.sub = {x: document.getElementById("folder-menu").getBoundingClientRect().right + 4,
        y: event.currentTarget.getBoundingClientRect().top - 6}
    renderFolderMenu()
}
window.closeFolderSubmenu = (event) => {
    event?.stopPropagation()
    const menu = global.state.folderMenu
    if (!menu || (!menu.sub && !menu.panel)) return
    menu.sub = null
    menu.panel = false
    renderFolderMenu()
}
window.hoverFolderMenu = (event, sub) => {
    if (global.state.isMobile) return
    if (sub) openFolderSubmenu(event)
    else closeFolderSubmenu()
}

// ── Folder settings: global.state.folderSettings = {id, name, color} (a draft) ──
// (templates/server-folder-settings.html) Saved with "Terminé".

window.folderSettingsHtml = () => global.state.folderSettings ? fillWith("server-folder-settings", [global.state.folderSettings]) : ""

window.openFolderSettings = (id) => {
    const folder = global.serverFolders?.[id]
    if (!folder) return
    setElement("global.state.folderSettings", {id: folder.id, name: folder.name || "", color: folder.color || null})
    document.getElementById("folder-settings-name")?.focus()
}

window.closeFolderSettings = () => {
    if (global.state.folderSettings) setElement("global.state.folderSettings", null)
}

window.setFolderDraftName = (value) => {
    if (global.state.folderSettings) global.state.folderSettings.name = value
}

/** A colour is shown at once; the name typed is kept (the draft holds it). */
window.pickFolderColor = (color) => {
    const draft = global.state.folderSettings
    if (!draft) return
    draft.color = color || null
    setElement("global.state.folderSettings", draft)
}

/** The draft's colour, when it isn't one of the presets (the "custom" square). */
window.folderCustomColor = (color) => color && !FOLDER_COLORS.includes(color.toLowerCase()) ? color : null

window.saveFolderSettings = () => {
    const draft = global.state.folderSettings
    const folder = draft && global.serverFolders?.[draft.id]
    closeFolderSettings()
    if (!folder) return
    const name = draft.name.trim() || null
    if (name !== (folder.name || null)) {
        folder.name = name
        editFolder(folder.id, "name", name)
    }
    if (draft.color !== (folder.color || null)) {
        folder.color = draft.color
        editFolder(folder.id, "color", draft.color)
    }
    renderRail()
}

if (!window._myceliumFolderMenu) {
    window._myceliumFolderMenu = true
    const outside = (event) => global.state.folderMenu && !event.target?.closest?.("#folder-menu, #folder-submenu")
    document.addEventListener("click", (event) => { if (outside(event)) closeFolderMenu() })
    document.addEventListener("contextmenu", (event) => { if (outside(event)) closeFolderMenu() })
    document.addEventListener("scroll", (event) => { if (outside(event)) closeFolderMenu() }, true)
    document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return
        closeFolderMenu()
        closeFolderSettings()
    })
    window.addEventListener("resize", () => closeFolderMenu())
}
