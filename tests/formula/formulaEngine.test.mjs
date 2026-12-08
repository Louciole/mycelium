// Formula engine (static/workspaces/formulaEngine.mjs). Run: node --test "tests/formula/*.test.mjs"
import {test} from "node:test"
import assert from "node:assert/strict"
import {
    evaluateFormula, evaluateHole, toDisplay, parseFormula, printFormula, evaluate, scanReferences, scanTemplate,
    registerFunction, expandRange, FormulaSyntaxError, BLANK, PendingValue,
} from "../../static/workspaces/formulaEngine.mjs"

// A small sheet: A1=1, A2=2, A3 empty, B1 text with a comma, B2 "true" (a checkbox cell), C1 an error
const SHEET = {A1: 1, A2: '2', A3: '', B1: 'Camille, Martin', B2: 'true', C1: '#REF!', D1: 'abc'}
const OTHER = {B6: 15, A1: 'x'}
const resolver = (ref, table) => {
    if (table === 'other' || table === 'Budget') return OTHER[ref] ?? ''
    if (table) return '#REF!'
    return SHEET[ref] ?? ''
}
const cell = (formula) => evaluateFormula(formula, resolver)

test("arithmetic follows Excel's precedence", () => {
    const cases = {
        '=1+2*3': '7', '=(1+2)*3': '9', '=2^3^2': '64', '=-2^2': '4', '=2^-1': '0.5', '=10-4-3': '3',
        '=12/3/2': '2', '=50%': '0.5', '=200*10%': '20', '=1+2&3': '33', '=1+2=3': 'TRUE',
        '=0.1+0.2': '0.3', '=-A1': '-1', '=+A1': '1', '=--A1': '1', '=1e3': '1000', '=.5*2': '1',
    }
    for (const [formula, expected] of Object.entries(cases)) assert.equal(cell(formula), expected, formula)
})

test("comparisons and conditions (what the old engine got wrong)", () => {
    assert.equal(cell('=IF(A1>3,"grand","petit")'), 'petit')
    assert.equal(cell('=IF(A1=2,"deux","autre")'), 'autre')
    assert.equal(cell('=IF(A2=2,"deux","autre")'), 'deux')      // "2" in a cell is a number
    assert.equal(cell('=IF(A1<>1,"x","y")'), 'y')
    assert.equal(cell('=IF(B2,"oui","non")'), 'oui')             // checkbox cells hold "true"/"false"
    assert.equal(cell('=IF(A3,"plein","vide")'), 'vide')
    assert.equal(cell('=IF(1>0,"a")'), 'a')
    assert.equal(cell('=IF(1<0,"a")'), 'FALSE')
    assert.equal(cell('="abc"="ABC"'), 'TRUE')                   // text compares without case
    assert.equal(cell('=1<"a"'), 'TRUE')                         // numbers < text < booleans
    assert.equal(cell('="a"<TRUE'), 'TRUE')
    assert.equal(cell('=A3+1'), '1')                             // an empty cell counts as 0
    assert.equal(cell('=A3&"x"'), 'x')                           // and as "" in text
    assert.equal(cell('=A3=0'), 'TRUE')
    assert.equal(cell('=A3=""'), 'TRUE')
    assert.equal(cell('=AND(A1=1,A2=2)'), 'TRUE')
    assert.equal(cell('=OR(A1>5,FALSE)'), 'FALSE')
    assert.equal(cell('=NOT(A3)'), 'TRUE')
})

test("text: & and CONCAT keep commas and quotes", () => {
    assert.equal(cell('=A1&A2'), '12')
    assert.equal(cell('=B1&"!"'), 'Camille, Martin!')
    assert.equal(cell('=CONCAT(B1,"!")'), 'Camille, Martin!')
    assert.equal(cell('=CONCAT("a, b","c")'), 'a, bc')
    assert.equal(cell('="dit ""bonjour"""'), 'dit "bonjour"')
    assert.equal(cell('="dit \\"bonjour\\""'), 'dit "bonjour"')
    assert.equal(cell("='l''été'"), "l'été")
    assert.equal(cell('="a"&TRUE&1.50'), 'aTRUE1.5')
    assert.equal(cell('=LEN(B1)'), '15')
    assert.equal(cell('=UPPER("été")&LOWER("AB")'), 'ÉTÉab')
})

test("functions over ranges", () => {
    assert.equal(cell('=SUM(A1:A3)'), '3')
    assert.equal(cell('=SUM(A1:A2)*2'), '6')
    assert.equal(cell('=SUM(A1;A2;10)'), '13')                  // ";" separates arguments too
    assert.equal(cell('=AVG(A1:A3)'), '1.5')                     // the empty cell is not counted
    assert.equal(cell('=AVERAGE(A3:A3)'), '#DIV/0!')
    assert.equal(cell('=MAX(A1:A2)+1'), '3')
    assert.equal(cell('=MIN(A3:A3)'), '0')
    assert.equal(cell('=COUNT(A1:B2)'), '4')                     // non-empty values, text included
    assert.equal(cell('=COUNT(A1:A3)'), '2')
    assert.equal(cell('=SUM($A$1:A$2)'), '3')                    // $ is accepted (pasted from a spreadsheet app)
    assert.equal(cell('=sum(a1:a2)'), '3')                       // names and cells ignore case
    assert.equal(cell('=ROUND(1.005,2)'), '1.01')
    assert.equal(cell('=ROUND(-2.5)'), '-3')
    assert.equal(cell('=ROUND(1234,-2)'), '1200')
    assert.equal(cell('=ROUND(0.0000001,9)'), '1e-7')
    assert.equal(cell('=MOD(-1,3)'), '2')
    assert.equal(cell('=ABS(-4)'), '4')
    assert.equal(cell('=IF(A1<3,SUM(A1:A2),0)'), '3')
})

test("errors", () => {
    assert.equal(cell('=1/0'), '#DIV/0!')
    assert.equal(cell('=MOD(1,0)'), '#DIV/0!')
    assert.equal(cell('=FOO(1)'), '#NAME?')
    assert.equal(cell('=foo'), '#NAME?')
    assert.equal(cell('=D1+1'), '#VALUE!')
    assert.equal(cell('=A1:A2+1'), '#VALUE!')
    assert.equal(cell('=C1+1'), '#REF!')                         // an error in a cell spreads
    assert.equal(cell('=SUM(A1,C1)'), '#REF!')
    assert.equal(cell('=C1=1'), '#REF!')                         // through comparisons and & too
    assert.equal(cell('=C1&"x"'), '#REF!')
    assert.equal(cell('="x"&C1'), '#REF!')
    assert.equal(cell('=-C1'), '#REF!')
    assert.equal(cell('=IF(TRUE,1,C1)'), '1')                    // IF only evaluates its branch
    assert.equal(cell('=IFERROR(1/0,"aucun")'), 'aucun')
    assert.equal(cell('=IFERROR(A1,"aucun")'), '1')
    assert.equal(cell('=TABLE("nope").A1'), '#REF!')
    assert.equal(cell('=A0'), '#REF!')
    assert.equal(cell('=SUM(A1:ZZ99999)'), '#REF!')              // too big a range
    assert.equal(cell('=1+'), '#ERROR')
    assert.equal(cell('=(1'), '#ERROR')
    assert.equal(cell('="abc'), '#ERROR')
    assert.equal(cell('=1 2'), '#ERROR')
    assert.equal(cell('=' + '('.repeat(150) + '1' + ')'.repeat(150)), '#ERROR')
    assert.equal(cell('=' + '-'.repeat(150) + '1'), '#ERROR')
    assert.equal(cell('=' + Array(3000).fill('1').join('+')), '#ERROR')   // too long
    assert.equal(cell('=' + Array(2000).fill('1').join('+')), '2000')
})

test("other tables: TABLE(…) and the legacy DB(…)", () => {
    assert.equal(cell('=TABLE("other").B6*2'), '30')
    assert.equal(cell("=TABLE('other').B6+A1"), '16')
    assert.equal(cell('=SUM(TABLE("other").A1:B6)'), '15')
    assert.equal(cell('=DB("Budget").B6'), '15')
    assert.equal(cell('=TABLE("other")'), '#NAME?')              // not a cell: an unknown function
})

test("ROW() reads the current row, where the context has one", () => {
    const row = {Prénom: 'Camille', Cotisation: '25'}
    const withRow = (f) => evaluateFormula(f, resolver, (name) => row[name])
    assert.equal(withRow('=ROW("Cotisation")*0.66'), '16.5')
    assert.equal(withRow('Bonjour {{ROW("Prénom")}} !'), 'Bonjour Camille !')
    assert.equal(withRow('=ROW("Absente")'), '')
    assert.equal(cell('=ROW("Prénom")'), '#REF!')                // no row here
})

test("TODAY() gives the date as date columns store it", () => {
    const ast = parseFormula('TODAY()')
    assert.equal(evaluate(ast, {now: () => new Date(2026, 11, 7)}), '2026-12-07')
})

test("results the old engine already gave stay the same", () => {
    // From the old engine (static/workspaces/formulaEngine.mjs before the rewrite), on the same sheet
    const kept = {
        '=SUM(A1:A2)*2': '6', '=CONCAT(B1,"!")': 'Camille, Martin!', '=MAX(A1:A2)+1': '3', '=-A1': '-1',
        '=IF(A1<3,SUM(A1:A2),0)': '3', '=CONCAT("a, b","c")': 'a, bc', '=A1+A2': '3', '=A1*A2': '2',
        '=SUM(A1:A3)': '3', '=MIN(A1:A2)': '1', '=TABLE("other").B6': '15',
    }
    for (const [formula, expected] of Object.entries(kept)) assert.equal(cell(formula), expected, formula)
    assert.equal(cell('plain text'), 'plain text')
    assert.equal(cell('Total : {{SUM(A1:A2)}} €'), 'Total : 3 €')
    assert.equal(cell('{{A1}} et {{A2}}'), '1 et 2')
    assert.equal(cell(''), '')
    assert.equal(cell('='), '')
})

// Note text as notes.mjs evaluates it (without the markdown): a hole that is no formula stays typed
const noteText = (text, render = toDisplay) => scanTemplate(text, {escapes: true}).map(part => {
    if (typeof part === 'string') return part
    const value = evaluateHole(part.expr, {bareNamesAsText: true, ownCells: false, cell: (ref, table) => (table ? resolver(ref, table) : '#REF!')})
    return value === null ? part.raw : render(value)
}).join('')

test("note text: every {{…}} is a formula, what is none stays as typed", () => {
    registerFunction('ECHO', (...args) => args.join('|'))
    assert.equal(noteText('a {{SUM(1,2)}} b'), 'a 3 b')
    assert.equal(noteText('{{IF(2>1,"oui","non")}}'), 'oui')
    assert.equal(noteText('{{SUM(1,2)+1}} et {{1+2}} et {{2*3*4}}'), '4 et 3 et 24')
    assert.equal(noteText('{{IF(1<2,"a<b","")}}'), 'a<b')
    assert.equal(noteText('{{5+TABLE("other").B6}}'), '20')
    assert.equal(noteText('{{B6}} {{Q4}} {{SUM(A1:A2)}}'), '{{B6}} {{Q4}} {{SUM(A1:A2)}}')   // no cells of its own: text
    assert.equal(noteText('{{x*y}} {{a-b}} {{N/A}} {{v2}}'), '{{x*y}} {{a-b}} {{N/A}} {{v2}}')   // names: placeholders
    assert.equal(noteText("{{ don't }} puis {{SUM(1,2)}}, it's"), "{{ don't }} puis 3, it's")    // an apostrophe is no quote
    assert.equal(noteText('{{ name }} et {{}}'), '{{ name }} et {{}}')       // a placeholder, not #NAME?
    assert.equal(noteText('{{ECHO(users, 3)}}'), 'users|3')                // bare names stay text there
    assert.equal(noteText('{{NOPE(1)}}'), '#NAME?')
    assert.equal(noteText('{{1 +* 2}} / {{SUM(1'), '{{1 +* 2}} / {{SUM(1')
    assert.equal(noteText('x }} y {{'), 'x }} y {{')
    assert.equal(noteText('\\{{1+1}} = {{1+1}}'), '{{1+1}} = 2')         // "\{{": a "{{" opening nothing
    assert.equal(noteText('{{ROW("Nom")}}'), '#REF!')                      // no row in a note
})

test("registered functions get plain values and may return anything", () => {
    registerFunction('TWICE', (v) => v * 2)
    registerFunction('ARGS', (...args) => JSON.stringify(args))
    registerFunction('NOTHING', () => undefined)
    assert.equal(cell('=TWICE(A1)+1'), '3')
    assert.equal(cell('=ARGS(A1:A3,"t",TRUE)'), '[[1,2,""],"t",true]')
    assert.equal(cell('=NOTHING()'), '')
    assert.equal(cell('=TWICE(C1)'), '#REF!')                    // an error never reaches it
})

test("PROGRESS is a value with a look: 75% as text, its ratio in arithmetic, its bar for a note", () => {
    assert.equal(cell('=PROGRESS(3,4)'), '75%')
    assert.equal(cell('=PROGRESS(A1,3)'), '33.3%')
    assert.equal(cell('=PROGRESS(3,4)*100'), '75')
    assert.equal(cell('=PROGRESS(3,4)>0.5'), 'TRUE')
    assert.equal(cell('=IF(PROGRESS(1,4),"commencé","rien")'), 'commencé')
    assert.equal(cell('="Avancement : "&PROGRESS(1,2)'), 'Avancement : 50%')
    assert.equal(cell('=PROGRESS(1,0)'), '#DIV/0!')
    assert.equal(cell('=PROGRESS(1,2,"carré")'), '#VALUE!')
    assert.equal(cell('=PROGRESS(D1,2)'), '#VALUE!')
    const value = evaluate(parseFormula('PROGRESS(5, 4, "Circular")'))
    assert.equal(value.kind, 'progress')
    assert.deepEqual(value.data, {shape: 'circular', percent: 125, filled: 100})   // the bar stops at 100
    const drawn = noteText('a {{PROGRESS(1,4)}} b', (v) => `<bar ${v.data.filled}>`)
    assert.equal(drawn, 'a <bar 25> b')
    assert.equal(noteText('{{PROGRESS(1, 4, circular)}}'), '25%')   // bare name, as note text writes it
})

test("a value still loading spreads as … and is no error for IFERROR", () => {
    registerFunction('LATER', () => new PendingValue())
    assert.equal(cell('=LATER()'), '…')
    assert.equal(cell('=LATER()*2+1'), '…')
    assert.equal(cell('=SUM(A1,LATER())'), '…')
    assert.equal(cell('=IFERROR(LATER(),0)'), '…')
    assert.equal(cell('=IF(TRUE,1,LATER())'), '1')
    assert.equal(cell('Total : {{LATER()}}'), 'Total : …')
})

test("scanReferences finds cells, even in a formula being typed", () => {
    assert.deepEqual(scanReferences('SUM(A1:B2)+C3'), [
        {table: null, from: 'A1', to: 'B2'}, {table: null, from: 'C3', to: null}])
    assert.deepEqual(scanReferences('TABLE("u-1").B6*2+A1'), [
        {table: 'u-1', from: 'B6', to: null}, {table: null, from: 'A1', to: null}])
    assert.deepEqual(scanReferences('"A1" & B2'), [{table: null, from: 'B2', to: null}])   // not in text
    assert.deepEqual(scanReferences('SUM(A1:B2'), [{table: null, from: 'A1', to: 'B2'}])
    assert.deepEqual(scanReferences('A1+"unclosed B2'), [{table: null, from: 'A1', to: null}])
    assert.deepEqual(scanReferences('LOG10(2)'), [])
    assert.deepEqual(expandRange('B2:A1'), ['A1', 'A2', 'B1', 'B2'])
})

test("scanTemplate splits text around {{…}}", () => {
    assert.deepEqual(scanTemplate('a {{x}} b'), ['a ', {expr: 'x', raw: '{{x}}'}, ' b'])
    assert.deepEqual(scanTemplate('{{"}}"}}'), [{expr: '"}}"', raw: '{{"}}"}}'}])
    assert.deepEqual(scanTemplate('{{a {{b}} c}}'), [{expr: 'a {{b}} c', raw: '{{a {{b}} c}}'}])
    assert.deepEqual(scanTemplate('{{open'), ['{{open'])
    assert.deepEqual(scanTemplate(''), [])
    assert.deepEqual(scanTemplate('a \\{{x}} {{y}}', {escapes: true}), ['a {{x}} ', {expr: 'y', raw: '{{y}}'}])
    assert.deepEqual(scanTemplate('a \\{{x}}'), ['a \\', {expr: 'x', raw: '{{x}}'}])   // sheets: no escape
})

test("syntax errors say where", () => {
    assert.throws(() => parseFormula('1 + * 2'), (e) => e instanceof FormulaSyntaxError && e.pos === 4)
    assert.equal(evaluate(parseFormula('A1'), {}).code, '#REF!')
    assert.equal(evaluate(parseFormula('A1'), {cell: () => ''}), BLANK)
})

// ─── Printer round trip (fuzz) ────────────────────────────────────────

function rng(seed) {
    let s = seed >>> 0
    return () => {
        s = (s + 0x6D2B79F5) >>> 0
        let t = s
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}
const pick = (rand, list) => list[Math.floor(rand() * list.length)]

function randomAst(rand, depth) {
    const leaf = depth <= 0 || rand() < 0.3
    if (leaf) {
        switch (pick(rand, ['num', 'str', 'bool', 'ref', 'range', 'name', 'table'])) {
            case 'num': return {type: 'num', value: pick(rand, [0, 1, 2.5, 10, 1e21, 0.001, 123456789])}
            case 'str': return {type: 'str', value: pick(rand, ['', 'a', 'a"b', "l'été", 'x\\', '\\"', '}}', 'a,b'])}
            case 'bool': return {type: 'bool', value: rand() < 0.5}
            case 'ref': return {type: 'ref', ref: pick(rand, ['A1', 'B2', 'ZZ10', 'AB300']), table: null}
            case 'range': return {type: 'range', from: 'A1', to: pick(rand, ['A3', 'C2']), table: null}
            case 'name': return {type: 'name', name: pick(rand, ['foo', 'Total', 'x_1'])}
            case 'table': return {type: 'ref', ref: 'B6', table: {kind: pick(rand, ['TABLE', 'DB']), id: pick(rand, ['u-1', 'a"b'])}}
        }
    }
    switch (pick(rand, ['binary', 'binary', 'unary', 'percent', 'call'])) {
        case 'binary': return {
            type: 'binary', op: pick(rand, ['=', '<>', '<', '>', '<=', '>=', '&', '+', '-', '*', '/', '^']),
            left: randomAst(rand, depth - 1), right: randomAst(rand, depth - 1),
        }
        case 'unary': return {type: 'unary', op: pick(rand, ['-', '+']), arg: randomAst(rand, depth - 1)}
        case 'percent': return {type: 'percent', arg: randomAst(rand, depth - 1)}
        case 'call': return {
            type: 'call', name: pick(rand, ['SUM', 'IF', 'CONCAT', 'FOO']),
            args: Array.from({length: Math.floor(rand() * 3)}, () => randomAst(rand, depth - 1)),
        }
    }
}

test("printFormula prints what parses back to the same tree (2000 random trees)", () => {
    const rand = rng(42)
    for (let n = 0; n < 2000; n++) {
        const ast = randomAst(rand, 5)
        const printed = printFormula(ast)
        assert.deepEqual(parseFormula(printed), ast, printed)
    }
})

test("text that looks like a number keeps how it is written", () => {
    const cells = {A1: '0612345678', A2: '007', A3: '1.10', A4: 'True', A5: 'true', A6: '12345678901234567890', A7: '5'}
    const at = (f) => evaluateFormula(f, (ref) => cells[ref])
    assert.equal(at('=A1'), '0612345678')
    assert.equal(at('="Tél : "&A1'), 'Tél : 0612345678')
    assert.equal(at('=A1+1'), '612345679')
    assert.equal(at('=A2'), '007')
    assert.equal(at('=A2*2'), '14')
    assert.equal(at('=A3'), '1.10')
    assert.equal(at('=SUM(A2:A3)'), '8.1')
    assert.equal(at('=A2=7'), 'TRUE')
    assert.equal(at('=A4'), 'True')                      // text, not a boolean
    assert.equal(at('=A5'), 'TRUE')                      // a checkbox
    assert.equal(at('=A6'), '12345678901234567890')
    assert.equal(at('=A7'), '5')
    registerFunction('RAW', (v) => typeof v + ':' + v)
    assert.equal(at('=RAW(A1)'), 'string:0612345678')    // an app function gets the cell as written
})

test("an evaluation has a budget: a huge repeated range or a chain stops with #NUM!", () => {
    const start = Date.now()
    assert.equal(cell('=SUM(A1:A99999,A1:A99999,A1:A99999)'), '#NUM!')
    assert.equal(cell('=COUNT(' + Array(1200).fill('A1:A99999').join(',') + ')'), '#NUM!')
    assert.ok(Date.now() - start < 2000, 'stopped early')
    // A chain reading itself twice per step: 2^30 reads without a budget
    const chain = (ref) => {
        const k = Number(ref.slice(1))
        return k === 1 ? 1 : evaluateFormula(`=A${k - 1}+A${k - 1}`, chain)
    }
    const t = Date.now()
    assert.equal(evaluateFormula("=A31", chain), "#NUM!")
    assert.equal(evaluateFormula("=A11", chain), "1024")              // a short chain is fine
    assert.ok(Date.now() - t < 3000, 'chain stopped early')
})

test("app functions take bare names as text; builtins do not; odd numbers are errors", () => {
    registerFunction('ECHO2', (...args) => args.join('|'))
    assert.equal(cell('=ECHO2(users, 3)'), 'users|3')    // DASHBOARD(users) in a sheet, as before
    assert.equal(cell('=SUM(users)'), '#NAME?')
    assert.equal(cell('=1e999'), '#NUM!')
    assert.equal(cell('=0^0'), '#NUM!')
})
