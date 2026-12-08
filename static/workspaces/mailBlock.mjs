import global from "../framework/global.mjs";
import {escapeHTML} from "../framework/templating.mjs";
import {request} from "../mailIdentities.mjs";
import {scanTemplate, evaluateHole, toDisplay, FormulaError, ERRORS} from "./formulaEngine.mjs";
import {tableCell, onTablesChanged} from "./tables.mjs";

// A notes mail block (routes/mail_blocks.py): who (a list, or a database of the page),
// from which server address, what (subject + body, {{…}} formulas). The formulas only run
// here: this tab renders every mail, the server checks where each one goes and queues
// them (mail_worker.py sends). Markup: templates/note-mail*.html.

const SAVE_MS = 600
const POLL_MS = 2000
const SENT_COLUMN = "Mail envoyé le"   // routes/mail_blocks.py: stamped as mails go (skip_sent)
const ADDRESS_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/
const ADDRESS_NAME_RE = /e-?mail|courriel|adresse|address/i
const ERROR_TEXT = {
    changed: "Le mail a été modifié entre-temps : vérifie-le, puis renvoie.",
    identity: "Choisis une adresse d'envoi vérifiée.",
    recipients: "Un destinataire ne correspond plus à la liste ou à la base : vérifie-les, puis renvoie.",
    running: "Un envoi de ce mail est déjà en cours.",
    invalid: "Le mail n'a pas pu être envoyé (champs invalides).",
    auth: "La boîte d'envoi a refusé la connexion.",
    connect: "Impossible de joindre le serveur d'envoi.",
    tls: "Le serveur d'envoi ne propose pas de connexion chiffrée.",
    send: "Le serveur d'envoi a refusé le mail.",
    busy: "Une connexion est déjà en cours, réessaie dans un moment.",
    network: "Le serveur ne répond pas.",
    forbidden: "Tu n'as pas le droit d'envoyer des mails ici.",
}

const _t = (key) => (window._t ? window._t(key) : key)
const blocks = {}   // block uuid → MailBlock

/** The block's view (template handlers: mailBlock('uuid').method()). */
export function mailBlock(uuid) {
    return blocks[uuid]
}
window.mailBlock = mailBlock

export function mountMailBlock(uuid, channelId, containerEl) {
    blocks[uuid]?.stop()
    blocks[uuid] = new MailBlock(uuid, channelId, containerEl)
    return blocks[uuid]
}

const MENU_HEIGHT = 360     // .slash-menu max-height + margin (notes.mjs _menuPlacement)
const MENU_WIDTH = 320      // .slash-menu width

/** Where the caret of a field is on screen: a hidden copy of it, measured up to the caret. */
function caretRect(el, index) {
    const style = getComputedStyle(el)
    const mirror = document.createElement("div")
    for (const p of ["boxSizing", "width", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth",
        "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle", "fontFamily", "fontSize", "fontWeight",
        "lineHeight", "letterSpacing", "wordSpacing", "textIndent", "tabSize"]) mirror.style[p] = style[p]
    Object.assign(mirror.style, {position: "fixed", top: "0", left: "0", visibility: "hidden", overflow: "hidden",
        whiteSpace: el.tagName === "TEXTAREA" ? "pre-wrap" : "pre", overflowWrap: "break-word"})
    mirror.textContent = el.value.slice(0, index)
    const mark = document.createElement("span")
    mark.textContent = "|"
    mirror.append(mark)
    document.body.append(mirror)
    const box = el.getBoundingClientRect()
    const top = box.top + mark.offsetTop - el.scrollTop
    const left = box.left + mark.offsetLeft - el.scrollLeft
    const height = mark.offsetHeight || parseFloat(style.fontSize) * 1.4
    mirror.remove()
    return {top, bottom: top + height, left}
}

/** The menu under the caret's line, above it when it would overflow the window. */
function placeMenu(el, index) {
    const caret = caretRect(el, index)
    const above = caret.bottom + MENU_HEIGHT > window.innerHeight && caret.top > MENU_HEIGHT
    const left = Math.max(8, Math.min(caret.left, window.innerWidth - MENU_WIDTH - 8))
    return {top: above ? caret.top - 4 : caret.bottom + 4, left, above}
}

export function validAddress(address) {
    return ADDRESS_RE.test(address)
}

/** Text of a list of addresses (pasted, typed) → its addresses. */
export function splitAddresses(text) {
    return String(text).split(/[\s,;]+/).map(a => a.trim()).filter(Boolean)
}

class MailBlock {
    constructor(uuid, channelId, el) {
        this.uuid = uuid
        this.channelId = Number(channelId)
        this.el = el
        this.data = null          // get_note_mail: identities, rights, campaigns
        this.mail = null          // the block's fields as this tab has them
        this.failed = false
        this.pending = {}         // fields not saved yet
        this.saveTimer = null
        this.saving = null        // the save in flight (a promise)
        this.notice = null        // {text, error}
        this.busy = false
        this.confirm = null       // {index, mails, problems, summary}
        this.vars = null          // the {{ menu: {field, start, end, items}
        this.details = false
        this.pollTimer = null
        this.load()
    }

    get root() {
        return this.el?.isConnected ? this.el.querySelector(".note-mail") : null
    }

    stop() {
        clearTimeout(this.pollTimer)
        if (Object.keys(this.pending).length) this.save()
    }

    async load(retry = true) {
        let response
        try {
            response = await fetch(`get_note_mail?channel=${this.channelId}&block_uuid=${encodeURIComponent(this.uuid)}`,
                {credentials: "include"})
        } catch (e) {
            response = null
        }
        // Just made by another tab: its row may still be on its way (note_ensure_block)
        if (response?.status === 404 && retry) return setTimeout(() => this.load(false), 1000)
        if (!response?.ok) {
            this.failed = true
            return this.render()
        }
        this.data = await response.json()
        this.mail = {...this.data.mail, ...this.pending}
        this.render()
        this.poll()
    }

    // ── Drawing ─────────────────────────────────────────────────────────

    render() {
        const root = this.root
        if (!root) return
        root.innerHTML = window.fillWith("note-mail", [this])
        if (this.summary().waiting) setTimeout(() => this.refresh(), 500)   // its database mounts after it
    }

    /** What follows the typing (counts, buttons), without drawing the fields again. */
    refresh() {
        const root = this.root
        if (!root || !this.data) return
        const slot = root.querySelector(".mail-summary-slot")
        if (slot) slot.innerHTML = window.fillWith("note-mail-summary", [this])
        if (this.confirm) this.openConfirm()
        else if (this.summary().waiting) setTimeout(() => this.refresh(), 500)
    }

    renderStatus() {
        const slot = this.root?.querySelector(".mail-status-slot")
        if (slot) slot.innerHTML = window.fillWith("note-mail-status", [this])
        this.refresh()
    }

    get canEdit() {
        return !!this.data?.can_edit
    }

    get spec() {
        return this.mail?.recipients || {mode: "list", list: []}
    }

    get campaign() {
        return this.data?.campaigns?.[0] || null
    }

    get running() {
        return ["running", "paused"].includes(this.campaign?.status)
    }

    /** The open note's editor (notes.mjs), when it is this block's note. */
    editor() {
        const editor = global.state.noteEditor
        return Number(editor?.channelId) === this.channelId ? editor : null
    }

    /** The page's databases (in reading order): what the mail can go to. */
    databases() {
        return (this.editor()?._pageTables() || []).filter(t => t.kind === "database")
    }

    view() {
        const view = this.spec.mode === "database" ? global.state.databaseViews?.[this.spec.database] : null
        return view?.database ? view : null
    }

    /** Columns that can hold an address (a formula or a relation is computed, the server can't check it). */
    addressColumns() {
        return (this.view()?.columns || []).filter(c => !["formula", "relation"].includes(c.type))
    }

    columns() {
        return (this.view()?.columns || []).filter(c => !String(c.name).includes('"'))
    }

    _guessColumn(view) {
        const columns = view.columns.filter(c => !["formula", "relation"].includes(c.type))
        const named = columns.find(c => ADDRESS_NAME_RE.test(c.name))
        if (named) return named.id
        const rows = view._getSortedRows()
        let best = null, bestCount = 0
        for (const col of columns) {
            const count = rows.filter(r => String(view._cellValue(r.id, col)).includes("@")).length
            if (count > bestCount) [best, bestCount] = [col.id, count]
        }
        return best
    }

    /**
     * Who it goes to now: {mails: [{to, row_id, line}], total, invalid: [address], empty,
     * filtered, already, waiting, error}. A database's rows in their shown order.
     */
    summary() {
        const spec = this.spec
        const out = {mails: [], total: 0, invalid: [], empty: 0, filtered: 0, already: 0, duplicates: 0, waiting: false, error: null}
        const seen = new Set()
        const add = (to, rowId, line) => {
            if (!validAddress(to)) return out.invalid.push(to)
            if (seen.has(to.toLowerCase())) return out.duplicates++
            seen.add(to.toLowerCase())
            out.mails.push({to, row_id: rowId, line})
        }
        if (spec.mode === "list") {
            out.total = spec.list.length
            spec.list.forEach((to, i) => add(to, null, i + 1))
            return out
        }
        if (!spec.database) return {...out, error: "database"}
        const view = this.view()
        if (!view) {
            const exists = this.databases().some(d => d.uuid === spec.database)
            return {...out, waiting: exists, error: exists ? null : "database"}
        }
        const column = view.columns.find(c => c.id === spec.column)
        if (!column) return {...out, error: "column"}
        const filterColumn = spec.filter ? view.columns.find(c => c.id === spec.filter.column) : null
        const wanted = spec.filter ? spec.filter.value.trim().toLowerCase() : ""
        const sent = spec.skip_sent ? view.columns.find(c => c.name === SENT_COLUMN) : null
        const rows = view._getSortedRows()
        out.total = rows.length
        rows.forEach((row, i) => {
            if (filterColumn && String(toDisplay(view._cellValue(row.id, filterColumn))).trim().toLowerCase() !== wanted) return out.filtered++
            if (sent && String(view._cellValue(row.id, sent) || "").trim()) return out.already++
            const to = String(view._cellValue(row.id, column) || "").trim()
            if (!to) return out.empty++
            add(to, row.id, i + 1)
        })
        return out
    }

    /** One recipient's mail: {to, row_id, subject, body, problems: [{raw, value}]}. */
    renderMail(target) {
        const view = this.view()
        const ctx = {
            cell: (ref, table) => (table === null ? new FormulaError(ERRORS.REF) : tableCell(table, ref)),
            bareNamesAsText: true,
            ownCells: false,
            row: target.row_id != null && view ? (name) => view._rowValue(target.row_id, name) : undefined,
        }
        const problems = []
        const fill = (text) => scanTemplate(text || "", {escapes: true}).map(part => {
            if (typeof part === "string") return part
            const value = evaluateHole(part.expr, ctx)
            if (value === null) return part.raw
            if (value instanceof FormulaError) problems.push({raw: part.raw, value: toDisplay(value)})
            return toDisplay(value)
        }).join("")
        return {
            to: target.to,
            row_id: target.row_id,
            line: target.line,
            subject: fill(this.mail.subject).replace(/[\r\n\t]+/g, " ").trim(),
            body: fill(this.mail.body),
            problems,
        }
    }

    // ── Editing ─────────────────────────────────────────────────────────

    set(field, value, render = true) {
        this.mail[field] = value
        this.pending[field] = value
        clearTimeout(this.saveTimer)
        this.saveTimer = setTimeout(() => this.save(), SAVE_MS)
        if (render) this.render()
        else this.refresh()
    }

    setRecipients(changes, render = true) {
        this.set("recipients", {...this.spec, ...changes}, render)
    }

    setMode(mode) {
        if (mode === this.spec.mode) return
        if (mode === "list") return this.set("recipients", {mode: "list", list: this.spec.list || []})
        const first = this.databases()[0]
        this.set("recipients", {mode: "database", database: first?.uuid || null, column: null, filter: null, skip_sent: true})
        if (first) this.setDatabase(first.uuid)
    }

    setDatabase(uuid) {
        const view = global.state.databaseViews?.[uuid]
        this.setRecipients({database: uuid || null, column: view?.database ? this._guessColumn(view) : null, filter: null})
    }

    setColumn(id) {
        this.setRecipients({column: Number(id) || null})
    }

    setFilterColumn(id) {
        this.setRecipients({filter: Number(id) ? {column: Number(id), value: this.spec.filter?.value || ""} : null})
    }

    setFilterValue(value) {
        if (this.spec.filter) this.setRecipients({filter: {...this.spec.filter, value: value.slice(0, 200)}}, false)
    }

    typedList(el) {
        this.set("recipients", {mode: "list", list: splitAddresses(el.value).slice(0, 2000)}, false)
    }

    typed(field, el) {
        this.set(field, el.value, false)
        this._followVars(field, el)
    }

    setIdentity(id) {
        this.set("identity", Number(id) || 0)
    }

    async save() {
        clearTimeout(this.saveTimer)
        await this.saving
        const fields = this.pending
        if (!Object.keys(fields).length) return true
        this.pending = {}
        const body = {channel: this.channelId, block_uuid: this.uuid, ...fields}
        if ("identity" in fields) body.identity = fields.identity || 0
        this.saving = fetch("save_note_mail", {
            method: "POST", credentials: "include", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body),
        }).then(async r => {
            if (!r.ok) throw new Error(String(r.status))
            this.mail.version = (await r.json()).version
            return true
        }).catch(() => {
            this.pending = {...fields, ...this.pending}
            this.say(_t("Les changements n'ont pas pu être enregistrés."), true)
            return false
        })
        const ok = await this.saving
        this.saving = null
        return ok
    }

    say(text, error = false) {
        this.notice = text ? {text, error} : null
        const slot = this.root?.querySelector(".mail-notice")
        if (slot) {
            slot.textContent = text || ""
            slot.classList.toggle("error", !!error)
            slot.style.display = text ? "" : "none"
        }
    }

    _errorText(code) {
        return _t(ERROR_TEXT[code] || ERROR_TEXT.invalid)
    }

    // ── The {{ menu ─────────────────────────────────────────────────────

    /** "{{query" right before the caret: the menu follows what is typed; anything else closes it. */
    _followVars(field, el) {
        const before = el.value.slice(0, el.selectionStart)
        const match = /\{\{([\p{L}\p{N} _]*)$/u.exec(before)
        if (!match || before[match.index - 1] === "\\") return this.vars && this.closeVars()
        this.openVars(field, el, match.index, el.selectionStart, match[1])
    }

    /**
     * What a {{…}} can say: the recipient's columns, a cell of the page, any formula — the
     * note's {{ menu (.slash-menu), under the caret. start..end: what the choice replaces.
     */
    openVars(field, el, start = el.selectionStart, end = el.selectionEnd, query = "") {
        const fold = (text) => String(text).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
        const q = fold(query.trim())
        const fits = (label) => !q || fold(label).startsWith(q) || fold(label).split(/\s+/).some(word => word.startsWith(q))
        const items = []
        if (this.view()) {
            for (const col of this.columns().filter(c => fits(c.name))) {
                items.push({kind: "row", group: _t("Colonnes du destinataire"), icon: "person", label: escapeHTML(col.name),
                    description: escapeHTML(`ROW("${col.name}")`), insert: `ROW("${col.name}")`})
            }
        }
        for (const table of (this.editor()?._pageTables() || []).filter(t => fits(t.name))) {
            items.push({kind: "cell", group: _t("Ailleurs dans la page"), icon: table.kind === "sheet" ? "grid" : "list",
                label: _t("Une cellule de") + " « " + escapeHTML(table.name) + " »",
                description: table.kind === "sheet" ? _t("Tableur") : _t("Base de données"), table: table.uuid, name: table.name})
        }
        items.push({kind: "write", group: _t("Formule"), glyph: "ƒ", label: _t("Écrire une formule"), description: "SUM, IF, CONCAT, PROGRESS…"})
        const selected = this.vars?.field === field ? Math.min(this.vars.selected, items.length - 1) : 0
        this.vars = {field, start, end, query, items, selected, ...placeMenu(el, end)}
        const slot = this.root?.querySelector(".mail-vars-slot")
        if (slot) slot.innerHTML = window.fillWith("note-mail-vars", [this])
    }

    closeVars() {
        this.vars = null
        const slot = this.root?.querySelector(".mail-vars-slot")
        if (slot) slot.innerHTML = ""
    }

    /** Arrows, Enter / Tab and Escape while the menu is open, as in the note's text. */
    varsKey(field, event) {
        const vars = this.vars
        if (!vars || vars.field !== field) return
        const n = vars.items.length
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault()
            this.hoverVar((vars.selected + (event.key === "ArrowDown" ? 1 : n - 1)) % n, true)
        } else if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault()
            this.pickVar(vars.selected)
        } else if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            this.closeVars()
        }
    }

    /** Move the highlight without drawing the menu again (its scroll would jump). */
    hoverVar(index, scroll = false) {
        if (!this.vars || index === this.vars.selected) return
        this.vars.selected = index
        const items = this.root?.querySelectorAll(".mail-vars .slash-menu-item") || []
        items.forEach((el, i) => el.classList.toggle("selected", i === index))
        if (scroll) items[index]?.scrollIntoView({block: "nearest"})
    }

    pickVar(index) {
        const vars = this.vars
        const item = vars?.items[index]
        this.closeVars()
        if (!item) return
        if (item.kind === "write") return this._insert(vars, vars.query, true)
        if (item.kind === "row") return this._insert(vars, item.insert)
        // A cell: the next click in that table names it
        const editor = this.editor()
        editor?._startCellPick(null, null, item.table, item.name, (ref) => this._insert(vars, `TABLE("${item.table}").${ref}`))
    }

    /** "{{inside}}" in place of what the menu was opened on (the "{{" typed, or the selection). */
    _insert(vars, inside, writing = false) {
        const el = this.root?.querySelector(vars.field === "subject" ? ".mail-subject" : ".mail-body")
        if (!el) return
        const value = el.value
        const text = "{{" + inside + "}}"
        el.value = value.slice(0, vars.start) + text + value.slice(vars.end)
        const caret = writing ? vars.start + 2 + inside.length : vars.start + text.length
        el.focus()
        el.setSelectionRange(caret, caret)
        this.set(vars.field, el.value, false)
    }

    // ── Sending ─────────────────────────────────────────────────────────

    async sendTest() {
        if (this.busy) return
        if (!(await this.save())) return
        const summary = this.summary()
        const first = summary.mails[0] || {to: "", row_id: null, line: 0}
        const mail = this.renderMail(first)
        if (mail.problems.length) return this.say(_t("Une formule ne donne pas de valeur :") + " " + mail.problems[0].raw + " → " + mail.problems[0].value, true)
        this.busy = true
        this.say(_t("Envoi du test…"))
        request("send_note_mail", {channel: this.channelId, block_uuid: this.uuid, version: this.mail.version,
            mails: [{to: mail.to || "test@example.com", row_id: mail.row_id, subject: mail.subject, body: mail.body}], test: true},
        (status, payload) => {
            this.busy = false
            if (status === 200) this.say(_t("Test envoyé à") + " " + payload.test)
            else this.say(this._errorText(status === 403 ? "forbidden" : payload), true)
        })
    }

    async openConfirm() {
        if (!this.confirm && !(await this.save())) return
        const summary = this.summary()
        const mails = summary.mails.map(m => this.renderMail(m))
        const index = Math.min(this.confirm?.index || 0, Math.max(0, mails.length - 1))
        this.confirm = {index, mails, summary, problems: mails.filter(m => m.problems.length)}
        const slot = this.root?.querySelector(".mail-confirm-slot")
        if (slot) slot.innerHTML = window.fillWith("note-mail-confirm", [this])
    }

    showMail(step) {
        if (!this.confirm) return
        const n = this.confirm.mails.length
        this.confirm.index = (this.confirm.index + step + n) % n
        this.openConfirm()
    }

    closeConfirm() {
        this.confirm = null
        const slot = this.root?.querySelector(".mail-confirm-slot")
        if (slot) slot.innerHTML = ""
    }

    confirmSend() {
        const confirm = this.confirm
        if (!confirm || this.busy || confirm.problems.length || !confirm.mails.length) return
        this.busy = true
        this.root?.querySelector(".mail-confirm-send")?.classList.add("loading")
        const mails = confirm.mails.map(m => ({to: m.to, row_id: m.row_id, subject: m.subject, body: m.body}))
        request("send_note_mail", {channel: this.channelId, block_uuid: this.uuid, version: this.mail.version, mails},
            (status, payload) => {
                this.busy = false
                this.closeConfirm()
                if (status !== 200) return this.say(this._errorText(status === 403 ? "forbidden" : payload), true)
                this.data.campaigns.unshift(payload)
                this.say(null)
                this.renderStatus()
                this.poll()
            })
    }

    campaignAction(action) {
        const campaign = this.campaign
        if (!campaign || this.busy) return
        this.busy = true
        request("set_mail_campaign", {campaign_id: campaign.id, action}, (status, payload) => {
            this.busy = false
            if (status !== 200) return this.say(this._errorText(status === 403 ? "forbidden" : payload), true)
            this.data.campaigns[0] = payload
            this.renderStatus()
            this.poll()
        })
    }

    toggleDetails() {
        this.details = !this.details
        this.renderStatus()
    }

    /** While a send runs, its counts follow. */
    poll() {
        clearTimeout(this.pollTimer)
        if (this.campaign?.status !== "running") return
        this.pollTimer = setTimeout(async () => {
            if (!this.root || blocks[this.uuid] !== this) return
            try {
                const r = await fetch(`get_mail_campaign?campaign_id=${this.campaign.id}`, {credentials: "include"})
                if (r.ok) {
                    const campaign = this.data.campaigns[0] = await r.json()
                    // Over: the recipients' database got its "Mail envoyé le" dates (mail_worker.py)
                    if (campaign.status !== "running" && this.spec.mode === "database") this.view()?.load()
                    this.renderStatus()
                }
            } catch (e) { /* next time */ }
            this.poll()
        }, POLL_MS)
    }

    // ── For the templates ───────────────────────────────────────────────

    counts() {
        const c = this.campaign?.counts || {}
        return {
            sent: c.sent || 0,
            failed: c.failed || 0,
            skipped: (c.skipped || 0) + (c.cancelled || 0),
            unknown: c.unknown || 0,
            waiting: (c.queued || 0) + (c.retry || 0) + (c.sending || 0),
        }
    }

    date(text) {
        const date = text ? new Date(String(text).replace(" ", "T")) : null
        return date && !isNaN(date) ? date.toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"}) : ""
    }

    sendLabel(n) {
        return n === 1 ? _t("Envoyer à 1 personne") : _t("Envoyer à {n} personnes").replace("{n}", n)
    }
}

// The recipients' database changed: the counts follow
onTablesChanged((changed) => {
    for (const block of Object.values(blocks)) {
        if (block.spec.mode === "database" && changed.has(block.spec.database)) block.refresh()
    }
})

document.addEventListener("mousedown", (event) => {
    for (const block of Object.values(blocks)) {
        if (block.vars && !event.target.closest?.(".mail-vars")) block.closeVars()
    }
}, true)
