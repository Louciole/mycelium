import global from "../framework/global.mjs";
import {xhr} from "../framework/templating.mjs";
import {
    evaluateFormula,
    colIndexToLetter,
    colLetterToIndex,
    expandRange,
    scanReferences,
} from "./formulaEngine.mjs";
import {findTable, readAcross, readsAny, tableChanged, onTablesChanged} from "./tables.mjs";

if (!global.state.spreadsheetViews) global.state.spreadsheetViews = {}
const SHEET_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i   // a block's id
if (!global.state.spreadsheetSnapshots) global.state.spreadsheetSnapshots = {}
if (!global.state.activeSpreadsheetFormulaEditor) global.state.activeSpreadsheetFormulaEditor = null
if (!global.state.spreadsheetSnapshotTtlMs) global.state.spreadsheetSnapshotTtlMs = 10000
if (!global.state.spreadsheetGlobalMouseCaptureBound) global.state.spreadsheetGlobalMouseCaptureBound = false

function _eventTargetElement(target) {
    if (!target) return null
    if (target.nodeType === 1) return target
    return target.parentElement || null
}

function _findActiveFormulaEditorView() {
    const active = global.state.activeSpreadsheetFormulaEditor
    if (active && active.blockUuid) {
        const source = global.state.spreadsheetViews?.[active.blockUuid]
        if (source && source.editingCell && source._isFormulaEditing()) return source
    }

    const views = global.state.spreadsheetViews || {}
    for (const blockUuid in views) {
        const view = views[blockUuid]
        if (view && view.editingCell && view._isFormulaEditing()) {
            global.state.activeSpreadsheetFormulaEditor = {
                blockUuid: view.blockUuid,
                cellRef: view.editingCell,
            }
            return view
        }
    }

    return null
}

function bindGlobalSpreadsheetMouseCapture() {
    if (global.state.spreadsheetGlobalMouseCaptureBound) return
    if (typeof document === 'undefined') return

    const captureRefPick = (event) => {
        const sourceView = _findActiveFormulaEditorView()
        if (!sourceView) return

        const targetEl = _eventTargetElement(event.target)
        if (!targetEl) return
        const cellEl = targetEl.closest('.sheet-cell[data-ref]')
        if (!cellEl) return

        const blockEl = cellEl.closest('[data-block-id]')
        const targetBlockUuid = blockEl ? blockEl.getAttribute('data-block-id') : null
        const targetRef = cellEl.getAttribute('data-ref')
        if (!targetBlockUuid || !targetRef) return

        if (targetBlockUuid === sourceView.blockUuid && targetRef === sourceView.editingCell) return

        sourceView.suppressBlurSave = true
        event.preventDefault()
        event.stopPropagation()
        sourceView.handleFormulaCellPick(targetRef, targetBlockUuid)
        setTimeout(() => {
            sourceView.suppressBlurSave = false
        }, 0)
    }

    document.addEventListener('pointerdown', captureRefPick, true)
    document.addEventListener('mousedown', captureRefPick, true)

    global.state.spreadsheetGlobalMouseCaptureBound = true
}

bindGlobalSpreadsheetMouseCapture()

// Cell formatting palettes. Text colors are solid; backgrounds are translucent
// (8-digit hex) so they read acceptably over both light and dark themes.
export const SHEET_TEXT_COLORS = [
    {label: 'Default', value: ''},
    {label: 'Red', value: '#e03131'},
    {label: 'Orange', value: '#e8590c'},
    {label: 'Green', value: '#2f9e44'},
    {label: 'Blue', value: '#1971c2'},
    {label: 'Purple', value: '#9c36b5'},
    {label: 'Gray', value: '#868e96'},
]

export const SHEET_BG_COLORS = [
    {label: 'None', value: ''},
    {label: 'Red', value: '#e0313133'},
    {label: 'Orange', value: '#f08c0033'},
    {label: 'Yellow', value: '#f5c21133'},
    {label: 'Green', value: '#2f9e4433'},
    {label: 'Blue', value: '#1971c233'},
    {label: 'Purple', value: '#9c36b533'},
    {label: 'Gray', value: '#86909633'},
]

const SHEET_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/

// Only ever let a plain hex literal reach an inline style attribute.
export function cleanSheetColor(value) {
    const v = String(value || '').trim()
    return SHEET_COLOR_RE.test(v) ? v : ''
}

const SHEET_ALIGNS = ['left', 'center', 'right']

// The cell content div is a flex container, so horizontal alignment is driven by
// justify-content, not text-align (which only affects the raw <input> editor).
const ALIGN_JUSTIFY = {left: 'flex-start', center: 'center', right: 'flex-end'}

export function cleanSheetAlign(value) {
    const v = String(value || '').trim().toLowerCase()
    return SHEET_ALIGNS.includes(v) ? v : ''
}

// "" means no decimal override; otherwise an int clamped to [0, 10].
export function cleanSheetDecimals(value) {
    if (value === '' || value === null || value === undefined) return ''
    const n = parseInt(value, 10)
    if (isNaN(n)) return ''
    return Math.max(0, Math.min(10, n))
}

// Minimal Google-Sheets-style toolbar glyphs (inline SVG, currentColor).
const ALIGN_ICONS = {
    left: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><g fill="currentColor"><rect x="2" y="3" width="12" height="1.6"/><rect x="2" y="7" width="8" height="1.6"/><rect x="2" y="11" width="10" height="1.6"/></g></svg>',
    center: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><g fill="currentColor"><rect x="2" y="3" width="12" height="1.6"/><rect x="4" y="7" width="8" height="1.6"/><rect x="3" y="11" width="10" height="1.6"/></g></svg>',
    right: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><g fill="currentColor"><rect x="2" y="3" width="12" height="1.6"/><rect x="6" y="7" width="8" height="1.6"/><rect x="4" y="11" width="10" height="1.6"/></g></svg>',
}

export function computeResizedWidth(startWidth, deltaX, minWidth = 80, maxWidth = 800) {
    const width = Math.round(Number(startWidth || 0) + Number(deltaX || 0))
    return Math.max(minWidth, Math.min(maxWidth, width))
}

export function shiftColumnWidthsMap(widths, insertCol, deleteCol, nextCols, defaultWidth = 120) {
    const oldWidths = widths || {}
    const next = {}

    for (const key in oldWidths) {
        const parsed = parseInt(key, 10)
        if (isNaN(parsed)) continue

        let idx = parsed
        if (insertCol !== null && idx >= insertCol) idx += 1
        if (deleteCol !== null) {
            if (idx === deleteCol) continue
            if (idx > deleteCol) idx -= 1
        }

        if (idx >= 0 && idx < nextCols) {
            next[idx] = oldWidths[key]
        }
    }

    if (insertCol !== null && insertCol >= 0 && insertCol < nextCols) {
        const source = oldWidths[insertCol] ?? oldWidths[insertCol - 1] ?? defaultWidth
        next[insertCol] = source
    }

    return next
}

/**
 * What a structure operation of the cell menu does at `at` ({col, row}):
 * {insertCol, insertRow, deleteCol, deleteRow} (null: not that one), null for an unknown op.
 * The same as save_spreadsheet_structure (routes/spreadsheets.py).
 */
export function structureShift(op, at) {
    const shift = {insertCol: null, insertRow: null, deleteCol: null, deleteRow: null}
    if (op === 'add-col-left') shift.insertCol = at.col
    else if (op === 'add-col-right') shift.insertCol = at.col + 1
    else if (op === 'add-row-top') shift.insertRow = at.row
    else if (op === 'add-row-bottom') shift.insertRow = at.row + 1
    else if (op === 'delete-col') shift.deleteCol = at.col
    else if (op === 'delete-row') shift.deleteRow = at.row
    else return null
    return shift
}

/** Where the cell at (col, row) goes with a structureShift: [col, row], null if deleted. */
export function shiftCell(col, row, {insertCol, insertRow, deleteCol, deleteRow}) {
    if (insertCol !== null && col >= insertCol) col += 1
    if (insertRow !== null && row >= insertRow) row += 1
    if (col === deleteCol || row === deleteRow) return null
    if (deleteCol !== null && col > deleteCol) col -= 1
    if (deleteRow !== null && row > deleteRow) row -= 1
    return [col, row]
}

export function insertReferenceAtSelection(text, ref, selectionStart, selectionEnd) {
    const current = String(text ?? '')
    const start = Math.max(0, Math.min(current.length, selectionStart ?? current.length))
    const end = Math.max(start, Math.min(current.length, selectionEnd ?? start))
    return {
        value: current.slice(0, start) + ref + current.slice(end),
        caret: start + ref.length
    }
}

export function canInsertReferenceAtSelection(text, selectionStart, selectionEnd) {
    const current = String(text ?? '')
    const start = Math.max(0, Math.min(current.length, selectionStart ?? current.length))
    const end = Math.max(start, Math.min(current.length, selectionEnd ?? start))

    const trimmed = current.trimStart()
    if (!trimmed.startsWith('=')) return false

    // Replacing an explicit selection is always valid.
    if (start !== end) return true

    const left = current.slice(0, start).replace(/\s+$/, '')
    const right = current.slice(end).replace(/^\s+/, '')

    // Formula start and function args contexts.
    if (left === '=' || left.endsWith('(')) return true

    // Allow insertion after operators/separators, including ':' and comparisons.
    if (!/[+\-*/^,:&<>=!]$/.test(left)) return false

    // Block invalid concatenations like "=A2+1C3".
    if (right !== '' && !/^[+\-*/^),:%&<>=!]/.test(right)) return false

    return true
}

/** The cells a formula ("=…") refers to: {local: Set, external: {uuid: Set}} (formulaEngine.scanReferences). */
export function parseFormulaReferences(formula, currentBlockUuid = null) {
    const refs = { local: new Set(), external: {} }
    if (!formula || typeof formula !== 'string') return refs

    const trimmed = formula.trim()
    if (!trimmed.startsWith('=')) return refs

    for (const ref of scanReferences(trimmed.slice(1))) {
        const cells = ref.to ? expandRange(ref.from + ':' + ref.to) : [ref.from]
        const target = ref.table && ref.table !== currentBlockUuid
            ? (refs.external[ref.table] ||= new Set())
            : refs.local
        for (const cell of cells) target.add(cell)
    }
    return refs
}

export class SpreadsheetView {
    constructor(blockUuid, channelId, containerEl, convId = null) {
        this.blockUuid = blockUuid
        this.channelId = channelId
        this.convId = convId
        this.containerEl = containerEl

        this.rows = 3
        this.cols = 2
        this.cells = {} // { "A1": "value", "B2": "=SUM(A1:A2)" }
        this.cellFormats = {} // { "A1": { color: "#e03131", bg: "#1971c233" } }
        this.evaluatedCells = {} // { "A1": "computed_value" }

        this.editingCell = null // e.g., "A1"
        this.suppressBlurSave = false
        this.liveEditValue = ''
        this.blurIgnoreRef = null
        this.contextMenuEl = null
        this._closeContextMenuHandler = null
        this.longPressTimer = null
        this.suppressNextClick = false
        this.defaultColWidth = 120
        this.minColWidth = 80
        this.maxColWidth = 800
        this.colWidths = {}
        this.isResizingCol = false
        this.resizingColIndex = null
        this.resizeStartX = 0
        this.resizeStartWidth = this.defaultColWidth
        this.externalEvalCache = {}
        this._viewEl = null
        // Requests on their way (writes, reads): changes others make meanwhile wait for them (_settled)
        this._inFlight = 0
        this._stale = false

        this.load()
    }

    get placeParam() {
        return this.convId ? "conv_id=" + this.convId : "channel=" + this.channelId
    }

    load() {
        const container = this.containerEl.querySelector('.spreadsheet-view') || this.containerEl
        container.innerHTML = '<div class="sheet-loading">Loading…</div>'
        this._fetch((data) => {
            this.id = data.id
            this._setData(data)
            container.innerHTML = this.render()
            this._viewEl = container
            // Let sibling sheets that cross-reference this one refresh now that we're loaded.
            this._notifyDependentViews()
        }, () => {
            container.innerHTML = '<div class="sheet-error">Failed to load spreadsheet</div>'
        })
    }

    // ─── Live changes ─────────────────────────────────────────────────
    //
    // A sheet of a notes channel is not in the note's CRDT: its content stays in its own tables,
    // and every change saved there is announced to the note's viewers (note_sheet, this tab's
    // own included), in the order the server read them (routes/spreadsheets.py _announce_sheet).
    // Applied in that order they leave every tab on what is stored. A tab with requests on
    // their way doesn't apply what others did (it may be older than its own edits): it reads
    // the sheet again once they are all answered.

    /** The sheet as stored, read from the server (counted as on its way, like a write). */
    _fetch(onData, onError = () => {}) {
        this._inFlight++
        const req = xhr("get_spreadsheet_content?" + this.placeParam + "&block_uuid=" + this.blockUuid, () => {
            if (req.status !== 200) return onError()
            onData(JSON.parse(req.responseText))
        }, "GET")
        req.addEventListener('loadend', () => this._settled())
    }

    /** A change sent to the server; refused, the sheet is read again to drop it. */
    _write(endpoint, params, onload = () => {}) {
        this._inFlight++
        let url = "/" + endpoint + "?" + this.placeParam + "&spreadsheet_id=" + this.id
            + "&client_id=" + encodeURIComponent(global.state.clientID ?? '')
        for (const key in params) url += "&" + key + "=" + encodeURIComponent(String(params[key]))
        const req = xhr(url, onload, "POST")
        req.addEventListener('loadend', () => {
            if (req.status !== 200) this._stale = true
            window.handleTimeoutError?.(req)   // timed out (its notification missed): read-only now
            this._settled()
        })
        return req
    }

    _settled() {
        this._inFlight--
        if (!this._inFlight && this._stale) this.resync()
    }

    _setData(data) {
        this.rows = data.rows || 3
        this.cols = data.cols || 2
        this.cells = data.cells || {}
        this.cellFormats = data.cell_formats || {}
        this.colWidths = data.col_widths || {}
        this._normalizeColumnWidths()
        this._updateOwnSnapshotCache()
        this.evaluateAll()
    }

    /** Read the sheet again (changes that move cells around, ones this tab missed, a refused write). */
    resync() {
        if (this._inFlight) {   // the first load too: what it read may predate the change
            this._stale = true
            return
        }
        this._stale = false
        if (this.id === undefined) return   // its load failed: nothing to read again
        this._fetch((data) => {
            this._setData(data)
            this._repaint()
            this._notifyDependentViews()
        })
    }

    /** A change saved in this sheet (note_sheet); `own`: made by this tab. */
    onRemoteChange(change, own) {
        // Rows / columns added or removed: done here at once (the cell being typed in moves with
        // them, in their order), then the sheet is read again for what the server made of them
        if (change.kind === 'structure' && !own) this._applyStructureOperationLocal(change.op, change.ref, true)
        if (this._inFlight) {
            if (!own) this._stale = true   // this tab's own: what it sent says the same, or newer
            return
        }
        if (change.kind === 'cell') {
            const ref = this._normalizeRef(change.ref)
            if (change.value) this.cells[ref] = change.value
            else delete this.cells[ref]
            if (change.format) this.cellFormats[ref] = change.format
            else delete this.cellFormats[ref]
            this._updateOwnSnapshotCache()
            this.evaluateAll()
            this._repaint()
            this._notifyDependentViews()
        } else if (change.kind === 'width') {
            if (change.width) this._setColWidth(change.col, change.width)
            else delete this.colWidths[change.col]
            this._applyColWidthToDom(change.col, this._getColWidth(change.col))
        } else {
            this.resync()
        }
    }

    /** The cell being typed in is dropped (the sheet became read-only): nothing of it is saved. */
    cancelEdit() {
        const input = this._getInput()
        if (input) input.onblur = null
        this.editingCell = null
        this.liveEditValue = ''
        this._clearFormulaEditorIfOwned()
    }

    /**
     * Paint the sheet again. The cell being typed in keeps its text, caret and focus: the old
     * input goes without its blur (that would save the edit), the new one takes its place.
     */
    _repaint() {
        const container = this._viewEl
        if (!container) return
        const input = this._getInput()
        if (!input) {
            container.innerHTML = this.render()
            return
        }
        const {value, selectionStart, selectionEnd} = input
        const focused = document.activeElement === input
        input.onblur = null
        container.innerHTML = this.render()
        const next = this._getInput()
        if (!next) {
            // Its row or column was deleted: the edit goes with it
            this.editingCell = null
            this.liveEditValue = ''
            this._clearFormulaEditorIfOwned()
            return
        }
        next.value = value
        if (focused) {
            next.focus()
            next.setSelectionRange(selectionStart, selectionEnd)
        }
        this.updateReferenceHighlights()
    }

    _normalizeRef(ref) {
        return String(ref || '').trim().toUpperCase()
    }

    _isFormulaLike(value) {
        const v = String(value || '')
        return v.startsWith('=') || v.startsWith('{{')
    }

    _toPrimitive(value) {
        const num = parseFloat(value)
        return isNaN(num) ? value : num
    }

    _readMountedSnapshot(sheetBlockUuid) {
        const view = global.state.spreadsheetViews?.[sheetBlockUuid]
        // Guard: view must be fully loaded (id is set by load() callback).
        // An in-progress view would return stale empty cells and poison the snapshot cache.
        if (!view || view.id === undefined) return null
        return {
            block_uuid: view.blockUuid,
            cells: view.cells || {},
            rows: view.rows || 0,
            cols: view.cols || 0,
            cached_at: Date.now(),
        }
    }

    _loadSnapshotFromServer(sheetBlockUuid) {
        const req = xhr(
            '/get_spreadsheet_snapshot?channel=' + this.channelId + '&block_uuid=' + encodeURIComponent(sheetBlockUuid),
            () => {},
            'GET',
            false
        )

        if (req.status !== 200) return null
        try {
            const data = JSON.parse(req.responseText || '{}')
            if (!data || typeof data !== 'object') return null
            return {
                block_uuid: data.block_uuid,
                cells: data.cells || {},
                rows: data.rows || 0,
                cols: data.cols || 0,
                cached_at: Date.now(),
            }
        } catch (_) {
            return null
        }
    }

    _getSnapshot(sheetBlockUuid) {
        const mounted = this._readMountedSnapshot(sheetBlockUuid)
        if (mounted) {
            global.state.spreadsheetSnapshots[sheetBlockUuid] = mounted
            return mounted
        }

        const cached = global.state.spreadsheetSnapshots[sheetBlockUuid]
        if (cached) {
            const age = Date.now() - Number(cached.cached_at || 0)
            if (age <= Number(global.state.spreadsheetSnapshotTtlMs || 10000)) {
                return cached
            }
        }

        const fetched = this._loadSnapshotFromServer(sheetBlockUuid)
        if (fetched) {
            global.state.spreadsheetSnapshots[sheetBlockUuid] = fetched
            return fetched
        }

        return null
    }

    _updateOwnSnapshotCache() {
        global.state.spreadsheetSnapshots[this.blockUuid] = {
            block_uuid: this.blockUuid,
            cells: this.cells || {},
            rows: this.rows || 0,
            cols: this.cols || 0,
            cached_at: Date.now(),
        }
    }

    // ─── Evaluation ───────────────────────────────────────────────────

    _resolveCell(ref, sheetBlockUuid = null, evalState = null) {
        const targetSheet = sheetBlockUuid || this.blockUuid
        const normalizedRef = this._normalizeRef(ref)
        if (!normalizedRef) return ''

        const state = evalState || { trail: new Set(), memo: {} }
        const key = targetSheet + ':' + normalizedRef
        if (state.trail.has(key)) return '#CYCLE!'
        if (Object.prototype.hasOwnProperty.call(state.memo, key)) return state.memo[key]

        state.trail.add(key)
        let result = ''
        try {
            const database = targetSheet === this.blockUuid || this.convId ? null : findTable(targetSheet, this.channelId)
            if (targetSheet === this.blockUuid) {
                result = this._resolveLocalCell(normalizedRef, state)
            } else if (database?.kind === 'database') {
                // TABLE("database uuid or name").B2: its row 2 in the order it shows
                result = database.view.database
                    ? readAcross(database.view.blockUuid, normalizedRef, () => database.view._resolveCellRef(normalizedRef))
                    : '#REF!'
            } else {
                // Only use a live view if it has fully loaded (id set by load() callback).
                // A half-initialized view has empty cells and would give worse results than
                // the snapshot/server fallback. When B finishes loading it calls
                // _notifyDependentViews() so this sheet will re-evaluate with live data.
                const mounted = global.state.spreadsheetViews?.[targetSheet]
                if (mounted && mounted.id !== undefined) {
                    result = mounted._resolveLocalCell(normalizedRef, state)
                } else if (!SHEET_UUID.test(targetSheet)) {
                    result = '#REF!'   // TABLE("Taks"): no table of that name, nothing to fetch
                } else {
                    result = this._resolveSnapshotCell(targetSheet, normalizedRef, state)
                }
            }
        } finally {
            state.trail.delete(key)
        }

        state.memo[key] = result
        return result
    }

    _resolveLocalCell(ref, evalState) {
        // Keep direct lookups fast when called outside a full evaluation state.
        if (!evalState && this.evaluatedCells[ref] !== undefined) {
            return this.evaluatedCells[ref]
        }

        const raw = this.cells[ref]
        if (raw === undefined || raw === null) return ''

        if (this._isFormulaLike(raw)) {
            try {
                const result = evaluateFormula(String(raw), (r, tableId) => this._resolveCell(r, tableId || this.blockUuid, evalState))
                return result
            } catch (_) {
                return '#ERROR'
            }
        }

        return this._toPrimitive(raw)
    }

    _resolveSnapshotCell(sheetBlockUuid, ref, evalState) {
        const cacheKey = sheetBlockUuid + ':' + ref
        if (this.externalEvalCache[cacheKey] !== undefined) {
            return this.externalEvalCache[cacheKey]
        }

        const snapshot = this._getSnapshot(sheetBlockUuid)
        if (!snapshot || !snapshot.cells) {
            // Do NOT cache this: the target sheet may simply not be loaded yet.
            // The next evaluateAll() (triggered by _notifyDependentViews) will retry.
            return '#REF!'
        }

        const raw = snapshot.cells[ref]
        if (raw === undefined || raw === null) return ''

        if (this._isFormulaLike(raw)) {
            try {
                const computed = evaluateFormula(String(raw), (r, tableId) => this._resolveCell(r, tableId || sheetBlockUuid, evalState))
                this.externalEvalCache[cacheKey] = computed
                return computed
            } catch (_) {
                this.externalEvalCache[cacheKey] = '#ERROR'
                return '#ERROR'
            }
        }

        const primitive = this._toPrimitive(raw)
        this.externalEvalCache[cacheKey] = primitive
        return primitive
    }

    /**
     * Re-evaluate this view if it holds any reference to `changedUuid`.
     * Called by `_notifyDependentViews` whenever another sheet's data changes.
     */
    _reevaluateIfReferencing(changedUuid) {
        // Fast path: we already evaluated at least one cell from that sheet.
        const hasCachedRef = Object.keys(this.externalEvalCache)
            .some(k => k.startsWith(changedUuid + ':'))
        if (!hasCachedRef) {
            // Slower path: scan formula strings for the UUID token.
            const hasFormulaRef = Object.values(this.cells)
                .some(cell => typeof cell === 'string' && cell.includes(changedUuid))
            if (!hasFormulaRef) return
        }
        this._evaluateAgain()
    }

    /** Values changed by what this sheet reads: shown again, and what reads this sheet follows. */
    _evaluateAgain() {
        this.evaluateAll()
        if (this._viewEl && !this.editingCell) this._viewEl.innerHTML = this.render()
        tableChanged([this.blockUuid], 'sheet')   // note text reading a sheet that reads another
    }

    /** Re-evaluate this view if a formula calls a function (`call`: a RegExp) whose data just came (DASHBOARD). */
    reevaluateIfCalling(call) {
        if (this.id === undefined) return
        if (!Object.values(this.cells).some(cell => typeof cell === 'string' && call.test(cell))) return
        this._evaluateAgain()
    }

    /**
     * Notify all other mounted spreadsheet views that this sheet's data changed.
     * Any view that references this sheet's UUID will re-evaluate and re-render.
     */
    _notifyDependentViews() {
        const views = global.state.spreadsheetViews || {}
        for (const uuid in views) {
            if (uuid === this.blockUuid) continue
            const view = views[uuid]
            // Only notify fully-loaded views (id is set after load() completes).
            if (view && view.id !== undefined) view._reevaluateIfReferencing(this.blockUuid)
        }
        tableChanged([this.blockUuid], 'sheet')   // note text, database formula columns (tables.mjs)
    }

    evaluateAll() {
        this.evaluatedCells = {}
        this.externalEvalCache = {}

        const evalState = {
            trail: new Set(),
            memo: {}
        }

        for (const ref in this.cells) {
            this.evaluatedCells[ref] = this._resolveCell(ref, this.blockUuid, evalState)
        }
    }

    // ─── Rendering ────────────────────────────────────────────────────

    render() {
        const activeView = this._getActiveFormulaEditorView()
        const parsedRefs = activeView ? parseFormulaReferences(activeView.liveEditValue, activeView.blockUuid) : null
        const highlighted = this._highlightedRefsFor(activeView, parsedRefs)

        let html = '<div class="spreadsheet-wrapper"><table class="sheet-table">'
        html += '<colgroup>'
        html += '<col style="width:40px; min-width:40px;" />'
        for (let c = 0; c < this.cols; c++) {
            const width = this._getColWidth(c)
            html += '<col data-col-index="' + c + '" style="width:' + width + 'px; min-width:' + width + 'px;" />'
        }
        html += '</colgroup>'

        // Header row (A, B, C...)
        html += '<thead><tr><th class="sheet-corner"></th>'
        for (let c = 0; c < this.cols; c++) {
            html += '<th>' + colIndexToLetter(c)
            html += '<div class="sheet-col-resizer" '
            html += 'onmousedown="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].startColResize(event, ' + c + ')"></div>'
            html += '</th>'
        }
        html += '</tr></thead>'

        html += '<tbody>'
        for (let r = 1; r <= this.rows; r++) {
            html += '<tr>'
            html += '<td class="sheet-row-header">' + r + '</td>'
            for (let c = 0; c < this.cols; c++) {
                const ref = colIndexToLetter(c) + r
                const isHighlighted = !!(highlighted && highlighted.has(ref))
                const classes = 'sheet-cell' + (this.editingCell === ref ? ' editing' : '') + (isHighlighted ? ' sheet-ref-highlight' : '')
                const fmt = this.cellFormats[ref]
                const bgColor = fmt ? cleanSheetColor(fmt.bg) : ''
                const textColor = fmt ? cleanSheetColor(fmt.color) : ''
                const align = fmt ? cleanSheetAlign(fmt.align) : ''
                const tdStyle = bgColor ? ' style="background-color:' + bgColor + '"' : ''
                const contentStyleParts = []
                const inputStyleParts = []
                if (textColor) {
                    contentStyleParts.push('color:' + textColor)
                    inputStyleParts.push('color:' + textColor)
                }
                if (align) {
                    contentStyleParts.push('justify-content:' + ALIGN_JUSTIFY[align])
                    inputStyleParts.push('text-align:' + align)
                }
                const contentStyle = contentStyleParts.length ? ' style="' + contentStyleParts.join(';') + '"' : ''
                const inputStyle = inputStyleParts.length ? ' style="' + inputStyleParts.join(';') + '"' : ''
                html += '<td class="' + classes + '"' + tdStyle + ' data-ref="' + ref + '" '
                html += 'onmousedown="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].onCellMouseDown(event, \'' + ref + '\')" '
                html += 'oncontextmenu="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].onCellContextMenu(event, \'' + ref + '\')" '
                html += 'ontouchstart="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].onCellTouchStart(event, \'' + ref + '\')" '
                html += 'ontouchend="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].onCellTouchEnd()" '
                html += 'ontouchmove="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].onCellTouchMove()" '
                html += 'onclick="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].onCellClick(event, \'' + ref + '\')">'
                
                if (this.editingCell === ref) {
                    html += '<input id="sheet-input-' + this.blockUuid + '" type="text"' + inputStyle + ' value="' + this._esc(this.cells[ref] || '') + '" '
                    html += 'oninput="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].handleInput(event)" '
                    html += 'onblur="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].handleInputBlur(\'' + ref + '\', this.value)" '
                    html += 'onkeydown="global.state.spreadsheetViews[\'' + this.blockUuid + '\'].handleKeyDown(event, \'' + ref + '\')" />'
                } else {
                    const val = this.evaluatedCells[ref] !== undefined ? this.evaluatedCells[ref] : (this.cells[ref] || '')
                    const shown = this._formatDisplayValue(ref, val)
                    html += '<div class="sheet-cell-content"' + contentStyle + ' title="' + this._esc(this.cells[ref] || '') + '">' + this._esc(shown) + '</div>'
                }
                
                html += '</td>'
            }
            html += '</tr>'
        }

        html += '</tbody></table></div>'

        return html
    }

    _esc(str) {
        if (str === null || str === undefined) return ''
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    }

    // Display-only rounding: never mutates the stored value or what formulas see.
    _formatDisplayValue(ref, val) {
        const fmt = this.cellFormats[ref]
        if (!fmt) return val
        const decimals = cleanSheetDecimals(fmt.decimals)
        if (decimals === '') return val
        if (val === '' || val === null || val === undefined) return val
        const num = typeof val === 'number' ? val : Number(String(val).trim())
        if (!Number.isFinite(num)) return val
        return num.toFixed(decimals)
    }

    // Decimal count a +/- step should start from when no override is set yet.
    _inferDisplayedDecimals(ref) {
        const val = this.evaluatedCells[ref] !== undefined ? this.evaluatedCells[ref] : (this.cells[ref] || '')
        const num = typeof val === 'number' ? val : Number(String(val).trim())
        if (val === '' || !Number.isFinite(num)) return 0
        const parts = String(num).split('.')
        return parts[1] ? Math.min(10, parts[1].length) : 0
    }

    _stepDecimals(ref, delta) {
        const fmt = this.cellFormats[ref]
        const current = fmt ? cleanSheetDecimals(fmt.decimals) : ''
        const base = current === '' ? this._inferDisplayedDecimals(ref) : current
        const next = Math.max(0, Math.min(10, base + delta))
        this.setCellFormat(ref, {decimals: next})
    }

    _persistColumnWidth(colIdx) {
        const width = this._getColWidth(colIdx)
        this._write("save_spreadsheet_col_width", {col_idx: colIdx, width})
    }

    _normalizeColumnWidths() {
        const normalized = {}
        for (let c = 0; c < this.cols; c++) {
            const w = Number(this.colWidths[c])
            if (!isNaN(w)) {
                normalized[c] = computeResizedWidth(w, 0, this.minColWidth, this.maxColWidth)
            }
        }
        this.colWidths = normalized
    }

    _getColWidth(colIdx) {
        const width = Number(this.colWidths[colIdx])
        if (isNaN(width)) return this.defaultColWidth
        return computeResizedWidth(width, 0, this.minColWidth, this.maxColWidth)
    }

    _setColWidth(colIdx, width) {
        this.colWidths[colIdx] = computeResizedWidth(width, 0, this.minColWidth, this.maxColWidth)
    }

    _applyColWidthToDom(colIdx, width) {
        const container = this._viewEl
        if (!container) return
        const col = container.querySelector(`.sheet-table col[data-col-index="${colIdx}"]`)
        if (!col) return
        const px = computeResizedWidth(width, 0, this.minColWidth, this.maxColWidth) + 'px'
        col.style.width = px
        col.style.minWidth = px
    }

    /** Sheet of a notes channel where edit-notes is denied (access.mjs): look, don't touch. */
    _readOnly() {
        return !this.convId && !window.canEditNotes(this.channelId)
    }

    startColResize(event, colIdx) {
        if (this._readOnly()) return
        event.preventDefault()
        event.stopPropagation()
        this.closeContextMenu()

        this.isResizingCol = true
        this.resizingColIndex = colIdx
        this.resizeStartX = event.clientX
        this.resizeStartWidth = this._getColWidth(colIdx)

        if (!this._onColResizeMoveBound) {
            this._onColResizeMoveBound = (e) => this._onColResizeMove(e)
            this._onColResizeEndBound = () => this._onColResizeEnd()
        }

        document.addEventListener('mousemove', this._onColResizeMoveBound)
        document.addEventListener('mouseup', this._onColResizeEndBound)
        document.body.classList.add('sheet-col-resizing')
    }

    _onColResizeMove(event) {
        if (!this.isResizingCol) return
        const nextWidth = computeResizedWidth(
            this.resizeStartWidth,
            event.clientX - this.resizeStartX,
            this.minColWidth,
            this.maxColWidth
        )
        this._setColWidth(this.resizingColIndex, nextWidth)
        this._applyColWidthToDom(this.resizingColIndex, nextWidth)
    }

    _onColResizeEnd() {
        if (!this.isResizingCol) return
        const resizedCol = this.resizingColIndex
        this.isResizingCol = false
        this.resizingColIndex = null
        document.removeEventListener('mousemove', this._onColResizeMoveBound)
        document.removeEventListener('mouseup', this._onColResizeEndBound)
        document.body.classList.remove('sheet-col-resizing')
        if (resizedCol !== null) this._persistColumnWidth(resizedCol)
    }

    // ─── Interaction ──────────────────────────────────────────────────

    _getInput() {
        return document.getElementById('sheet-input-' + this.blockUuid)
    }

    _isFormulaEditing() {
        if (!this.editingCell) return false
        const input = this._getInput()
        return !!(input && String(input.value || '').trim().startsWith('='))
    }

    _clearFormulaEditorIfOwned() {
        const current = global.state.activeSpreadsheetFormulaEditor
        if (current && current.blockUuid === this.blockUuid) {
            global.state.activeSpreadsheetFormulaEditor = null
        }
    }

    _syncGlobalFormulaEditorState(value) {
        const formulaValue = String(value ?? this.liveEditValue ?? '')
        const active = this.editingCell && formulaValue.trim().startsWith('=')
        if (active) {
            global.state.activeSpreadsheetFormulaEditor = {
                blockUuid: this.blockUuid,
                cellRef: this.editingCell,
            }
        } else {
            this._clearFormulaEditorIfOwned()
        }
    }

    _getActiveFormulaEditorView() {
        const current = global.state.activeSpreadsheetFormulaEditor
        if (current && current.blockUuid) {
            const view = global.state.spreadsheetViews?.[current.blockUuid]
            if (view && view.editingCell && view._isFormulaEditing()) {
                return view
            }
        }

        // Recovery path when global pointer is stale: scan mounted sheets.
        const views = global.state.spreadsheetViews || {}
        for (const blockUuid in views) {
            const view = views[blockUuid]
            if (view && view.editingCell && view._isFormulaEditing()) {
                global.state.activeSpreadsheetFormulaEditor = {
                    blockUuid: view.blockUuid,
                    cellRef: view.editingCell,
                }
                return view
            }
        }

        if (current && current.blockUuid === this.blockUuid) this._clearFormulaEditorIfOwned()
        return null
    }

    _highlightedRefsFor(activeView, refs) {
        if (!activeView || !refs) return null
        if (activeView.blockUuid === this.blockUuid) return refs.local
        return refs.external[this.blockUuid] || null
    }

    updateReferenceHighlights() {
        const views = global.state.spreadsheetViews || {}
        const activeView = this._getActiveFormulaEditorView()
        const refs = activeView ? parseFormulaReferences(activeView.liveEditValue, activeView.blockUuid) : null

        for (const blockUuid in views) {
            const view = views[blockUuid]
            const container = view._viewEl
            if (!container) continue

            const highlighted = view._highlightedRefsFor(activeView, refs)
            container.querySelectorAll('.sheet-cell[data-ref]').forEach(cell => {
                cell.classList.toggle('sheet-ref-highlight', !!(highlighted && highlighted.has(cell.dataset.ref)))
            })
        }
    }

    handleInput(event) {
        this.liveEditValue = String(event?.target?.value || '')
        this._syncGlobalFormulaEditorState(this.liveEditValue)
        this.updateReferenceHighlights()
    }

    onCellMouseDown(event, ref) {
        if (event.defaultPrevented) return
        const activeEditor = this._getActiveFormulaEditorView()
        if (activeEditor && (activeEditor.blockUuid !== this.blockUuid || activeEditor.editingCell !== ref)) {
            event.preventDefault()
            event.stopPropagation()

            // Prevent blur-commit while selecting refs from another sheet.
            activeEditor.suppressBlurSave = true
            activeEditor.handleFormulaCellPick(ref, this.blockUuid)
            setTimeout(() => {
                activeEditor.suppressBlurSave = false
            }, 0)
            return
        }

        // When switching cells while editing, blur may re-render before click fires.
        // Commit on mousedown so the clicked cell becomes the next active editor.
        if (this.editingCell && ref !== this.editingCell && !this._isFormulaEditing()) {
            const input = this._getInput()
            if (input) {
                event.preventDefault()
                event.stopPropagation()
                this.suppressNextClick = true
                this._commitEdit(this.editingCell, input.value, ref)
                return
            }
        }

        if (!this._isFormulaEditing() || ref === this.editingCell) return
        this.suppressBlurSave = true
        event.preventDefault()
        event.stopPropagation()
        this.handleFormulaCellPick(ref)
        setTimeout(() => {
            this.suppressBlurSave = false
        }, 0)
    }

    onCellClick(event, ref) {
        const activeEditor = this._getActiveFormulaEditorView()
        if (activeEditor && activeEditor.blockUuid !== this.blockUuid) {
            event.preventDefault()
            event.stopPropagation()
            return
        }

        if (this.suppressNextClick) {
            this.suppressNextClick = false
            event.preventDefault()
            event.stopPropagation()
            return
        }
        if (this._isFormulaEditing() && ref !== this.editingCell) {
            event.preventDefault()
            event.stopPropagation()
            return
        }
        this.startEdit(ref)
    }

    onCellContextMenu(event, ref) {
        event.preventDefault()
        event.stopPropagation()
        this.openCellContextMenu(ref, event.clientX, event.clientY)
    }

    onCellTouchStart(event, ref) {
        if (!event.touches || event.touches.length !== 1) return
        const touch = event.touches[0]
        const x = touch.clientX
        const y = touch.clientY
        clearTimeout(this.longPressTimer)
        this.longPressTimer = setTimeout(() => {
            this.suppressNextClick = true
            this.openCellContextMenu(ref, x, y)
        }, 500)
    }

    onCellTouchMove() {
        clearTimeout(this.longPressTimer)
    }

    onCellTouchEnd() {
        clearTimeout(this.longPressTimer)
    }

    closeContextMenu() {
        if (this.contextMenuEl) {
            this.contextMenuEl.remove()
            this.contextMenuEl = null
        }
        if (this._closeContextMenuHandler) {
            document.removeEventListener('click', this._closeContextMenuHandler)
            document.removeEventListener('contextmenu', this._closeContextMenuHandler)
            this._closeContextMenuHandler = null
        }
    }

    _buildColorRow(menu, label, kind, ref, palette) {
        const row = document.createElement('div')
        row.className = 'sheet-color-row'

        const caption = document.createElement('span')
        caption.className = 'sheet-color-label'
        caption.textContent = label
        row.appendChild(caption)

        const current = this.cellFormats[ref] ? (this.cellFormats[ref][kind] || '') : ''

        palette.forEach(entry => {
            const swatch = document.createElement('button')
            swatch.type = 'button'
            swatch.className = 'sheet-color-swatch'
            swatch.title = entry.label
            if (entry.value === '') {
                swatch.classList.add('is-none')
            } else {
                swatch.style.background = entry.value
            }
            if ((current || '') === entry.value) swatch.classList.add('is-selected')
            swatch.onclick = (e) => {
                e.preventDefault()
                e.stopPropagation()
                this.closeContextMenu()
                this.setCellFormat(ref, {[kind]: entry.value})
            }
            row.appendChild(swatch)
        })

        menu.appendChild(row)
    }

    _buildAlignRow(menu, ref) {
        const row = document.createElement('div')
        row.className = 'sheet-color-row sheet-align-row'

        const caption = document.createElement('span')
        caption.className = 'sheet-color-label'
        caption.textContent = 'Align'
        row.appendChild(caption)

        const current = this.cellFormats[ref] ? cleanSheetAlign(this.cellFormats[ref].align) : ''

        SHEET_ALIGNS.forEach(value => {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'sheet-tool-btn'
            btn.title = 'Align ' + value
            btn.innerHTML = ALIGN_ICONS[value]
            if (current === value) btn.classList.add('is-selected')
            btn.onclick = (e) => {
                e.preventDefault()
                e.stopPropagation()
                this.closeContextMenu()
                // Clicking the active alignment clears it back to default.
                this.setCellFormat(ref, {align: current === value ? '' : value})
            }
            row.appendChild(btn)
        })

        menu.appendChild(row)
    }

    _buildDecimalsRow(menu, ref) {
        const row = document.createElement('div')
        row.className = 'sheet-color-row sheet-align-row'

        const caption = document.createElement('span')
        caption.className = 'sheet-color-label'
        caption.textContent = 'Decimals'
        row.appendChild(caption)

        const dec = document.createElement('button')
        dec.type = 'button'
        dec.className = 'sheet-tool-btn'
        dec.title = 'Decrease decimal places'
        dec.textContent = '.0←'
        dec.onclick = (e) => {
            e.preventDefault()
            e.stopPropagation()
            this.closeContextMenu()
            this._stepDecimals(ref, -1)
        }
        row.appendChild(dec)

        const inc = document.createElement('button')
        inc.type = 'button'
        inc.className = 'sheet-tool-btn'
        inc.title = 'Increase decimal places'
        inc.textContent = '.00→'
        inc.onclick = (e) => {
            e.preventDefault()
            e.stopPropagation()
            this.closeContextMenu()
            this._stepDecimals(ref, 1)
        }
        row.appendChild(inc)

        menu.appendChild(row)
    }

    setCellFormat(ref, changes) {
        const prev = this.cellFormats[ref] || {}
        const next = {
            color: cleanSheetColor('color' in changes ? changes.color : prev.color),
            bg: cleanSheetColor('bg' in changes ? changes.bg : prev.bg),
            align: cleanSheetAlign('align' in changes ? changes.align : prev.align),
            decimals: cleanSheetDecimals('decimals' in changes ? changes.decimals : prev.decimals),
        }

        const empty = !next.color && !next.bg && !next.align && next.decimals === ''
        if (empty) {
            delete this.cellFormats[ref]
        } else {
            this.cellFormats[ref] = next
        }

        this._applyCellFormatToDom(ref)

        this._write("save_spreadsheet_cell_format", {
            cell_id: ref, text_color: next.color, bg_color: next.bg, align: next.align, decimals: next.decimals,
        })
    }

    _applyCellFormatToDom(ref) {
        const container = this._viewEl
        if (!container) return
        const td = container.querySelector('.sheet-cell[data-ref="' + ref + '"]')
        if (!td) return

        const fmt = this.cellFormats[ref]
        const bg = fmt ? cleanSheetColor(fmt.bg) : ''
        const color = fmt ? cleanSheetColor(fmt.color) : ''
        const align = fmt ? cleanSheetAlign(fmt.align) : ''

        td.style.backgroundColor = bg || ''
        const content = td.querySelector('.sheet-cell-content')
        if (content) {
            content.style.color = color || ''
            content.style.justifyContent = align ? ALIGN_JUSTIFY[align] : ''
            // Decimal formatting changes the displayed text, so recompute it.
            const val = this.evaluatedCells[ref] !== undefined ? this.evaluatedCells[ref] : (this.cells[ref] || '')
            content.textContent = this._formatDisplayValue(ref, val)
        }
        const input = td.querySelector('input')
        if (input) {
            input.style.color = color || ''
            input.style.textAlign = align || ''
        }
    }

    openCellContextMenu(ref, x, y) {
        if (this._readOnly()) return
        this.closeContextMenu()

        const menu = document.createElement('div')
        menu.className = 'sheet-context-menu'

        this._buildColorRow(menu, 'Text', 'color', ref, SHEET_TEXT_COLORS)
        this._buildColorRow(menu, 'Fill', 'bg', ref, SHEET_BG_COLORS)
        this._buildAlignRow(menu, ref)
        this._buildDecimalsRow(menu, ref)

        const clearBtn = document.createElement('button')
        clearBtn.type = 'button'
        clearBtn.className = 'sheet-context-item'
        clearBtn.textContent = 'Clear formatting'
        clearBtn.disabled = !this.cellFormats[ref]
        clearBtn.onclick = (e) => {
            e.preventDefault()
            e.stopPropagation()
            this.closeContextMenu()
            this.setCellFormat(ref, {color: '', bg: '', align: '', decimals: ''})
        }
        menu.appendChild(clearBtn)

        const separator = document.createElement('div')
        separator.className = 'sheet-context-separator'
        menu.appendChild(separator)

        const actions = [
            {label: 'Add column left', op: 'add-col-left'},
            {label: 'Add column right', op: 'add-col-right'},
            {label: 'Add row above', op: 'add-row-top'},
            {label: 'Add row below', op: 'add-row-bottom'},
            {label: 'Delete column', op: 'delete-col', danger: true, disabled: this.cols <= 1},
            {label: 'Delete row', op: 'delete-row', danger: true, disabled: this.rows <= 1},
        ]

        actions.forEach(action => {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'sheet-context-item' + (action.danger ? ' danger' : '')
            if (action.disabled) {
                btn.disabled = true
            }
            btn.textContent = action.label
            btn.onclick = (e) => {
                e.preventDefault()
                e.stopPropagation()
                this.closeContextMenu()
                this.applyStructureOperation(action.op, ref)
            }
            menu.appendChild(btn)
        })

        menu.style.position = 'fixed'
        menu.style.left = x + 'px'
        menu.style.top = y + 'px'
        document.body.appendChild(menu)

        const rect = menu.getBoundingClientRect()
        if (rect.right > window.innerWidth) {
            menu.style.left = Math.max(8, window.innerWidth - rect.width - 8) + 'px'
        }
        if (rect.bottom > window.innerHeight) {
            menu.style.top = Math.max(8, window.innerHeight - rect.height - 8) + 'px'
        }

        this.contextMenuEl = menu
        this._closeContextMenuHandler = (e) => {
            if (!menu.contains(e.target)) this.closeContextMenu()
        }
        setTimeout(() => {
            document.addEventListener('click', this._closeContextMenuHandler)
            document.addEventListener('contextmenu', this._closeContextMenuHandler)
        }, 0)
    }

    _parseRef(ref) {
        const m = String(ref || '').match(/^([A-Z]+)(\d+)$/)
        if (!m) return null
        return { col: colLetterToIndex(m[1]), row: parseInt(m[2], 10) }
    }

    _toRef(colIdx, rowNum) {
        return colIndexToLetter(colIdx) + rowNum
    }

    /**
     * A structure operation done here (`remote`: one someone else saved, the cell being typed in
     * moves with it instead of the edit ending).
     */
    _applyStructureOperationLocal(op, ref, remote = false) {
        const parsed = this._parseRef(ref)
        const shift = parsed && structureShift(op, parsed)
        if (!shift) return false
        const {insertCol, insertRow, deleteCol, deleteRow} = shift
        if ((deleteCol !== null && this.cols <= 1) || (deleteRow !== null && this.rows <= 1)) return false
        const nextRows = this.rows + (insertRow !== null) - (deleteRow !== null)
        const nextCols = this.cols + (insertCol !== null) - (deleteCol !== null)

        const nextCells = {}
        const nextFormats = {}
        // Format-only cells hold no value, so shift the union of both key sets.
        const allRefs = new Set([...Object.keys(this.cells), ...Object.keys(this.cellFormats)])
        for (const oldRef of allRefs) {
            const pos = this._parseRef(oldRef)
            const moved = pos && shiftCell(pos.col, pos.row, shift)
            if (!moved) continue

            const newRef = this._toRef(moved[0], moved[1])
            const value = this.cells[oldRef]
            if (value !== undefined && value !== null && String(value) !== '') {
                nextCells[newRef] = value
            }
            // Same "has any format" test as setCellFormat: align/decimals-only cells count too
            const fmt = this.cellFormats[oldRef]
            if (fmt && (fmt.color || fmt.bg || fmt.align || cleanSheetDecimals(fmt.decimals) !== '')) {
                nextFormats[newRef] = fmt
            }
        }

        this.rows = nextRows
        this.cols = nextCols
        this.colWidths = shiftColumnWidthsMap(this.colWidths, insertCol, deleteCol, nextCols, this.defaultColWidth)
        this._normalizeColumnWidths()
        this.cells = nextCells
        this.cellFormats = nextFormats
        if (remote && this.editingCell) {
            const pos = this._parseRef(this.editingCell)
            const moved = pos && shiftCell(pos.col, pos.row, shift)
            this.editingCell = moved ? this._toRef(moved[0], moved[1]) : null   // null: _repaint ends the edit
        } else {
            this.editingCell = null
            this.liveEditValue = ''
            this._clearFormulaEditorIfOwned()
        }
        this._updateOwnSnapshotCache()
        this.evaluateAll()

        if (remote) this._repaint()
        else if (this._viewEl) this._viewEl.innerHTML = this.render()
        this._notifyDependentViews()
        return true
    }

    applyStructureOperation(op, ref) {
        const applied = this._applyStructureOperationLocal(op, ref)
        if (!applied) return

        // Refused: the sheet is read again (_write)
        const req = this._write("save_spreadsheet_structure", {op, ref}, () => {
            if (req.status !== 200) return
            try {
                const payload = JSON.parse(req.responseText || '{}')
                if (payload.col_widths && typeof payload.col_widths === 'object') {
                    this.colWidths = payload.col_widths
                    this._normalizeColumnWidths()
                    this._repaint()
                }
            } catch (_) {}
        })
    }

    insertCellReference(ref, sourceBlockUuid = this.blockUuid) {
        const input = this._getInput()
        if (!input) return

        const normalizedRef = String(ref || '').trim().toUpperCase()
        const sameSheet = String(sourceBlockUuid || '') === String(this.blockUuid)
        const token = sameSheet ? normalizedRef : 'TABLE("' + sourceBlockUuid + '").' + normalizedRef

        const next = insertReferenceAtSelection(
            input.value,
            token,
            input.selectionStart,
            input.selectionEnd
        )

        input.value = next.value
        this.liveEditValue = next.value
        this._syncGlobalFormulaEditorState(next.value)
        input.focus()
        input.selectionStart = input.selectionEnd = next.caret
        this.updateReferenceHighlights()
    }

    handleFormulaCellPick(ref, sourceBlockUuid = this.blockUuid) {
        const input = this._getInput()
        if (!input || !this.editingCell) return

        const shouldInsert = canInsertReferenceAtSelection(
            input.value,
            input.selectionStart,
            input.selectionEnd
        )

        if (shouldInsert) {
            this.insertCellReference(ref, sourceBlockUuid)
            return
        }

        // Invalid formula context: commit current edit and focus clicked cell.
        const fromRef = this.editingCell
        const currentValue = input.value
        this._commitEdit(fromRef, currentValue)

        const targetView = global.state.spreadsheetViews?.[sourceBlockUuid]
        if (targetView) {
            targetView.suppressNextClick = true
            targetView.startEdit(ref)
        }
    }

    handleInputBlur(ref, value) {
        if (this.suppressBlurSave) {
            const input = this._getInput()
            if (input) input.focus()
            return
        }

        // Ignore blur from a committed editor instance we intentionally replaced.
        if (this.blurIgnoreRef === ref) {
            this.blurIgnoreRef = null
            return
        }

        // Ignore stale blur events from inputs that are no longer the active editor.
        if (this.editingCell && this.editingCell !== ref) {
            return
        }

        this.saveEdit(ref, value)
    }

    _commitEdit(ref, value, nextRef = null) {
        this.blurIgnoreRef = ref
        this.saveEdit(ref, value)
        if (nextRef) this.startEdit(nextRef)
    }

    startEdit(ref) {
        if (this._readOnly()) return
        this.closeContextMenu()
        if (this.editingCell === ref) return
        this.editingCell = ref
        this.liveEditValue = String(this.cells[ref] || '')
        this._syncGlobalFormulaEditorState(this.liveEditValue)
        if (this._viewEl) {
            this._viewEl.innerHTML = this.render()
            const input = document.getElementById('sheet-input-' + this.blockUuid)
            if (input) {
                input.focus()
                input.selectionStart = input.selectionEnd = input.value.length
            }
            this.updateReferenceHighlights()
        }
    }

    saveEdit(ref, value) {
        if (this.cells[ref] === value) {
            this.editingCell = null
            this.liveEditValue = ''
            this._clearFormulaEditorIfOwned()
            if (this._viewEl) this._viewEl.innerHTML = this.render()
            return
        }

        const persistedValue = value.trim() === '' ? '' : value

        if (persistedValue === '') {
            delete this.cells[ref]
        } else {
            this.cells[ref] = persistedValue
        }

        this.editingCell = null
        this.liveEditValue = ''
        this._clearFormulaEditorIfOwned()
        this._updateOwnSnapshotCache()
        this.evaluateAll()
        if (this._viewEl) this._viewEl.innerHTML = this.render()
        this._notifyDependentViews()

        // Persist
        this._write("save_spreadsheet_cell", {cell_id: ref, value: persistedValue})
    }

    handleKeyDown(event, ref) {
        if (event.key === 'Escape') {
            event.preventDefault()
            // Re-rendering removes the focused input, which fires its onblur and would
            // otherwise persist the discarded value. Ignore that blur as in _commitEdit.
            this.blurIgnoreRef = ref
            this.editingCell = null
            this.liveEditValue = ''
            this._clearFormulaEditorIfOwned()
            this.updateReferenceHighlights()
            if (this._viewEl) this._viewEl.innerHTML = this.render()
            return
        }
        if (event.key === 'Enter') {
            event.preventDefault()
            const match = ref.match(/^([A-Z]+)(\d+)$/)
            if (match) {
                const r = parseInt(match[2])
                if (r < this.rows) {
                    const nextRef = match[1] + (r + 1)
                    this._commitEdit(ref, event.target.value, nextRef)
                } else {
                    this._commitEdit(ref, event.target.value)
                }
            }
        } else if (event.key === 'Tab') {
            event.preventDefault()
            const match = ref.match(/^([A-Z]+)(\d+)$/)
            if (match) {
                let c = colLetterToIndex(match[1])
                if (event.shiftKey) {
                    if (c > 0) {
                        const nextRef = colIndexToLetter(c - 1) + match[2]
                        this._commitEdit(ref, event.target.value, nextRef)
                    }
                } else {
                    if (c < this.cols - 1) {
                        const nextRef = colIndexToLetter(c + 1) + match[2]
                        this._commitEdit(ref, event.target.value, nextRef)
                    }
                }
            }
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
             // Only navigate if we are at the end/beginning of the input to avoid breaking text navigation
             const isAtEnd = event.target.selectionStart === event.target.value.length
             const isAtStart = event.target.selectionStart === 0

             if ((event.key === 'ArrowDown' && isAtEnd) || (event.key === 'ArrowUp' && isAtStart)) {
                 event.preventDefault()
                 const match = ref.match(/^([A-Z]+)(\d+)$/)
                 if (match) {
                     const r = parseInt(match[2])
                     if (event.key === 'ArrowDown' && r < this.rows) {
                         this._commitEdit(ref, event.target.value, match[1] + (r + 1))
                     } else if (event.key === 'ArrowUp' && r > 1) {
                         this._commitEdit(ref, event.target.value, match[1] + (r - 1))
                     }
                 }
             }
        }
    }

}

/**
 * note_sheet (static/ws/onMessage.mjs): a change saved in a sheet of a notes channel, relayed to
 * the note's room (routes/notes_sync.py). `block` null: all its sheets, to read again (this tab
 * joined the room, or the server's listener reconnected).
 */
export function onSheetChange({channel, block, change, own}) {
    for (const view of Object.values(global.state.spreadsheetViews || {})) {
        if (!view.convId && Number(view.channelId) === Number(channel) && (block == null || view.blockUuid === block)) {
            view.onRemoteChange(change, own)
        }
    }
}

// A database's values changed: the sheets reading it (TABLE("its uuid or name").B2) evaluate again
onTablesChanged((changed) => {
    const databases = [...changed].filter(([, kind]) => kind === 'database').map(([id]) => id)
    if (!databases.length) return
    for (const view of Object.values(global.state.spreadsheetViews || {})) {
        if (!view || view.id === undefined || view.convId) continue
        if (Object.values(view.cells).some(cell => typeof cell === 'string' && readsAny(cell, databases))) view._evaluateAgain()
    }
})

export function mountSpreadsheet(blockUuid, channelId, containerEl, convId = null) {
    // The note editor gives a block a new container whenever it re-renders it. A sheet already loaded keeps its
    // view - a new one starts empty ({} cells, no id) until its request is answered, and whoever reads the
    // registered view meanwhile (a sibling sheet's formula, a test) finds nothing. The sheet is painted at once
    // from what it holds, then read again quietly for what it may have missed.
    const loaded = global.state.spreadsheetViews[blockUuid]
    if (loaded && loaded.id !== undefined && loaded.id !== null
        && String(loaded.channelId) === String(channelId) && (loaded.convId ?? null) === (convId ?? null)) {
        loaded.containerEl = containerEl
        const container = containerEl.querySelector('.spreadsheet-view') || containerEl
        loaded._viewEl = container
        container.innerHTML = loaded.render()
        loaded.resync()
        return loaded
    }
    const view = new SpreadsheetView(blockUuid, channelId, containerEl, convId)
    global.state.spreadsheetViews[blockUuid] = view
    return view
}