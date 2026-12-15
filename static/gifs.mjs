// ─── GIF library in the composer ─────────────────────────────────────────────
// The GIF board (templates/gif-board.html, opened by the composer's GIF button
// or the GIF tab of the emoji board) has two tabs:
//   • Rechercher — the instance's GIFs, found by name or tag (popular tags as
//                  chips); a click sends one
//   • Ajouter    — Importer: upload a GIF (public, charged to the uploader's
//                  storage); Mes GIF: what the member uploaded
// The board is drawn from global.gifBoard by its templates (Subscribe): the
// functions here change that state and repaint what depends on it. What stays
// imperative is what has no state: requests, the file reader, the drag on the
// bottom sheet's grabber, focus.
// On a phone or a narrow window the board is a bottom sheet (.sheet); on touch
// screens (.touch) a tile's actions sit behind an always visible "⋯". A tile's
// actions (send, report or delete) open in a sheet inside the board, which is
// also the confirmation: a dialog outside the board would close it.
// The server checks everything (routes/gifs.py): this module only shows it.

import global from "./framework/global.mjs"
import {xhr} from "./framework/templating.mjs"
import {handleMessageGroup} from "./crud.mjs"
import {addElement, setElement, updateElement} from "./framework/vesta.mjs"
import "./servers/drive-files.mjs"   // window.formatFileSize, for the templates

// Same limits as routes/gifs.py
const MAX_GIF_BYTES = 8 * 1024 * 1024
const MAX_TAGS = 8
const TAG_RE = /^[\p{L}\p{N}_-]{1,24}$/u
const CLOSE_DRAG = 80          // px dragged down on the grabber that closes the sheet

const list = () => ({gifs: [], more: false, failed: false, loaded: false, loading: false, request: 0})

global.gifBoard = {
    tab: "search",             // "search" | "add"
    sub: "upload",             // Ajouter's part: "upload" | "mine"
    query: "",
    chips: [],                 // popular tags
    search: list(),
    mine: list(),
    mineCount: 0,
    storage: null,             // {used, quota}: the caller's storage, for the upload notice
    file: null,                // the GIF chosen in Importer: {name, size, dataUrl}
    fileOver: false,           // a file is dragged over the board
    name: "",
    tags: [],
    uploading: false,
    error: "",
    actions: null,             // the GIF whose action sheet is open
    toast: "",
}
const state = global.gifBoard

let searchTimer = null
let toastTimer = null
let fileChoice = 0             // the latest file chosen: a read of an earlier one is dropped

const board = () => document.getElementById("gif-board")

/** Opens the board on the search tab (or closes it, like the other floating menus). */
export function openGifBoard() {
    const el = board()
    if (!el) return
    const wasOpen = el.classList.contains("visible")
    toggleFM("gif-board")
    if (wasOpen) return
    // How it is laid out depends on the screen, not on the state
    el.classList.toggle("sheet", !!global.state.isMobile || matchMedia("(max-width: 640px)").matches)
    el.classList.toggle("touch", !!global.state.isMobile || matchMedia("(hover: none)").matches)
    state.actions = null
    state.toast = ""
    state.search.loaded = state.mine.loaded = false
    gifTab("search")
    loadBoardInfo()
    // The board shows once this click reaches the document: focus after it. Not on touch
    // screens, where the keyboard would cover the GIFs.
    if (!el.classList.contains("touch")) setTimeout(() => el.querySelector("[data-gif-field='query']")?.focus({preventScroll: true}))
}

/**
 * A click inside the board on something its own handler repainted away: the target is no
 * longer in the board, and the floating menus' outside-click check would close it.
 */
export function gifKeepOpen(event) {
    if (!event.target.isConnected) event.stopPropagation()
}

export function gifTab(name) {
    setElement("global.gifBoard.tab", name)
    if (name === "search" && !state.search.loaded) loadGifs("search")
    if (name === "add" && state.sub === "mine") loadGifs("mine")
}

/** Ajouter's two parts: Importer (the form) and Mes GIF. */
export function gifSub(name) {
    setElement("global.gifBoard.sub", name)
    if (name === "mine") loadGifs("mine")
}

// ─── Grids ───────────────────────────────────────────────────────────────────

/**
 * The GIFs in columns (3, or 2 in the sheet), each under the shortest column so far, from
 * its known proportions: the tiles are laid out before the images load.
 */
export function gifColumns(gifs) {
    const columns = Array.from({length: board()?.classList.contains("sheet") ? 2 : 3}, () => ({height: 0, gifs: []}))
    for (const gif of gifs) {
        const column = columns.reduce((a, b) => a.height <= b.height ? a : b)
        column.height += (gif.width > 0 && gif.height > 0 ? gif.height / gif.width : 1) + 0.06
        column.gifs.push(gif)
    }
    return columns.map(column => column.gifs)
}

/**
 * The library: the search results, or the caller's own GIFs, a page at a time. `more`: add
 * the next page (same query) under the GIFs shown.
 */
export function loadGifs(tab, more = false) {
    const shown = state[tab]
    const before = more ? shown.gifs[shown.gifs.length - 1]?.id : null
    const query = tab === "search" ? state.query.trim() : ""
    const request = ++shown.request
    shown.loading = true
    const url = "list_gifs?query=" + encodeURIComponent(query) + "&mine=" + (tab === "mine")
        + (before != null ? "&before=" + encodeURIComponent(before) : "")
    xhr(url, function () {
        if (request !== shown.request) return   // a newer search (or page) was asked for since
        shown.loading = false
        shown.loaded = true
        shown.failed = this.status !== 200
        if (!shown.failed) {
            const {gifs, more: hasMore} = JSON.parse(this.responseText)
            shown.gifs = before != null ? shown.gifs.concat(gifs) : gifs
            shown.more = hasMore
        }
        updateElement("global.gifBoard." + tab)
    })
}

/** "Plus de GIF", or the grid scrolled near its end. */
export function gifMore(tab) {
    if (state[tab].more && !state[tab].loading) loadGifs(tab, true)
}

export function gifScrolled(event, tab) {
    const el = event.currentTarget
    if (el.scrollTop + el.clientHeight > el.scrollHeight - 300) gifMore(tab)
}

export function gifSearchInput(event) {
    // Typed: the field is not repainted (it would lose the caret), only the chips
    state.query = event.target.value
    updateElement("global.gifBoard.query.chips")
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => loadGifs("search"), 250)
}

/** A popular tag: searched at once; picked again, the search is cleared. */
export function gifPickTag(tag) {
    clearTimeout(searchTimer)
    setElement("global.gifBoard.query", state.query.trim().toLowerCase() === tag ? "" : tag)
    loadGifs("search")
}

/** Popular tags, the count of "Mes GIF" and the caller's storage, for the upload notice. */
function loadBoardInfo() {
    xhr("gif_board_info", function () {
        if (this.status !== 200) return
        const info = JSON.parse(this.responseText)
        state.chips = info.tags
        updateElement("global.gifBoard.query.chips")
        setElement("global.gifBoard.mineCount", info.mine)
        setElement("global.gifBoard.storage", {used: info.storage_usage, quota: info.quota})
    })
}

// ─── Sending, and a tile's actions ───────────────────────────────────────────

/** A click on a GIF: it is posted in the open conversation, with the same message path as the other blocks. */
export function gifSend(gifId) {
    const convId = global.state.activeConv
    if (convId == null) return
    gifCloseSheet()
    closeFM()
    const reply = global.convs[convId]?.reply
    const onload = function () {
        if (this.status !== 200) {
            // Like a text message: the quota dialog (413), the timed-out composer (403 timed_out)
            if (this.status === 413) return window.handleQuotaError?.(this)
            if (this.status === 403 && window.handleTimeoutError?.(this)) return
            uiAlert(_t("Impossible d'envoyer le GIF"))
            return
        }
        if (reply) window.cancelReply?.()
        const msg = JSON.parse(this.responseText).message
        if (typeof msg.attachments === "string") {
            try { msg.attachments = JSON.parse(msg.attachments) } catch (e) { msg.attachments = [] }
        }
        handleMessageGroup(msg)
        addElement("global.convs[" + convId + "].messages", msg)
    }
    xhr("send_message?conv=" + encodeURI(JSON.stringify({id: convId})) + "&content=&reply=" + encodeURIComponent(reply ?? "")
        + "&client_id=" + encodeURIComponent(global.state.clientID ?? ""), onload, "POST", true, {gif: gifId})
}

/** A tile's actions, in a sheet over the board: send, and report (or delete one's own). */
export function gifActions(gifId) {
    const gif = state.search.gifs.concat(state.mine.gifs).find(g => g.id === gifId)
    if (!gif) return
    setElement("global.gifBoard.actions", gif)
    board()?.querySelector("[data-gif-confirm]")?.focus({preventScroll: true})
}

export function gifCloseSheet() {
    if (state.actions) setElement("global.gifBoard.actions", null)
}

function toast(text) {
    setElement("global.gifBoard.toast", text)
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => setElement("global.gifBoard.toast", ""), 2600)
}

export function gifDelete(gifId) {
    gifCloseSheet()
    xhr("delete_gif", function () {
        if (this.status !== 200) return toast(_t("Impossible de supprimer le GIF"))
        state.search.loaded = false
        loadGifs("mine")
        loadBoardInfo()
    }, "POST", true, {gif_id: gifId})
}

export function gifReport(gifId) {
    gifCloseSheet()
    xhr("report_gif", function () {
        if (this.status === 200) toast(_t("Merci, ce GIF va être vérifié"))
    }, "POST", true, {gif_id: gifId})
}

// ─── Importer ────────────────────────────────────────────────────────────────

function showError(text) {
    if (state.error !== text) setElement("global.gifBoard.error", text)
}

/** The file picked or dropped: checked here as the server checks it again, then previewed. */
function takeFile(file) {
    const choice = ++fileChoice
    state.file = null
    showError("")
    if (file && file.type !== "image/gif") showError(_t("Seuls les fichiers GIF sont acceptés"))
    else if (file && file.size > MAX_GIF_BYTES) showError(_t("GIF trop lourd (8 Mo max)"))
    else if (file) {
        const reader = new FileReader()
        reader.onload = () => {
            if (choice !== fileChoice) return
            state.file = {name: file.name, size: file.size, dataUrl: reader.result}
            if (!state.name) state.name = file.name.replace(/\.gif$/i, "").slice(0, 80)
            updateElement("global.gifBoard.file")
        }
        reader.readAsDataURL(file)
    }
    updateElement("global.gifBoard.file")
}

export function gifFileChosen(event) {
    takeFile(event.target.files?.[0])
    event.target.value = ""   // the same file chosen again is a change too
}

// A file dragged over the board is for Importer, wherever it is dropped on it. The board
// is above the conversation's "drop to attach" layer (z-index), and its drag events stop
// here: that layer would otherwise take the file as a message attachment.
const draggingFiles = event => [...(event.dataTransfer?.types ?? [])].includes("Files")

export function gifDragOver(event) {
    if (!draggingFiles(event)) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.closest(".dragging")?.classList.remove("dragging")   // the conversation's layer
    if (state.fileOver) return
    state.fileOver = true
    if (state.tab === "add" && state.sub === "upload") return updateElement("global.gifBoard.file")
    state.sub = "upload"
    setElement("global.gifBoard.tab", "add")
}

export function gifDragLeave(event) {
    if (!state.fileOver || event.currentTarget.contains(event.relatedTarget)) return
    state.fileOver = false
    updateElement("global.gifBoard.file")
}

export function gifDrop(event) {
    if (!draggingFiles(event)) return
    event.preventDefault()
    event.stopPropagation()
    state.fileOver = false
    takeFile(event.dataTransfer.files[0])
}

/** What is typed in the tags field becomes tags (Entrée, a comma, or leaving the field). */
export function gifCommitTag(field) {
    if (!field?.value.trim()) return true
    const words = field.value.split(",").map(t => t.trim().replace(/^#/, "").toLowerCase()).filter(Boolean)
    if (words.some(tag => !TAG_RE.test(tag))) {
        showError(_t("Ce GIF ne peut pas être ajouté (vérifie les tags)"))
        return false
    }
    field.value = ""
    for (const tag of words) {
        if (state.tags.length < MAX_TAGS && !state.tags.includes(tag)) state.tags.push(tag)
    }
    updateElement("global.gifBoard.tags")
    showError("")
    return true
}

export function gifTagKey(event) {
    if (event.key === "Enter" || event.key === ",") {
        event.preventDefault()
        gifCommitTag(event.target)
    } else if (event.key === "Backspace" && !event.target.value && state.tags.length) {
        state.tags.pop()
        updateElement("global.gifBoard.tags")
    }
}

export function gifRemoveTag(index) {
    state.tags.splice(index, 1)
    updateElement("global.gifBoard.tags")
}

function setUploading(uploading) {
    state.uploading = uploading
    updateElement("global.gifBoard.file.publish")
}

export function gifSubmitUpload() {
    if (!state.file || state.uploading) return
    if (!gifCommitTag(board()?.querySelector("[data-gif-field='tags']"))) return
    showError("")
    setUploading(true)
    xhr("upload_gif", function () {
        setUploading(false)
        if (this.status !== 200) {
            if (this.status === 413) return showError(_t("Espace de stockage insuffisant, ou GIF trop lourd"))
            if (this.status === 403) return showError(_t("Ce GIF a été retiré de la bibliothèque"))
            if (this.status === 400 && this.responseText.endsWith("Invalid tag")) return showError(_t("Ce GIF ne peut pas être ajouté (vérifie les tags)"))
            if (this.status === 400) return showError(_t("Ce fichier n'est pas un GIF valide"))
            return showError(_t("Impossible d'ajouter le GIF"))
        }
        const {gif, existing} = JSON.parse(this.responseText)
        Object.assign(state, {file: null, name: "", tags: []})
        state.search.loaded = false
        loadBoardInfo()
        if (existing && !gif.mine) {
            // Someone else's already: nothing added, it is in the search under their name and tags
            state.query = gif.name
            gifTab("search")
            return toast(_t("Ce GIF est déjà dans la bibliothèque"))
        }
        gifSub("mine")
    }, "POST", true, {dataUrl: state.file.dataUrl, name: state.name, tags: state.tags})
}

// ─── The bottom sheet's grabber: dragged down, it closes the board ───────────

export function gifGrab(event) {
    const el = board()
    if (!el?.classList.contains("sheet")) return
    const grabber = event.currentTarget
    const startY = event.clientY
    let dy = 0
    el.classList.add("grabbing")
    grabber.setPointerCapture?.(event.pointerId)
    grabber.onpointermove = e => {
        dy = Math.max(0, e.clientY - startY)
        el.style.transform = `translateY(${dy}px)`
    }
    grabber.onpointerup = grabber.onpointercancel = () => {
        grabber.onpointermove = grabber.onpointerup = grabber.onpointercancel = null
        el.classList.remove("grabbing")
        el.style.transform = ""
        if (dy > CLOSE_DRAG && el.classList.contains("visible")) closeFM()
    }
}

Object.assign(window, {
    openGifBoard, gifKeepOpen, gifTab, gifSub, gifColumns, loadGifs, gifMore, gifScrolled, gifSearchInput, gifPickTag,
    gifSend, gifActions, gifCloseSheet, gifDelete, gifReport, gifFileChosen, gifDragOver, gifDragLeave,
    gifDrop, gifCommitTag, gifTagKey, gifRemoveTag, gifSubmitUpload, gifGrab,
})
