/**
 * The tables of the open note as formulas reach them: TABLE("id").B6 (DB("id").B6 is the same),
 * where id is a sheet's block uuid, a database's block uuid or a database's name. Sheets
 * (spreadsheet.mjs) and databases (database.mjs) say here when their values change; what shows
 * their values (note text, other sheets, database formula columns) listens.
 */
import global from "../framework/global.mjs"
import {FormulaError, PendingValue, ERRORS} from "./formulaEngine.mjs"

/**
 * {kind: "sheet" | "database", view} for a table id of a notes channel, or null. A view may still
 * be loading. Only that channel's tables: the views of a note left earlier (or of a conversation)
 * stay mounted, and a name must not reach another note's database.
 */
export function findTable(id, channelId) {
    if (!id || channelId === undefined || channelId === null) return null
    const here = (view) => view && !view.convId && String(view.channelId) === String(channelId)
    const sheets = global.state.spreadsheetViews || {}
    const sheet = Object.hasOwn(sheets, id) ? sheets[id] : null
    if (here(sheet)) return {kind: "sheet", view: sheet}
    const databases = global.state.databaseViews || {}
    const database = (Object.hasOwn(databases, id) ? databases[id] : null)
        || Object.values(databases).find(view => view?.database?.name === id && here(view))
    return here(database) ? {kind: "database", view: database} : null
}

const loaded = (table) => (table.kind === "sheet" ? table.view.id !== undefined : !!table.view.database)

// Cells being read across tables, innermost last: a sheet reading a database reading that sheet
// (each table guards its own cycles, not the ones through another table)
const reading = new Set()

/** read() → a cell of table `id`, or #CYCLE! when that cell is already being read below us. */
export function readAcross(id, ref, read) {
    const key = id + ":" + ref
    if (reading.has(key)) return ERRORS.CYCLE
    reading.add(key)
    try {
        return read()
    } finally {
        reading.delete(key)
    }
}

/**
 * A cell of a table of the open note: its value, "…" while the table loads, #REF! when there is
 * no such table.
 */
export function tableCell(id, ref) {
    const table = findTable(id, global.state.noteEditor?.channelId)
    if (!table) {
        // Not mounted yet (a block of the note being drawn), or a database known only by its name
        const blocks = global.state.noteEditor?.blocks || {}
        const tables = Object.entries(blocks).filter(([, b]) => b.type === "spreadsheet" || b.type === "database")
        const waiting = tables.some(([uuid, b]) => uuid === id
            || (b.type === "database" && !global.state.databaseViews?.[uuid]?.database))
        return waiting ? new PendingValue() : new FormulaError(ERRORS.REF)
    }
    if (!loaded(table)) return new PendingValue()
    const cell = String(ref).replaceAll("$", "").toUpperCase()
    if (table.kind === "sheet" && table.view.evaluatedCells?.[cell] !== undefined) return table.view.evaluatedCells[cell]
    return readAcross(table.view.blockUuid, cell,
        () => (table.kind === "sheet" ? table.view._resolveCell(cell) : table.view._resolveCellRef(cell)))
}

// ─── Changes ──────────────────────────────────────────────────────────

const listeners = new Set()
let changed = null   // id → kind, until the listeners run
let changedWave = 0  // how many changes led to this one
let runningWave = -1 // the wave whose listeners run now
// A sheet and a database reading each other draw each other again: a change goes this many
// tables away, then stops (a chain of tables longer than that follows on its next change)
const MAX_WAVES = 4

/** Values of a table changed (`ids`: what a formula may call it by). Listeners run once per task. */
export function tableChanged(ids, kind) {
    const wave = runningWave + 1   // a listener's own redraw is the next wave
    if (wave > MAX_WAVES) return
    if (!changed) {
        changed = new Map()
        changedWave = wave
        queueMicrotask(() => {
            const batch = changed
            changed = null
            runningWave = changedWave
            try {
                for (const listener of listeners) {
                    try {
                        listener(batch)
                    } catch (e) {
                        console.error(e)
                    }
                }
            } finally {
                runningWave = -1
            }
        })
    } else {
        changedWave = Math.max(changedWave, wave)
    }
    for (const id of ids) if (id) changed.set(String(id), kind)
}

/** listener(Map id → "sheet" | "database") after tables changed. */
export function onTablesChanged(listener) {
    listeners.add(listener)
}

/** Whether a formula's source may read one of these tables: it names it, quoted (TABLE("Tasks")). */
export const readsAny = (source, ids) => {
    const text = String(source ?? "")
    if (!text.includes("(")) return false
    for (const id of ids) if (text.includes('"' + id + '"') || text.includes("'" + id + "'")) return true
    return false
}
