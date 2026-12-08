/**
 * Formula engine: one grammar wherever a formula can be written.
 *
 *   =expr            a spreadsheet cell, a database formula column
 *   text {{expr}}    text: each {{…}} holds one expression (templates)
 *
 * Both go through parseFormula (source → AST) and evaluate (AST + context → value). Only the
 * context differs from one place to another: what A1, TABLE("uuid").B6 and ROW("Column") are
 * worth there (ctx.cell, ctx.row).
 *
 * Grammar, Excel precedence (lowest first):
 *   comparison  = <> < > <= >=
 *   concat      &
 *   additive    + -
 *   multiplicative * /
 *   power       ^                    (left to right, as in Excel)
 *   unary       - +                  (-2^2 = 4, as in Excel)
 *   percent     postfix %            (50% = 0.5)
 *   primary     number, "text" or 'text' ("" or \" for a quote), TRUE/FALSE, A1, $A$1,
 *               A1:B3, TABLE("uuid").A1(:B3), DB("Name").A1 (legacy), NAME(args, …), (expr)
 * Arguments are separated by "," or ";".
 *
 * Pure module: no DOM, no network (a registered function may use them). It can run in Node.
 */

// ─── Values and errors ────────────────────────────────────────────────

export class FormulaError {
    constructor(code) { this.code = code }
    toString() { return this.code }
}

export const ERRORS = {
    REF: '#REF!', DIV0: '#DIV/0!', NAME: '#NAME?', VALUE: '#VALUE!', NUM: '#NUM!',
    CYCLE: '#CYCLE!', NA: '#N/A', SYNTAX: '#ERROR',
}
const ERROR_TOKENS = new Set(Object.values(ERRORS))
const err = (code) => new FormulaError(code)

/**
 * A value still loading (DASHBOARD before its data came): shown "…", and it spreads like an
 * error — anything computed from it waits too. IFERROR does not take it for an error.
 */
export class PendingValue extends FormulaError {
    constructor() { super('…') }
}

/**
 * A value with a look of its own (PROGRESS): `text` where only text fits (a cell, a mail),
 * `value` in arithmetic and comparisons, `data` for whoever draws it (a note draws a PROGRESS bar).
 */
export class RichValue {
    constructor(kind, text, value, data = {}) {
        this.kind = kind
        this.text = text
        this.value = value
        this.data = data
    }
}

const isFailure = (v) => v instanceof FormulaError && !(v instanceof PendingValue)

/** An empty cell: 0 in arithmetic, "" in text, FALSE in a condition. */
export const BLANK = Symbol('blank')

/** A formula that does not parse. */
export class FormulaSyntaxError extends Error {
    constructor(message, pos) {
        super(message)
        this.pos = pos
    }
}

const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const MAX_TOKENS = 5000         // a formula longer than that is refused (keeps recursion shallow)
const MAX_DEPTH = 100           // nested parentheses / unary operators
const MAX_RANGE_CELLS = 100000  // A1:ZZ99999 would freeze the tab
const MAX_READS = 200000        // cells and row values one evaluation may read, through every table it reaches

/** A value coming from outside the engine (a cell, a registered function) as an engine value. */
function fromHost(value) {
    if (value === undefined || value === null || value === BLANK) return BLANK
    if (value instanceof FormulaError || value instanceof RichValue) return value
    if (typeof value === 'number') return Number.isFinite(value) ? value : err(ERRORS.NUM)
    if (typeof value === 'boolean') return value
    if (Array.isArray(value)) return value.flat(Infinity).map(fromHost)
    const text = String(value)
    const trimmed = text.trim()
    if (trimmed === '') return BLANK
    if (NUMERIC_RE.test(trimmed)) {
        // "0612345678", "007", "1.10": a number in arithmetic, shown as it is written
        const n = parseFloat(trimmed)
        return formatNumber(n) === trimmed ? n : new RichValue('number', trimmed, n)
    }
    if (ERROR_TOKENS.has(trimmed)) return err(trimmed)
    if (trimmed === 'true' || trimmed === 'false') return trimmed === 'true'   // a checkbox ("True" is text)
    return text
}

/** An engine value as plain JS, for registered functions. */
function toHost(value) {
    if (value === BLANK) return ''
    if (Array.isArray(value)) return value.map(toHost)
    if (value instanceof RichValue && value.kind === 'number') return value.text   // as the cell holds it
    return value
}

function formatNumber(n) {
    if (Object.is(n, -0)) return '0'
    return String(Number(n.toPrecision(15)))   // 0.1 + 0.2 → 0.3, as a spreadsheet shows it
}

/** What a value looks like once written in a cell or a text. */
export function toDisplay(value) {
    if (value === BLANK || value === undefined || value === null) return ''
    if (value instanceof FormulaError) return value.code
    if (value instanceof RichValue) return value.text
    if (Array.isArray(value)) return value.map(toDisplay).join(',')
    if (typeof value === 'number') return formatNumber(value)
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
    return String(value)
}

function toNumber(value) {
    if (typeof value === 'number' || value instanceof FormulaError) return value
    if (typeof value === 'boolean') return value ? 1 : 0
    if (value === BLANK) return 0
    if (Array.isArray(value)) return value.length === 1 ? toNumber(value[0]) : err(ERRORS.VALUE)
    if (value instanceof RichValue) return typeof value.value === 'number' ? value.value : err(ERRORS.VALUE)
    const trimmed = String(value).trim()
    return NUMERIC_RE.test(trimmed) ? parseFloat(trimmed) : err(ERRORS.VALUE)
}

function toText(value) {
    if (value instanceof FormulaError) return value
    if (Array.isArray(value)) return value.length === 1 ? toText(value[0]) : err(ERRORS.VALUE)
    return toDisplay(value)
}

function toBool(value) {
    if (typeof value === 'boolean' || value instanceof FormulaError) return value
    if (typeof value === 'number') return value !== 0
    if (value === BLANK) return false
    if (Array.isArray(value)) return value.length === 1 ? toBool(value[0]) : err(ERRORS.VALUE)
    if (value instanceof RichValue) return toBool(value.value ?? value.text)
    const upper = String(value).trim().toUpperCase()
    if (upper === 'TRUE') return true
    if (upper === 'FALSE') return false
    return err(ERRORS.VALUE)
}

/** A range in a place that takes one value: its only cell, else #VALUE!. */
function scalar(value) {
    if (!Array.isArray(value)) return value
    return value.length === 1 ? value[0] : err(ERRORS.VALUE)
}

const firstError = (values) => values.flat(Infinity).find(v => v instanceof FormulaError)

// ─── Cell reference utilities ─────────────────────────────────────────

/** Column index (0-based) to letters: 0→A, 25→Z, 26→AA. */
export function colIndexToLetter(index) {
    let letter = ''
    while (index >= 0) {
        letter = String.fromCharCode(65 + (index % 26)) + letter
        index = Math.floor(index / 26) - 1
    }
    return letter
}

/** Column letters to index (0-based): A→0, Z→25, AA→26. */
export function colLetterToIndex(letter) {
    let index = 0
    for (let i = 0; i < letter.length; i++) {
        index = index * 26 + (letter.charCodeAt(i) - 64)
    }
    return index - 1
}

function splitRef(ref) {
    const match = /^([A-Z]+)(\d+)$/.exec(String(ref).toUpperCase())
    return match ? {col: colLetterToIndex(match[1]), row: parseInt(match[2], 10)} : null
}

/** A1:B2 → [A1, A2, B1, B2] (column by column). Anything else → [itself]. */
export function expandRange(rangeStr) {
    const [from, to] = String(rangeStr || '').toUpperCase().split(':')
    const a = splitRef(from), b = to === undefined ? null : splitRef(to)
    if (!a || !b) return [rangeStr]
    const refs = []
    for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++) {
        for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) {
            refs.push(colIndexToLetter(c) + r)
        }
    }
    return refs
}

function rangeSize(from, to) {
    const a = splitRef(from), b = splitRef(to)
    return (Math.abs(a.col - b.col) + 1) * (Math.abs(a.row - b.row) + 1)
}

// ─── Tokenizer ────────────────────────────────────────────────────────

const REF_RE = /^\$?([A-Za-z]{1,3})\$?(\d+)/
const TWO_CHAR_OPS = new Set(['<=', '>=', '<>'])
const ONE_CHAR_OPS = new Set(['+', '-', '*', '/', '^', '%', '&', '=', '<', '>', '(', ')', ',', ';', ':', '.'])

/**
 * Source → tokens {t: num|str|ref|name|op|end, v, pos}. Tolerant mode (a formula being typed)
 * stops at the first character it cannot read instead of throwing.
 */
function tokenize(src, tolerant = false) {
    const tokens = []
    let i = 0
    const fail = (message) => {
        if (tolerant) return true
        throw new FormulaSyntaxError(message, i)
    }
    while (i < src.length) {
        if (tokens.length > MAX_TOKENS) {
            if (fail('formula too long')) break
        }
        const ch = src[i]
        if (/\s/.test(ch)) {
            i++
            continue
        }
        const rest = src.slice(i)
        if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] || ''))) {
            const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)
            tokens.push({t: 'num', v: parseFloat(m[0]), pos: i})
            i += m[0].length
            continue
        }
        if (ch === '"' || ch === "'") {
            let j = i + 1, value = '', closed = false
            while (j < src.length) {
                const c = src[j]
                if (c === '\\' && (src[j + 1] === ch || src[j + 1] === '\\')) {
                    value += src[j + 1]
                    j += 2
                } else if (c === ch) {
                    if (src[j + 1] === ch) {
                        value += ch
                        j += 2
                    } else {
                        closed = true
                        j++
                        break
                    }
                } else {
                    value += c
                    j++
                }
            }
            if (!closed) {
                if (fail('unterminated text')) break
            }
            tokens.push({t: 'str', v: value, pos: i})
            i = j
            continue
        }
        if (ch === '$' || /[A-Za-z_]/.test(ch)) {
            const ref = REF_RE.exec(rest)
            if (ref && !/[A-Za-z0-9_(]/.test(rest[ref[0].length] || '')) {
                tokens.push({t: 'ref', v: (ref[1] + ref[2]).toUpperCase(), pos: i})
                i += ref[0].length
                continue
            }
            const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest)
            if (!name) {
                if (fail('unexpected "$"')) break
            }
            tokens.push({t: 'name', v: name[0], pos: i})
            i += name[0].length
            continue
        }
        if (TWO_CHAR_OPS.has(rest.slice(0, 2))) {
            tokens.push({t: 'op', v: rest.slice(0, 2), pos: i})
            i += 2
            continue
        }
        if (ONE_CHAR_OPS.has(ch)) {
            tokens.push({t: 'op', v: ch, pos: i})
            i++
            continue
        }
        if (fail(`unexpected "${ch}"`)) break
    }
    tokens.push({t: 'end', pos: src.length})
    return tokens
}

// ─── Parser ───────────────────────────────────────────────────────────

const COMPARISONS = new Set(['=', '<>', '<', '>', '<=', '>='])
const BINARY_LEVELS = [COMPARISONS, new Set(['&']), new Set(['+', '-']), new Set(['*', '/']), new Set(['^'])]

class Parser {
    constructor(tokens) {
        this.tokens = tokens
        this.i = 0
        this.depth = 0
    }

    peek(offset = 0) { return this.tokens[this.i + offset] }
    next() { return this.tokens[this.i++] }
    isOp(value, offset = 0) {
        const tok = this.peek(offset)
        return tok?.t === 'op' && tok.v === value
    }

    fail(message) {
        throw new FormulaSyntaxError(message, this.peek().pos)
    }

    expect(value) {
        if (!this.isOp(value)) this.fail(`expected "${value}"`)
        return this.next()
    }

    parse() {
        const ast = this.expression()
        if (this.peek().t !== 'end') this.fail('unexpected ' + JSON.stringify(this.peek().v))
        return ast
    }

    nested(parse) {
        if (++this.depth > MAX_DEPTH) this.fail('too deeply nested')
        try {
            return parse()
        } finally {
            this.depth--
        }
    }

    expression() {
        return this.nested(() => this.binary(0))
    }

    // Binary levels (BINARY_LEVELS), lowest first; each one is left to right
    binary(level) {
        if (level === BINARY_LEVELS.length) return this.unary()
        let left = this.binary(level + 1)
        while (this.peek().t === 'op' && BINARY_LEVELS[level].has(this.peek().v)) {
            const op = this.next().v
            left = {type: 'binary', op, left, right: this.binary(level + 1)}
        }
        return left
    }

    unary() {
        if (this.isOp('-') || this.isOp('+')) {
            const op = this.next().v
            return this.nested(() => ({type: 'unary', op, arg: this.unary()}))
        }
        let node = this.primary()
        while (this.isOp('%')) {
            this.next()
            node = {type: 'percent', arg: node}
        }
        return node
    }

    /** A1 or A1:B3, after an optional TABLE("…"). prefix. */
    cellOrRange(table) {
        const from = this.next()
        if (from.t !== 'ref') this.fail('expected a cell')
        if (this.isOp(':') && this.peek(1)?.t === 'ref') {
            this.next()
            return {type: 'range', from: from.v, to: this.next().v, table}
        }
        return {type: 'ref', ref: from.v, table}
    }

    primary() {
        const tok = this.peek()
        if (tok.t === 'num') {
            this.next()
            return {type: 'num', value: tok.v}
        }
        if (tok.t === 'str') {
            this.next()
            return {type: 'str', value: tok.v}
        }
        if (tok.t === 'ref') return this.cellOrRange(null)
        if (tok.t === 'name') {
            const upper = tok.v.toUpperCase()
            if (!this.isOp('(', 1)) {
                this.next()
                if (upper === 'TRUE' || upper === 'FALSE') return {type: 'bool', value: upper === 'TRUE'}
                return {type: 'name', name: tok.v}
            }
            // TABLE("uuid").A1 / DB("Name").A1: a qualified cell, not a call
            if ((upper === 'TABLE' || upper === 'DB') && this.peek(2)?.t === 'str'
                && this.isOp(')', 3) && this.isOp('.', 4) && this.peek(5)?.t === 'ref') {
                const id = this.peek(2).v
                this.i += 5
                return this.cellOrRange({kind: upper, id})
            }
            this.next()
            this.next()   // "("
            const args = []
            if (!this.isOp(')')) {
                args.push(this.expression())
                while (this.isOp(',') || this.isOp(';')) {
                    this.next()
                    args.push(this.expression())
                }
            }
            this.expect(')')
            return {type: 'call', name: upper, args}
        }
        if (this.isOp('(')) {
            this.next()
            const inner = this.expression()
            this.expect(')')
            return inner
        }
        this.fail(tok.t === 'end' ? 'unexpected end' : 'unexpected ' + JSON.stringify(tok.v))
    }
}

/** Source (without "=" or braces) → AST. Throws FormulaSyntaxError. */
export function parseFormula(src) {
    return new Parser(tokenize(String(src ?? ''))).parse()
}

const parseCache = new Map()
function parseCached(src) {
    let ast = parseCache.get(src)
    if (ast === undefined) {
        try {
            ast = parseFormula(src)
        } catch (e) {
            if (!(e instanceof FormulaSyntaxError)) throw e
            ast = null
        }
        if (parseCache.size > 2000) parseCache.clear()
        parseCache.set(src, ast)
    }
    return ast
}

// ─── Printer ──────────────────────────────────────────────────────────

const BINARY_PRECEDENCE = {'=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5}
const UNARY_PRECEDENCE = 6, PERCENT_PRECEDENCE = 7, PRIMARY_PRECEDENCE = 8

function precedence(node) {
    if (node.type === 'binary') return BINARY_PRECEDENCE[node.op]
    if (node.type === 'unary') return UNARY_PRECEDENCE
    if (node.type === 'percent') return PERCENT_PRECEDENCE
    return PRIMARY_PRECEDENCE
}

const quote = (text) => '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '""') + '"'
const wrap = (text, yes) => (yes ? '(' + text + ')' : text)

/** AST → source that parses back to the same AST (no "=" or braces). */
export function printFormula(node) {
    switch (node.type) {
        case 'num': return String(node.value)
        case 'str': return quote(node.value)
        case 'bool': return node.value ? 'TRUE' : 'FALSE'
        case 'name': return node.name
        case 'ref':
        case 'range': {
            const prefix = node.table ? `${node.table.kind}(${quote(node.table.id)}).` : ''
            return prefix + (node.type === 'ref' ? node.ref : node.from + ':' + node.to)
        }
        case 'call': return node.name + '(' + node.args.map(printFormula).join(', ') + ')'
        case 'unary': return node.op + wrap(printFormula(node.arg), precedence(node.arg) < UNARY_PRECEDENCE)
        case 'percent': return wrap(printFormula(node.arg), precedence(node.arg) < PERCENT_PRECEDENCE) + '%'
        case 'binary': {
            const p = BINARY_PRECEDENCE[node.op]
            return wrap(printFormula(node.left), precedence(node.left) < p) + ' ' + node.op + ' '
                + wrap(printFormula(node.right), precedence(node.right) <= p)
        }
    }
    throw new Error('unknown node ' + node.type)
}

// ─── Functions ────────────────────────────────────────────────────────

// name → {fn, kind}: "builtin" functions take engine values (lazy ones take thunks),
// "host" ones (registerFunction) take plain JS values
const functions = new Map()

const normalizeFunctionName = (name) => String(name || '').trim().toUpperCase()

/** A function usable in every formula, e.g. registerFunction('PROGRESS', (data, goal) => …). */
export function registerFunction(name, fn) {
    functions.set(normalizeFunctionName(name), {fn, kind: 'host'})
}

/** The names of every function a formula can call, sorted (the {{ menu of a note). */
export function functionNames() {
    return [...functions.keys()].sort()
}

function builtin(name, fn, lazy = false) {
    functions.set(name, {fn, kind: 'builtin', lazy})
}

/** Numbers among the arguments: direct ones may be text or booleans, cells of a range must be numbers. */
function numbersOf(args) {
    const out = []
    for (const arg of args) {
        if (Array.isArray(arg)) {
            for (const v of arg) {
                if (typeof v === 'number') out.push(v)
                else if (v instanceof RichValue && typeof v.value === 'number') out.push(v.value)
            }
        } else if (typeof arg === 'number') {
            out.push(arg)
        } else if (arg instanceof RichValue && typeof arg.value === 'number') {
            out.push(arg.value)
        } else if (typeof arg === 'boolean') {
            out.push(arg ? 1 : 0)
        } else if (typeof arg === 'string' && NUMERIC_RE.test(arg.trim())) {
            out.push(parseFloat(arg))
        }
    }
    return out
}

const sum = (nums) => nums.reduce((a, b) => a + b, 0)

builtin('SUM', (args) => sum(numbersOf(args)))
builtin('AVG', (args) => {
    const nums = numbersOf(args)
    return nums.length ? sum(nums) / nums.length : err(ERRORS.DIV0)
})
functions.set('AVERAGE', functions.get('AVG'))
builtin('MIN', (args) => {
    const nums = numbersOf(args)
    return nums.length ? Math.min(...nums) : 0
})
builtin('MAX', (args) => {
    const nums = numbersOf(args)
    return nums.length ? Math.max(...nums) : 0
})
// Non-empty values, text included (what COUNT has always done here; Excel calls it COUNTA)
builtin('COUNT', (args) => args.flat(Infinity).filter(v => v !== BLANK).length)
functions.set('COUNTA', functions.get('COUNT'))

builtin('IF', ([cond, ifTrue, ifFalse]) => {
    if (!cond) return err(ERRORS.VALUE)
    const test = toBool(scalar(cond()))
    if (test instanceof FormulaError) return test
    if (test) return ifTrue ? ifTrue() : true
    return ifFalse ? ifFalse() : false
}, true)
builtin('IFERROR', ([value, fallback]) => {
    if (!value) return err(ERRORS.VALUE)
    const v = value()
    const bad = isFailure(v) || (Array.isArray(v) && v.flat(Infinity).some(isFailure))
    return bad ? (fallback ? fallback() : BLANK) : v
}, true)

// A progress bar in a note, "40%" anywhere else. type: "linear" or "circular"
builtin('PROGRESS', ([data, goal, type]) => {
    const done = toNumber(scalar(data ?? BLANK)), target = toNumber(scalar(goal ?? BLANK))
    if (done instanceof FormulaError) return done
    if (target instanceof FormulaError) return target
    if (target === 0) return err(ERRORS.DIV0)
    let shape = type === undefined ? 'linear' : toText(scalar(type))
    if (shape instanceof FormulaError) return shape
    shape = shape.toLowerCase()
    if (shape !== 'linear' && shape !== 'circular') return err(ERRORS.VALUE)
    const ratio = done / target
    const percent = Math.round(ratio * 1000) / 10   // one decimal at most
    return new RichValue('progress', formatNumber(percent) + '%', ratio, {
        shape, percent, filled: Math.min(100, Math.max(0, percent)),
    })
})

function logical(args, combine) {
    const values = []
    for (const arg of args) {
        if (Array.isArray(arg)) {
            for (const v of arg) if (typeof v === 'boolean' || typeof v === 'number') values.push(toBool(v))
        } else if (arg !== BLANK) {
            const b = toBool(arg)
            if (b instanceof FormulaError) return b
            values.push(b)
        }
    }
    return values.length ? combine(values) : err(ERRORS.VALUE)
}
builtin('AND', (args) => logical(args, vs => vs.every(Boolean)))
builtin('OR', (args) => logical(args, vs => vs.some(Boolean)))
builtin('NOT', ([v]) => {
    const b = toBool(scalar(v ?? BLANK))
    return b instanceof FormulaError ? b : !b
})

builtin('CONCAT', (args) => args.flat(Infinity).map(toDisplay).join(''))
builtin('LEN', ([v]) => {
    const text = toText(v ?? BLANK)
    return text instanceof FormulaError ? text : text.length
})
builtin('UPPER', ([v]) => {
    const text = toText(v ?? BLANK)
    return text instanceof FormulaError ? text : text.toUpperCase()
})
builtin('LOWER', ([v]) => {
    const text = toText(v ?? BLANK)
    return text instanceof FormulaError ? text : text.toLowerCase()
})

builtin('ABS', ([v]) => {
    const n = toNumber(v ?? BLANK)
    return n instanceof FormulaError ? n : Math.abs(n)
})
builtin('ROUND', ([v, digits]) => {
    const n = toNumber(v ?? BLANK), d = toNumber(digits ?? 0)
    if (n instanceof FormulaError) return n
    if (d instanceof FormulaError) return d
    const factor = Math.pow(10, Math.trunc(d))
    // Half away from zero, on the decimal digits as written (1.005 → 1.01, not 1.00)
    return Math.sign(n) * Math.round(Number((Math.abs(n) * factor).toPrecision(15))) / factor
})
builtin('MOD', ([a, b]) => {
    const x = toNumber(a ?? BLANK), y = toNumber(b ?? BLANK)
    if (x instanceof FormulaError) return x
    if (y instanceof FormulaError) return y
    if (y === 0) return err(ERRORS.DIV0)
    return x - y * Math.floor(x / y)
})

builtin('TODAY', (args, ctx) => {
    const d = ctx.now ? ctx.now() : new Date()
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`   // as date columns store it
})

// The current row's value in a column, where the context has one (a database row, a mail recipient)
builtin('ROW', ([name], ctx) => {
    if (!ctx.row || name === undefined) return err(ERRORS.REF)
    if (overBudget()) return err(ERRORS.NUM)
    const column = toText(scalar(name))
    if (column instanceof FormulaError) return column
    return fromHost(ctx.row(column))
})

// ─── Evaluator ────────────────────────────────────────────────────────

/**
 * AST + context → value (number, text, boolean, BLANK, FormulaError, or an array for a range).
 *   ctx.cell(ref, tableId)  value of a cell ("A1"; tableId null for the context's own table)
 *   ctx.row(columnName)     value of the current row in a column (ROW("…"))
 *   ctx.now()               the date TODAY() gives
 *   ctx.bareNamesAsText     an unknown bare name is text instead of #NAME? (legacy note text)
 */
export function evaluate(ast, ctx = {}) {
    // A formula reading cells that are formulas evaluates again inside (ctx.cell): they all share
    // the budget of the outermost one, so a chain or a repeated huge range stops instead of freezing
    if (depth === 0) reads = 0
    depth++
    try {
        return evalNode(ast, ctx)
    } finally {
        depth--
    }
}
let depth = 0, reads = 0

/** One more read (n: several) within the budget, or #NUM! once it is spent. */
const overBudget = (n = 1) => (reads += n) > MAX_READS

function cellValue(ref, table, ctx, counted = false) {
    const cell = splitRef(ref)
    if (!cell || cell.row < 1 || !ctx.cell) return err(ERRORS.REF)
    if (!counted && overBudget()) return err(ERRORS.NUM)
    return fromHost(ctx.cell(ref, table ? table.id : null))
}

function evalNode(node, ctx) {
    switch (node.type) {
        case 'num':
            return Number.isFinite(node.value) ? node.value : err(ERRORS.NUM)   // 1e999
        case 'str':
        case 'bool':
            return node.value
        case 'name':
            // DASHBOARD(users): an app function's bare argument is text, as it always was
            return ctx.bareNamesAsText || ctx.hostArgs ? node.name : err(ERRORS.NAME)
        case 'ref':
            return cellValue(node.ref, node.table, ctx)
        case 'range': {
            const size = rangeSize(node.from, node.to)
            if (size > MAX_RANGE_CELLS) return err(ERRORS.REF)
            if (overBudget(size)) return err(ERRORS.NUM)   // counted at once: no cell of it is read
            return expandRange(node.from + ':' + node.to).map(ref => cellValue(ref, node.table, ctx, true))
        }
        case 'percent': {
            const n = toNumber(scalar(evalNode(node.arg, ctx)))
            return n instanceof FormulaError ? n : n / 100
        }
        case 'unary': {
            const n = toNumber(scalar(evalNode(node.arg, ctx)))
            if (n instanceof FormulaError) return n
            return node.op === '-' ? -n : n
        }
        case 'binary':
            return evalBinary(node, ctx)
        case 'call':
            return evalCall(node, ctx)
    }
    return err(ERRORS.VALUE)
}

function evalBinary(node, ctx) {
    const left = scalar(evalNode(node.left, ctx))
    if (left instanceof FormulaError) return left
    const right = scalar(evalNode(node.right, ctx))
    if (right instanceof FormulaError) return right

    if (node.op === '&') {
        return toText(left) + toText(right)
    }
    if (COMPARISONS.has(node.op)) {
        const c = compare(left, right)
        switch (node.op) {
            case '=': return c === 0
            case '<>': return c !== 0
            case '<': return c < 0
            case '>': return c > 0
            case '<=': return c <= 0
            case '>=': return c >= 0
        }
    }
    const a = toNumber(left)
    if (a instanceof FormulaError) return a
    const b = toNumber(right)
    if (b instanceof FormulaError) return b
    let result
    switch (node.op) {
        case '+': result = a + b; break
        case '-': result = a - b; break
        case '*': result = a * b; break
        case '/':
            if (b === 0) return err(ERRORS.DIV0)
            result = a / b
            break
        case '^':
            if (a === 0 && b < 0) return err(ERRORS.DIV0)
            if (a === 0 && b === 0) return err(ERRORS.NUM)   // as in Excel
            result = Math.pow(a, b)
            break
    }
    return Number.isFinite(result) ? result : err(ERRORS.NUM)
}

/** Excel's order: numbers < text < booleans; text ignores case; an empty cell is 0, "" or FALSE. */
function compare(a, b) {
    const plain = (v) => (v instanceof RichValue ? (typeof v.value === 'number' ? v.value : v.text) : v)
    a = plain(a)
    b = plain(b)
    const blankAs = (other) => (typeof other === 'string' ? '' : typeof other === 'boolean' ? false : 0)
    if (a === BLANK) a = blankAs(b)
    if (b === BLANK) b = blankAs(a)
    const rank = (v) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2)
    if (rank(a) !== rank(b)) return rank(a) < rank(b) ? -1 : 1
    if (typeof a === 'string') {
        a = a.toLowerCase()
        b = b.toLowerCase()
    }
    return a < b ? -1 : a > b ? 1 : 0
}

function evalCall(node, ctx) {
    const entry = functions.get(node.name)
    if (!entry) return err(ERRORS.NAME)
    if (entry.lazy) {
        return fromResult(entry.fn(node.args.map(arg => () => evalNode(arg, ctx)), ctx))
    }
    const argCtx = entry.kind === 'host' && !ctx.hostArgs ? {...ctx, hostArgs: true} : ctx
    const args = node.args.map(arg => evalNode(arg, argCtx))
    const bad = firstError(args)
    if (bad) return bad
    if (entry.kind === 'builtin') return fromResult(entry.fn(args, ctx))
    return fromHost(entry.fn(...args.map(toHost)))
}

function fromResult(value) {
    if (typeof value === 'number' && !Number.isFinite(value)) return err(ERRORS.NUM)
    return value === undefined || value === null ? BLANK : value
}

// ─── References ───────────────────────────────────────────────────────

/**
 * The cells a formula source refers to, read token by token so that a formula being typed
 * still gives its references: [{table: id | null, from: "A1", to: "B3" | null}].
 */
export function scanReferences(src) {
    const toks = tokenize(String(src ?? ''), true)
    const refs = []
    for (let i = 0; i < toks.length; i++) {
        const tok = toks[i]
        let table = null
        let at = i
        if (tok.t === 'name' && /^(TABLE|DB)$/i.test(tok.v) && toks[i + 1]?.v === '(' && toks[i + 2]?.t === 'str'
            && toks[i + 3]?.v === ')' && toks[i + 4]?.v === '.' && toks[i + 5]?.t === 'ref') {
            table = toks[i + 2].v
            at = i + 5
        } else if (tok.t !== 'ref') {
            continue
        }
        const isRange = toks[at + 1]?.t === 'op' && toks[at + 1].v === ':' && toks[at + 2]?.t === 'ref'
        refs.push({table, from: toks[at].v, to: isRange ? toks[at + 2].v : null})
        i = isRange ? at + 2 : at
    }
    return refs
}

// ─── Templates: text with {{…}} ───────────────────────────────────────

/**
 * Text → [string | {expr, raw}]: each {{…}} (nested braces and "…}}…" texts inside it
 * included). An unclosed {{ stays text. escapes: "\{{" is a "{{" that opens nothing (note text).
 */
export function scanTemplate(text, {escapes = false} = {}) {
    const parts = []
    let i = 0
    let pending = ''   // text read before i, not pushed yet
    while (i < text.length) {
        const start = text.indexOf('{{', i)
        if (start === -1) break
        if (escapes && text[start - 1] === '\\') {
            pending += text.slice(i, start - 1) + '{{'
            i = start + 2
            continue
        }
        // "it's" in a text is no quote: when quotes leave the {{ unclosed, it closes at the braces alone
        let j = closingBraces(text, start + 2, true)
        if (j === -1) j = closingBraces(text, start + 2, false)
        if (j === -1) break
        pending += text.slice(i, start)
        if (pending) parts.push(pending)
        pending = ''
        parts.push({expr: text.slice(start + 2, j), raw: text.slice(start, j + 2)})
        i = j + 2
    }
    pending += text.slice(i)
    if (pending) parts.push(pending)
    return parts
}

/** Where the }} closing a {{ opened just before `from` starts, or -1. */
function closingBraces(text, from, quotes) {
    let j = from, depth = 1, quoteChar = null
    while (j < text.length) {
        const c = text[j]
        if (quoteChar) {
            if (c === '\\') j++
            else if (c === quoteChar) quoteChar = null
            j++
        } else if (quotes && (c === '"' || c === "'")) {
            quoteChar = c
            j++
        } else if (c === '{' && text[j + 1] === '{') {
            depth++
            j += 2
        } else if (c === '}' && text[j + 1] === '}') {
            if (--depth === 0) return j
            j += 2
        } else {
            j++
        }
    }
    return -1
}

// ─── High-level API ───────────────────────────────────────────────────

/** "=SUM(A1:A3)" → "{{SUM(A1:A3)}}". */
export function formulaToBrace(formula) {
    if (!formula || typeof formula !== 'string') return formula
    const trimmed = formula.trim()
    if (!trimmed.startsWith('=')) return formula
    return '{{' + trimmed.slice(1) + '}}'
}

function evaluateSource(src, ctx) {
    if (!src.trim()) return ''
    const ast = parseCached(src)
    return ast ? toDisplay(evaluate(ast, ctx)) : ERRORS.SYNTAX
}

/**
 * A cell's or a formula column's formula, as displayed: "=expr" is one expression, other text
 * has its {{…}} evaluated, plain text comes back as it is.
 * contextResolver(cellRef, tableId?) → the cell's value (tableId: TABLE("…")/DB("…") argument).
 */
export function evaluateFormula(formula, contextResolver, row = null) {
    if (!formula || typeof formula !== 'string') return formula || ''
    const ctx = {
        cell: contextResolver ? (ref, table) => (table === null ? contextResolver(ref) : contextResolver(ref, table)) : null,
        row,
    }
    const trimmed = formula.trim()
    if (trimmed.startsWith('=')) return evaluateSource(trimmed.slice(1), ctx)
    if (!formula.includes('{{')) return formula
    return scanTemplate(formula).map(part => (typeof part === 'string' ? part : evaluateSource(part.expr, ctx))).join('')
}

/**
 * The value of one {{…}} of text (a note, a mail), or null when it stays as it is typed: not a
 * formula ("{{ oops"), a name outside a function's arguments ("{{ name }}", "{{x*y}}": a
 * placeholder, not #NAME?), or — ctx.ownCells false, text that has no cells of its own — a cell
 * without its table ("{{Q4}}", "{{A1}}").
 */
export function evaluateHole(expr, ctx = {}) {
    const ast = String(expr ?? '').trim() ? parseCached(expr) : null
    if (!ast || staysText(ast, ctx.ownCells === false, false)) return null
    return evaluate(ast, ctx)
}

function staysText(node, noOwnCells, inArgs) {
    switch (node.type) {
        case 'name': return !inArgs
        case 'ref':
        case 'range': return noOwnCells && !node.table
        case 'call': return node.args.some(arg => staysText(arg, noOwnCells, true))
        case 'binary': return staysText(node.left, noOwnCells, inArgs) || staysText(node.right, noOwnCells, inArgs)
        case 'unary':
        case 'percent': return staysText(node.arg, noOwnCells, inArgs)
    }
    return false
}
