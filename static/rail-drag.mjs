// Drag & drop of the server rail (servers and folders), with pointer events: mouse, touch, pen.
//
// Mouse: a drag starts once the pointer moved 5 px. Touch: after a long press (350 ms) without
// moving, so a swipe still scrolls the rail and a tap still opens a server; a long press on a
// folder released without moving opens its menu. While dragging (as on Discord):
//   - the dragged icon follows the pointer, its own slot stays in the rail, empty;
//   - a green line (templates/rail-drop-line.html) shows where it lands: the top / bottom quarter
//     of an icon is before / after it, inside an open folder before / after its servers;
//   - over the middle of a server at the top level, that server is highlighted: dropping makes a
//     folder of the two; over the middle of a folder, the server goes at the end of it.
// A folder only moves at the top level (no folder in a folder). Nothing in the rail moves until
// the drop: the targets are read from a layout that doesn't change, once per frame.
// One request per drop, like the channel sidebar (drag.mjs): the dragged item takes the
// midpoint of its new neighbours; a list is renumbered only when places get too close.

import global from "./framework/global.mjs"
import {xhr} from "./framework/templating.mjs"
import {computePlace, normalizeIfNeeded} from "./drag.mjs"
import {renderRail, folderServers, clientParam, openFolderMenu} from "./rail.mjs"

const MOUSE_SLOP = 5
const TOUCH_SLOP = 8
const LONG_PRESS = 350
const EDGE = 0.25          // the top / bottom quarter of an icon: before / after it

let press = null   // pointer down on an icon, not dragging yet: {pointerId, x, y, item, source, kind, id, touch, timer}
let drag = null    // see startDrag
let swallowClick = false

const rail = () => document.getElementById("servers")

/** The element of a list: a server's .container, a folder's whole .rail-folder. */
const blockOf = (source) => source.dataset.rail === "folder" ? source.closest(".rail-folder") : source
const isRailBlock = (el) => !!el?.matches?.(".rail-folder, .container[data-rail='server']")
const blocks = (list) => [...list.children].filter(isRailBlock)

/** {kind, id, place} of a rail block. */
function entryOf(el) {
    if (el.classList.contains("rail-folder")) {
        const id = Number(el.dataset.folderId)
        const folder = global.serverFolders?.[id]
        return folder ? {kind: "folder", id, place: folder.place} : null
    }
    const server = global.servers?.[el.dataset.id]
    return server ? {kind: "server", id: server.id, place: server.rail_place} : null
}

// ── Press ────────────────────────────────────────────────────────────────────

/** pointerdown on a rail icon (server-icon.html, server-folder.html). */
function railPointerDown(event) {
    if (event.button !== 0 || press || drag) return
    const source = event.currentTarget.closest("[data-rail]")
    if (!source) return
    press = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, item: event.currentTarget, source,
        kind: source.dataset.rail, id: Number(source.dataset.id), touch: event.pointerType !== "mouse"}
    if (press.touch) press.timer = setTimeout(() => press && startDrag(press.x, press.y), LONG_PRESS)
}
window.railPointerDown = railPointerDown

function endPress() {
    if (press?.timer) clearTimeout(press.timer)
    press = null
}

function onPointerMove(event) {
    if (drag) {
        if (event.pointerId !== drag.pointerId) return
        event.preventDefault()
        drag.x = event.clientX
        drag.y = event.clientY
        drag.moved ||= Math.hypot(drag.x - drag.startX, drag.y - drag.startY) > TOUCH_SLOP
        moveGhost()
        if (!drag.frame) drag.frame = requestAnimationFrame(frame)
        return
    }
    if (!press || event.pointerId !== press.pointerId) return
    const distance = Math.hypot(event.clientX - press.x, event.clientY - press.y)
    if (press.touch) {
        if (distance > TOUCH_SLOP) endPress()   // a scroll or a swipe, not a long press
    } else if (distance > MOUSE_SLOP) {
        startDrag(event.clientX, event.clientY)
    }
}

function frame() {
    if (!drag) return
    drag.frame = 0
    updateTarget()
}

function onPointerUp(event) {
    if (drag && event.pointerId === drag.pointerId) return drop()
    if (press && event.pointerId === press.pointerId) endPress()
}

function onPointerCancel(event) {
    if (drag && event.pointerId === drag.pointerId) finish()
    if (press && event.pointerId === press.pointerId) endPress()
}

// ── Drag ─────────────────────────────────────────────────────────────────────

function startDrag(x, y) {
    const {item, source, kind, id, touch, pointerId} = press
    endPress()
    const block = blockOf(source)
    if (!block || !rail()?.contains(block)) return

    const rect = item.getBoundingClientRect()
    const ghost = item.cloneNode(true)
    for (const attribute of ["id", "onclick", "onpointerdown", "oncontextmenu"]) ghost.removeAttribute(attribute)
    ghost.classList.add("rail-ghost")
    ghost.classList.remove("selected")
    const selector = document.getElementById("main-selector")
    selector.appendChild(ghost)

    const template = document.createElement("template")
    template.innerHTML = getTemplate("rail-drop-line").trim()
    const line = template.content.firstElementChild
    selector.appendChild(line)

    // Its slot stays, empty (a folder closes in it)
    block.classList.add("rail-source")
    // The line spans the whole column: the dragged icon over it hides only its middle
    const box = selector.getBoundingClientRect()
    drag = {kind, id, item, block, ghost, line, pointerId, touch, x, y, startX: x, startY: y, moved: false,
        dx: x - rect.left, dy: y - rect.top, combine: null, target: null, frame: 0,
        lineLeft: box.left + 4, lineWidth: box.width - 8}
    global.state.railDragging = true
    document.body.classList.add("rail-drag-active")
    if (touch) navigator.vibrate?.(10)
    moveGhost()
    updateTarget()
}

function moveGhost() {
    drag.ghost.style.transform = `translate3d(${drag.x - drag.dx}px, ${drag.y - drag.dy}px, 0)`
}

function setCombine(item, target) {
    hideLine()
    drag.target = null
    if (drag.combine?.item === item) return
    drag.combine?.item.classList.remove("rail-combine")
    item.classList.add("rail-combine")
    drag.combine = {item, ...target}
}

function clearCombine() {
    drag.combine?.item.classList.remove("rail-combine")
    drag.combine = null
}

function hideLine() {
    drag.line.classList.remove("on")
}

/** The drop goes before / after `node` in its list: the green line shows it, unless it would
 *  land where it already is. */
function setTarget(node, before) {
    clearCombine()
    const list = node.parentElement
    const siblings = blocks(list)
    let index = siblings.indexOf(node) + (before ? 0 : 1)
    const own = siblings.indexOf(drag.block)
    if (own !== -1 && (index === own || index === own + 1)) {
        drag.target = null
        return hideLine()
    }
    drag.target = {list, index}
    // Between the two icons (half of the gap), or at the edge of the first / last one
    const rect = node.getBoundingClientRect()
    const neighbour = before ? siblings[siblings.indexOf(node) - 1] : siblings[siblings.indexOf(node) + 1]
    const other = neighbour?.getBoundingClientRect()
    const y = before ? (other ? (other.bottom + rect.top) / 2 : rect.top - 3) : (other ? (rect.bottom + other.top) / 2 : rect.bottom + 3)
    const inFolder = list.classList.contains("folder-servers")
    drag.line.style.transform = `translate3d(${drag.lineLeft + (inFolder ? 6 : 0)}px, ${y - 2}px, 0)`
    drag.line.style.width = (drag.lineWidth - (inFolder ? 12 : 0)) + "px"
    drag.line.classList.add("on")
}

function setByHalf(node) {
    const rect = node.getBoundingClientRect()
    setTarget(node, drag.y < rect.top + rect.height / 2)
}

/** In `list`: before the first block whose middle is under the pointer, else after the last. */
function setInList(list) {
    const items = blocks(list)
    for (const child of items) {
        const rect = child.getBoundingClientRect()
        if (drag.y < rect.top + rect.height / 2) return setTarget(child, true)
    }
    if (items.length) setTarget(items[items.length - 1], false)
}

function noTarget() {
    clearCombine()
    hideLine()
    drag.target = null
}

/** Where the drop would go, from the pointer's height over the rail (its x doesn't matter). */
function updateTarget() {
    const root = rail()
    const box = root.getBoundingClientRect()
    if (drag.y < box.top || drag.y > box.bottom) return setInList(root)
    const el = document.elementFromPoint(box.left + box.width / 2, drag.y)
    if (!el || !root.contains(el)) return
    // Its own (empty) slot: dropping there changes nothing
    if (drag.block.contains(el)) return noTarget()

    const over = el.closest("[data-rail]")
    if (!over) return setInList(el.closest(".folder-servers") || root)
    const item = over.querySelector(".item")
    const rect = item.getBoundingClientRect()
    const rel = (drag.y - rect.top) / rect.height

    if (over.dataset.rail === "folder") {
        const folder = over.closest(".rail-folder")
        if (drag.kind === "folder") return setByHalf(folder)
        if (rel < EDGE) return setTarget(folder, true)
        if (!folder.classList.contains("open") && rel > 1 - EDGE) return setTarget(folder, false)
        if (global.servers?.[drag.id]?.rail_folder === Number(over.dataset.id)) return noTarget()
        return setCombine(item, {kind: "folder", id: Number(over.dataset.id)})
    }

    // A server in an open folder: its list, before / after it (a folder stays at the top level)
    const folder = over.parentElement.closest(".rail-folder")
    if (folder) return drag.kind === "folder" ? setByHalf(folder) : setByHalf(over)
    if (drag.kind === "folder") return setByHalf(over)
    if (rel < EDGE) return setTarget(over, true)
    if (rel > 1 - EDGE) return setTarget(over, false)
    setCombine(item, {kind: "server", id: Number(over.dataset.id)})
}

// ── Drop ─────────────────────────────────────────────────────────────────────

function saveServer(server) {
    xhr(`move_server?server_id=${server.id}&place=${server.rail_place}&folder=${server.rail_folder ?? ""}${clientParam()}`, undefined, "POST")
}

function saveFolder(folder) {
    xhr(`edit_server_folder?folder_id=${folder.id}&field=place&value=${folder.place}${clientParam()}`, undefined, "POST")
}

/** Write an entry's new place into the state, then to the server. */
function apply(entry, place) {
    entry.place = place
    if (entry.kind === "folder") {
        global.serverFolders[entry.id].place = place
        saveFolder(global.serverFolders[entry.id])
    } else {
        global.servers[entry.id].rail_place = place
        saveServer(global.servers[entry.id])
    }
}

function dropInList({list, index}) {
    const dragged = {kind: drag.kind, id: drag.id}
    const items = blocks(list)
    items.splice(index, 0, null)   // where it goes, before its own slot leaves the list
    const entries = items.filter(el => el !== drag.block).map(el => el ? entryOf(el) : dragged).filter(Boolean)
    const i = entries.indexOf(dragged)
    dragged.place = computePlace(entries[i - 1]?.place ?? null, entries[i + 1]?.place ?? null)
    if (dragged.kind === "server") {
        global.servers[dragged.id].rail_folder = list.classList.contains("folder-servers")
            ? Number(list.closest(".rail-folder").dataset.folderId) : null
    }
    // Places too close (or equal): the whole list is renumbered, in the order shown
    if (!normalizeIfNeeded(entries, "place", (entry, place) => apply(entry, place))) apply(dragged, dragged.place)
    return true
}

function dropOnTarget({kind, id}) {
    const server = global.servers?.[drag.id]
    if (!server) return false
    if (kind === "folder") {
        if (server.rail_folder === id) return false
        const places = folderServers(id).map(s => s.rail_place)
        server.rail_folder = id
        server.rail_place = places.length ? Math.max(...places) + 1 : 1
        saveServer(server)
        return true
    }
    // Two servers make a folder, at the target's place: shown once the server made it
    const target = global.servers?.[id]
    if (!target || target.id === server.id) return false
    xhr(`create_server_folder?target_id=${id}&server_id=${server.id}${clientParam()}`, function () {
        if (this.status !== 200) return renderRail()
        const folder = JSON.parse(this.responseText)
        global.serverFolders = {...(global.serverFolders || {}), [folder.id]: folder}
        Object.assign(target, {rail_folder: folder.id, rail_place: 1})
        Object.assign(server, {rail_folder: folder.id, rail_place: 2})
        renderRail()
    }, "POST")
    return false
}

function drop() {
    if (drag.frame) cancelAnimationFrame(drag.frame)
    updateTarget()   // where the pointer is now, not where the last frame saw it
    const {combine, target, kind, id, touch, moved, x, y} = drag
    let changed = false
    if (combine) changed = kind === "server" && dropOnTarget(combine)
    else if (target) changed = dropInList(target)
    finish()
    swallowClick = true
    setTimeout(() => { swallowClick = false }, 0)
    if (changed) renderRail()
    // A long press on a folder, released where it was: its menu (a phone's right click)
    else if (touch && !moved && kind === "folder") openFolderMenu(null, id, x, y)
}

/** Ends the drag, nothing dropped (also when the rail repaints under it: rail.mjs railOrder). */
function finish() {
    if (!drag) return
    if (drag.frame) cancelAnimationFrame(drag.frame)
    drag.combine?.item.classList.remove("rail-combine")
    drag.ghost.remove()
    drag.line.remove()
    drag.block.classList.remove("rail-source")
    drag = null
    global.state.railDragging = false
    document.body.classList.remove("rail-drag-active")
}
window.cancelRailDrag = finish

// ── Listeners ────────────────────────────────────────────────────────────────

if (!window._myceliumRailDrag) {
    window._myceliumRailDrag = true
    document.addEventListener("pointermove", onPointerMove, {passive: false})
    document.addEventListener("pointerup", onPointerUp)
    document.addEventListener("pointercancel", onPointerCancel)
    // Touch: once the long press made it a drag, the finger moves the icon, not the page
    document.addEventListener("touchmove", (event) => { if (drag) event.preventDefault() }, {passive: false})
    // The long press is ours (Android fires contextmenu on it): no system / folder menu then
    document.addEventListener("contextmenu", (event) => {
        if ((press?.touch || drag?.touch) && rail()?.contains(event.target)) {
            event.preventDefault()
            event.stopPropagation()
        }
    }, true)
    // The click that ends a mouse drag doesn't open the server / folder
    document.addEventListener("click", (event) => {
        if (swallowClick) {
            event.preventDefault()
            event.stopPropagation()
            swallowClick = false
        }
    }, true)
    // Images in the rail must not start the browser's own drag
    document.addEventListener("dragstart", (event) => { if (rail()?.contains(event.target)) event.preventDefault() })
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && drag) finish()
    })
}
