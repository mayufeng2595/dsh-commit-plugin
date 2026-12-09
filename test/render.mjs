/**
 * Structural render test: extract the view's pure render helpers from
 * `client.js`, run them with a minimal `h()`, and assert on the resulting
 * element tree. This checks the layout the browser would draw without needing
 * a live page.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

/**
 * Slice one `function name(...) { ... }` declaration out of the source.
 * @param {string} name - function name.
 * @returns {string} the function source.
 */
function extractFunction(name) {
  const marker = `    function ${name}(`
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `function ${name} not found in client.js`)
  // Skip the parameter list first: a destructured parameter contains braces.
  let parens = 0
  let bodyStart = -1
  for (let index = start + marker.length - 1; index < source.length; index += 1) {
    const char = source[index]
    if (char === '(') parens += 1
    else if (char === ')') {
      parens -= 1
      if (parens === 0) { bodyStart = source.indexOf('{', index); break }
    }
  }
  assert.ok(bodyStart >= 0, `cannot find the body of ${name}`)
  let depth = 0
  for (let index = bodyStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error(`unterminated function ${name}`)
}

/**
 * Build the sandbox that evaluates the extracted helpers.
 * @returns {object} scope with `h`, `React`, and the extracted functions.
 */
function loadHelpers() {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) })
  const React = { Fragment: 'Fragment' }
  const names = [
    'statusLabel', 'statusCode', 'splitFiles', 'buildTree', 'pathParts', 'emptyState', 'PanelIcon', 'Chevron',
    'renderPreview', 'renderLines', 'hasWorkingTreeContent', 'renderBody', 'renderHistory', 'graphRows', 'graphCell', 'GitCommitSettingsCard',
    'renderCommitDetail', 'renderCommitMenu', 'diffPlacementOptions', 'panelPlacementOptions', 'renderSeatSwitcher', 'sendDiffToSeat',
    'opensDiffOnDblClick',
    'fileBaseName', 'absolutePath', 'fileMenuGroups', 'menuPlacement', 'renderFileMenu', 'renderFileConfirm',
    'pathMatchParts',
    'diffFloatRect', 'floatSized', 'markFloatSized', 'findDiffTabRecord', 'seatSessionId',
    'diffText', 'changeBlocks', 'renderBridge',
    'renderHunkRail', 'hunksPayloadOf',
    'splitPlanRequestOf', 'splitDraftOf', 'splitUnitsOfBatch', 'splitUnitId', 'splitMoveUnit', 'splitRemoveBatch',
    'splitAddBatch', 'splitPayloadOf', 'splitFileOf', 'splitBlockStatsOf', 'renderSplitDialog',
    'BranchIcon', 'PullIcon', 'PushIcon', 'RemoteIcon', 'HistoryIcon', 'TagIcon', 'PlusIcon', 'MinusIcon',
    'CherryPickIcon', 'RevertIcon', 'ResetToIcon',
    'matchesQuery', 'sinceForPreset', 'filterBranches', 'syncActions', 'branchActions', 'findBranch', 'submenuPlacement',
    'renderBranchSubmenu',
    'renderBranchPopup', 'diffRemotes',
    'renderBranchDialog',
    'renderOpProgress',
    'CloseIcon',
    'SeatInlineIcon', 'SeatSidebarIcon', 'SeatFloatIcon',
    'KeyIcon', 'authBlocked', 'errorText',
    'readMessageHistory', 'pushMessageHistory', 'renderMsgHistoryMenu',
  ]
  const body = names.map(extractFunction).join('\n\n')
  const factory = new Function('h', 'React', 'CSS', `
// The panel's own hooks stay off-limits (a component test renders helpers, not
// the live view); the configuration section is rendered, so it gets inert ones.
const { Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = {
  ...React,
  useCallback: fn => fn,
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}
// The glyph helper the icon functions share.
const icon = (paths, size) => h('svg', { width: size ?? 15, height: size ?? 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' }, ...paths)
// The module constants and the browser face the diff-seat helpers read.
const DIFF_TAB_ID = 'git-commit-diff'
const FLOAT_SIZED_KEY = 'dsh-git-commit.float-sized.v1'
const MSG_HISTORY_KEY = 'dsh-git-commit.msg-history.v1.'
const MSG_HISTORY_LIMIT = 20
const diffSeatReports = new Map()
const window = {
  innerWidth: 1440,
  innerHeight: 900,
  localStorage: (() => { const store = new Map(); return { getItem: key => store.has(key) ? store.get(key) : null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key) } })(),
}
${body}
return { ${names.join(', ')}, diffSeatReports, window }
`)
  return factory(h, React, '.dshgc-card{}')
}

const ui = loadHelpers()

/** Collect every node of one type in a rendered tree. */
function collect(node, predicate, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) collect(child, predicate, out)
  return out
}

/** Find host elements with one props shape. */
const elements = (tree, type) => collect(tree, node => node.type === type)

const t = key => key

/** Row-open calls: single clicks (mark the row) vs double clicks (open the diff). */
const previewCalls = []
const singleCalls = []

/** One tracked file, one untracked file, mirroring the host's status payload. */
const files = [
  { path: 'src/app.ts', origPath: null, index: '.', worktree: 'M', kind: 'modified', additions: 2, deletions: 1, binary: false, touched: true },
  { path: 'docs/readme.md', origPath: null, index: '?', worktree: '?', kind: 'untracked', additions: 3, deletions: 0, binary: false, touched: false },
]
const selected = new Set(['src/app.ts'])
const trackedPreview = {
  path: 'src/app.ts',
  kind: 'text',
  untracked: false,
  additions: 1,
  deletions: 1,
  truncated: false,
  oldRef: '4f3a2c1',
  rows: [
    { type: 'hunk', text: '@@ -1,1 +1,2 @@' },
    { type: 'ctx', oldNo: 1, newNo: 1, oldText: 'one', newText: 'one' },
    { type: 'mod', oldNo: 2, newNo: 2, oldText: 'const two = 1', newText: 'const TWO = 1', oldRanges: [[6, 9]], newRanges: [[6, 9]] },
    { type: 'add', newNo: 3, newText: 'three' },
  ],
}
const untrackedFilePreview = {
  path: 'docs/readme.md',
  kind: 'text',
  untracked: true,
  additions: 2,
  deletions: 0,
  truncated: false,
  oldRef: '4f3a2c1',
  rows: [{ type: 'add', newNo: 1, newText: '# Title' }, { type: 'add', newNo: 2, newText: '' }],
}

const baseView = {
  cwd: '/repo',
  data: { repo: { root: '/repo', branch: 'main' }, files },
  files,
  loadError: '',
  t,
  selected,
  toggleSelected: () => {},
  toggleSection: () => {},
  groupByDir: true,
  collapsedDirs: new Set(),
  collapsedSections: new Set(),
  toggleSectionCollapse: () => {},
  toggleDir: () => {},
  busy: false,
  retry: () => {},
  initRepository: () => {},
  selectedPath: 'src/app.ts',
  preview: trackedPreview,
  openPreview: file => previewCalls.push(file.path),
  clickFileRow: file => singleCalls.push(file.path),
  splitRatio: 0.5,
  diffBoxRef: { current: null },
  leftPaneRef: { current: null },
  rightPaneRef: { current: null },
  startSplitDrag: () => {},
  syncPaneScroll: () => {},
  listWidth: null,
  splitRef: { current: null },
  startListDrag: () => {},
  saveState: 'idle',
  editBodyRef: { current: null },
  editGutterRef: { current: null },
  onEditInput: () => {},
}

// ---- 1. layout is a two-column split with the list on the left ----
const tree = ui.renderBody(baseView)
const split = elements(tree, 'div').filter(node => node.props.className === 'dshgc-split')
assert.equal(split.length, 1, 'body is one split container')
const listCol = elements(tree, 'div').filter(node => node.props.className === 'dshgc-listcol')
const previewCol = elements(tree, 'div').filter(node => node.props.className === 'dshgc-previewcol')
assert.equal(listCol.length, 1, 'left column holds the file list')
assert.equal(previewCol.length, 1, 'right column holds the preview')

// ---- 2. both section headers carry a select-all checkbox ----
const sectionChecks = elements(tree, 'input').filter(node => node.props.className === 'dshgc-section-check')
assert.equal(sectionChecks.length, 2, 'both groups have a select-all checkbox')
// The first section has 1 of 1 selected → checked; the unversioned one 0 of 1.
assert.equal(sectionChecks[0].props.checked, true)
assert.equal(sectionChecks[1].props.checked, false)
assert.equal(typeof sectionChecks[0].props.onChange, 'function', 'section checkbox toggles the whole group')

// A group folds like a tree node and hides its files.
const sectionToggles = elements(tree, 'button').filter(node => node.props.className === 'dshgc-section-toggle')
assert.equal(sectionToggles.length, 2, 'each group has a folding toggle')
assert.equal(sectionToggles[0].props['aria-expanded'], true)
assert.equal(typeof sectionToggles[0].props.onClick, 'function', 'the toggle folds the group')
const folded = ui.renderBody({ ...baseView, collapsedSections: new Set(['unversioned']) })
const foldedButtons = elements(folded, 'button').filter(node => node.props.className === 'dshgc-row-main')
assert.equal(foldedButtons.length, 1, 'a folded group hides every file beneath it')
const foldedToggles = elements(folded, 'button').filter(node => node.props.className === 'dshgc-section-toggle')
assert.equal(foldedToggles[1].props['aria-expanded'], false, 'the folded group reports its state')

// Folded groups still keep their own select-all checkbox reachable.
assert.equal(elements(folded, 'input').filter(node => node.props.className === 'dshgc-section-check').length, 2)

// ---- 3. row checkboxes are the only selection control ----
const rowChecks = elements(tree, 'input').filter(node => node.props.className === 'dshgc-row-check')
assert.equal(rowChecks.length, 2, 'one checkbox per file')
const rowButtons = elements(tree, 'button').filter(node => node.props.className === 'dshgc-row-main')
assert.equal(rowButtons.length, 2, 'one preview opener per file')
// Clicking the row must open the preview, never toggle selection.
assert.equal(rowButtons[0].props.onClick.toString().includes('toggleSelected'), false)
// Inline: one click opens, and no double-click handler waits in the wings.
rowButtons[0].props.onClick()
assert.deepEqual(previewCalls, ['src/app.ts'], 'an inline row opens on a single click')
assert.equal(rowButtons[0].props.onDoubleClick, undefined, 'inline rows need no double click')
assert.equal(String(rowButtons[1].props.title).includes('list.dblHint'), false, 'no double-click hint inline')
previewCalls.length = 0
singleCalls.length = 0

// ---- 3b. the file row's context menu ----
const fileMenuCalls = []
const fileMenuActions = []
const stagedNew = { ...files[0], index: 'A', worktree: '.', kind: 'added' }
const conflicted = { ...files[0], index: 'U', worktree: 'U', kind: 'conflict' }

/**
 * The working-tree list with one file's menu open.
 * @param {object} file - the right-clicked status entry.
 * @param {object} [extra] - view fields to override.
 * @returns {object} the rendered body.
 */
function fileMenuView(file, extra = {}) {
  return ui.renderBody({
    ...baseView,
    onFileMenu: (entry, event) => { fileMenuCalls.push([entry.path, event.clientX, event.clientY]) },
    onFileMenuAction: id => { fileMenuActions.push(id) },
    fileMenu: { file, x: 40, y: 60 },
    fileMenuRef: { current: null },
    fileMenuBusy: false,
    ...extra,
  })
}

/** The menu box inside a rendered body. */
const fileMenuOf = tree => elements(tree, 'div').find(node => String(node.props.className).includes('dshgc-file-menu'))
/** The labels one rendered menu carries, in order. */
const fileMenuLabels = tree => elements(fileMenuOf(tree), 'button').map(node => node.children[0])

assert.deepEqual(fileMenuLabels(fileMenuView(files[0])),
  ['file.copyName', 'file.copyPath', 'file.rollback', 'file.history'], 'a changed file rolls back and reads its history')
assert.deepEqual(fileMenuLabels(fileMenuView(files[1])),
  ['file.copyName', 'file.copyPath', 'file.delete', 'file.ignore'], 'a new file is deleted or ignored, never rolled back')
assert.deepEqual(fileMenuLabels(fileMenuView(stagedNew)),
  ['file.copyName', 'file.copyPath', 'file.rollback', 'file.delete', 'file.history'], 'a staged new file offers both ways out')
assert.deepEqual(fileMenuLabels(fileMenuView(conflicted)),
  ['file.copyName', 'file.copyPath', 'file.acceptOurs', 'file.acceptTheirs', 'file.history'],
  'a conflicted file offers both sides and its history')
// Copy first, then the file's own fate, then the history: three groups.
assert.equal(elements(fileMenuOf(fileMenuView(stagedNew)), 'div')
  .filter(node => node.props.className === 'dshgc-commit-menu-sep').length, 2)
assert.equal(fileMenuOf(fileMenuView(files[0])).props['aria-label'], 'file.menu')
assert.deepEqual(fileMenuOf(fileMenuView(files[0])).props.style, { left: '40px', top: '60px' }, 'the menu opens at the pointer')
elements(fileMenuOf(fileMenuView(files[1])), 'button').forEach(button => button.props.onClick())
assert.deepEqual(fileMenuActions, ['copyName', 'copyPath', 'delete', 'ignore'], 'each entry runs its own operation')
fileMenuActions.length = 0
assert.deepEqual(elements(fileMenuOf(fileMenuView(files[0], { fileMenuBusy: true })), 'button').map(node => node.props.disabled),
  [true, true, true, true], 'a running operation disables the entries')
// Without a right-click state the list draws no menu, but every row answers one.
const plainRows = elements(ui.renderBody({
  ...baseView,
  onFileMenu: (entry, event) => { fileMenuCalls.push([entry.path, event.clientX, event.clientY]) },
}), 'div').filter(node => String(node.props.className).includes('dshgc-row '))
assert.equal(plainRows.length, 2, 'one menu handler per file row')
plainRows[1].props.onContextMenu({ preventDefault: () => {}, clientX: 12, clientY: 34 })
assert.deepEqual(fileMenuCalls, [['docs/readme.md', 12, 34]], 'the right click names the row and the pointer')
assert.equal(elements(ui.renderBody(baseView), 'div').some(node => String(node.props.className).includes('dshgc-file-menu')), false,
  'and no menu is drawn without a right click')
const groupedRows = elements(fileMenuView(files[0], { groupByDir: true }), 'div')
  .filter(node => String(node.props.className).includes('dshgc-row '))
assert.equal(typeof groupedRows[0].props.onContextMenu, 'function', 'a grouped row opens the same menu')

// The copied path is the one on disk: the root the Host reported, in its own
// separators, with the file's slashes converted.
assert.equal(ui.absolutePath('/repo', 'src/app.ts'), '/repo/src/app.ts')
assert.equal(ui.absolutePath('/repo/', './src/app.ts'), '/repo/src/app.ts')
assert.equal(ui.absolutePath('C:\\Users\\me\\repo', 'src/app.ts'), 'C:\\Users\\me\\repo\\src\\app.ts')
assert.equal(ui.absolutePath('', 'src/app.ts'), 'src/app.ts', 'no root is not a crash')
assert.equal(ui.fileBaseName('src/designer/App.vue'), 'App.vue')
assert.equal(ui.fileBaseName('README.md'), 'README.md')

// Both floating menus clamp to the same box: the pointer is a wish, the body
// is the rule.
assert.deepEqual(ui.menuPlacement(
  { x: 120, y: 200 },
  { left: 0, top: 100, right: 1000, bottom: 760 },
  { left: 0, top: 0 },
  { width: 200, height: 120 },
), { left: 120, top: 200 }, 'a pointer with room keeps the menu where it landed')
assert.deepEqual(ui.menuPlacement(
  { x: 980, y: 700 },
  { left: 0, top: 100, right: 1000, bottom: 760 },
  { left: 0, top: 0 },
  { width: 200, height: 120 },
), { left: 792, top: 632 }, 'a pointer near the foot folds the menu back inside')

// ---- 4. the tracked preview is two independently scrollable versions ----
const diffBox = elements(tree, 'div').filter(node => node.props.className === 'dshgc-diff-box')
assert.equal(diffBox.length, 1, 'the versions sit in one fixed-width box')
const panes = elements(tree, 'div').filter(node => node.props.className === 'dshgc-pane')
assert.equal(panes.length, 2, 'one pane per version')
// Both panes read one variable, so the drag can repaint without React.
assert.deepEqual(diffBox[0].props.style, { '--dshgc-left-share': '50.00%' }, 'the box carries the share')
assert.equal(panes[0].props.style.flexBasis, 'var(--dshgc-left-share,50%)', 'the left pane takes the share')
assert.equal(panes[1].props.style.flexBasis, 'calc(100% - var(--dshgc-left-share,50%))', 'the right pane takes the rest')
const wide = ui.renderBody({ ...baseView, splitRatio: 0.7 })
assert.deepEqual(
  elements(wide, 'div').find(node => node.props.className === 'dshgc-diff-box').props.style,
  { '--dshgc-left-share': '70.00%' },
  'a dragged ratio reaches the box as a percentage',
)
const scrollers = elements(tree, 'div').filter(node => node.props.className === 'dshgc-pane-scroll')
assert.equal(scrollers.length, 2, 'each version owns a scroll area')
assert.equal(typeof scrollers[0].props.onScroll, 'function', 'vertical scrolling is mirrored between panes')

// Changed blocks get a tick on the scroll rail; clicking one jumps to it.
const rails = elements(tree, 'div').filter(node => node.props.className === 'dshgc-marks')
assert.equal(rails.length, 2, 'both versions carry a change rail')
assert.ok(rails[0].children.length >= 1, 'the previous version marks its changed blocks')
assert.ok(rails[1].children.length >= 1, 'the working tree marks its changed blocks')
assert.equal(typeof rails[0].children[0].props.onMouseDown, 'function', 'a tick jumps to its block')
assert.ok(String(rails[0].children[0].props.className).includes('dshgc-mark-del'))
assert.ok(String(rails[1].children[0].props.className).includes('dshgc-mark-add'))

// Each pane head names the version it shows.
const paneHeads = elements(tree, 'div').filter(node => node.props.className === 'dshgc-pane-head')
assert.equal(paneHeads.length, 2)
const titles = paneHeads.map(head => head.children[0].children[0])
assert.deepEqual(titles, ['preview.old', 'preview.new'])
const refs = paneHeads.map(head => head.children[1].children[0])
assert.equal(refs[0], 'HEAD 4f3a2c1', 'the left head names the baseline commit')
assert.equal(refs[1], 'preview.workingTree', 'the right head names the working tree')

// The divider is draggable.
const splitters = elements(tree, 'div').filter(node => node.props.className === 'dshgc-splitter')
assert.equal(splitters.length, 1, 'a draggable divider sits between the versions')
assert.equal(splitters[0].props.role, 'separator')
assert.equal(typeof splitters[0].props.onMouseDown, 'function')

// The file list has a divider of its own, between it and the diff.
const listSplit = elements(tree, 'div').filter(node => node.props.className === 'dshgc-splitter dshgc-list-split')
assert.equal(listSplit.length, 1, 'the list edge is draggable too')
assert.equal(listSplit[0].props.role, 'separator')
assert.equal(listSplit[0].props.title, 'list.resize')
assert.equal(typeof listSplit[0].props.onMouseDown, 'function')
// Order matters: the divider has to sit between the two columns it moves.
const splitChildren = split[0].children.map(node => node.props.className.split(' ')[0])
assert.deepEqual(splitChildren, ['dshgc-listcol', 'dshgc-splitter', 'dshgc-previewcol'])
assert.equal(split[0].props.style, null, 'an untouched list keeps the CSS width')
const sized = ui.renderBody({ ...baseView, listWidth: 320 })
assert.deepEqual(
  elements(sized, 'div').find(node => node.props.className === 'dshgc-split').props.style,
  { '--dshgc-list-width': '320px' },
  'a dragged list hands its width to the stylesheet',
)

// The previous version keeps the diff rows (with hunk markers); the working
// tree side is the editor.
const lines = elements(tree, 'div').filter(node => String(node.props.className).startsWith('dshgc-line'))
assert.ok(lines.length > 0, 'the previous version renders diff rows')
const leftLines = elements(scrollers[0], 'div')
  .filter(node => String(node.props.className).startsWith('dshgc-line'))
assert.deepEqual(leftLines.map(line => line.props.className), [
  'dshgc-line dshgc-line-hunk',
  'dshgc-line dshgc-line-ctx',
  'dshgc-line dshgc-line-del',
  'dshgc-line dshgc-line-void',
], 'the old side keeps hunk, context and deleted rows, with an empty slot for the added line')
const rightLines = elements(scrollers[1], 'div')
  .filter(node => String(node.props.className).startsWith('dshgc-editline'))
assert.equal(rightLines.length, leftLines.length, 'both versions render the same row count')
assert.ok(rightLines.some(line => line.props.className.includes('dshgc-editline-add')), 'the new side paints the added line')

// A modified line marks the words that moved, on both sides of the same row.
const wordMarks = elements(tree, 'span').filter(node => String(node.props.className).startsWith('dshgc-word'))
assert.deepEqual(wordMarks.map(node => node.props.className), [
  'dshgc-word dshgc-word-del',
  'dshgc-word dshgc-word-add',
], 'each side marks its own half of the edit')
assert.deepEqual(wordMarks.map(node => node.children.join('')), ['two', 'TWO'], 'the marks hold the changed words')
assert.equal(ui.diffText('plain', undefined, 'add'), 'plain', 'no ranges leaves the line alone')
assert.equal(ui.diffText(undefined, [[0, 1]], 'del'), '', 'a side with no line renders nothing')

// The connector between the panes draws one shape per changed block, placed by
// row so it lands on the same band the two versions show.
const bridge = elements(splitters[0], 'div').filter(node => node.props.className === 'dshgc-bridge')
assert.equal(bridge.length, 1, 'the divider carries the connector column')
assert.deepEqual(
  elements(bridge[0], 'div').filter(node => node.props.className === 'dshgc-bridge-mark').map(node => node.props.style),
  [{ top: '36px', height: '36px' }],
  'one shape covers the modified row and the added row after it',
)
assert.deepEqual(ui.changeBlocks(trackedPreview.rows), [{ start: 2, end: 3 }], 'hunk and context rows are not changes')
assert.equal(ui.renderBridge([]), null, 'a file with no changes draws no connector')

// ---- 5b. block-level partial commit ----
// Two `-U0` hunks the host found for the open file, mapped onto the pane's row runs.
const railBlocks = [
  { id: 0, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: '@@ -1 +1 @@', selectable: true },
  { id: 1, oldStart: 9, oldLines: 1, newStart: 9, newLines: 1, header: '@@ -9 +9 @@', selectable: true },
]
const railRows = [{ start: 2, end: 2 }, { start: 9, end: 9 }]
const railNode = ui.renderHunkRail({ blocks: railBlocks, rowBlocks: railRows, off: new Set([1]), onToggle: () => {}, t, path: 'src/app.ts' })
const railBoxes = elements(railNode, 'input')
assert.equal(railBoxes.length, 2, 'one checkbox per change block')
assert.deepEqual(railBoxes.map(box => box.props.checked), [true, false], 'the ticked-out block reads unchecked')
assert.deepEqual(railBoxes.map(box => box.props.style.top), ['37px', '163px'], 'each box floats at its block\'s first row')
assert.equal(ui.renderHunkRail({ blocks: [railBlocks[0]], rowBlocks: [railRows[0]], onToggle: () => {}, t, path: 'x' }), null, 'a single block leaves nothing to choose')
assert.equal(ui.renderHunkRail({ blocks: railBlocks, rowBlocks: railRows, onToggle: undefined, t, path: 'x' }), null, 'without a handler the rail hides')
assert.equal(ui.renderHunkRail({ blocks: railBlocks, rowBlocks: [railRows[0]], onToggle: () => {}, t, path: 'x' }), null, 'a block/row count mismatch hides the rail rather than guessing')

const railPreview = { path: 'src/app.ts', blocks: railBlocks }
const railSelected = [{ path: 'src/app.ts' }]
assert.deepEqual(ui.hunksPayloadOf(railPreview, new Map(), railSelected), [], 'no exclusions means a whole-file commit')
assert.deepEqual(ui.hunksPayloadOf(railPreview, new Map([['src/app.ts', new Set([1])]]), railSelected), [{ path: 'src/app.ts', ids: [0] }], 'ticking out one block keeps the other')
assert.deepEqual(ui.hunksPayloadOf(railPreview, new Map([['src/app.ts', new Set([0, 1])]]), railSelected), [{ path: 'src/app.ts', ids: [] }], 'ticking out every block sends an empty set')
assert.deepEqual(ui.hunksPayloadOf({ path: 'src/app.ts', blocks: [railBlocks[0]] }, new Map([['src/app.ts', new Set([0])]]), railSelected), [], 'a one-block file is never cut by block')
assert.deepEqual(ui.hunksPayloadOf(railPreview, new Map([['src/app.ts', new Set([1])]]), []), [], 'an unselected file carries no block payload')

// Both panes hold exactly one row per diff row, empty slots included: that is
// what keeps the two versions level, so a placeholder cannot collapse to 0px.
const lineRule = source.match(/^\.dshgc-line\{([^}]*)\}$/m)
assert.ok(lineRule !== null && /min-height:18px/.test(lineRule[1]), 'a diff row is 18px tall even as a placeholder')
const splitterRule = source.match(/^\.dshgc-splitter\{([^}]*)\}$/m)
assert.ok(splitterRule !== null && /position:relative/.test(splitterRule[1]), 'the connector can be placed inside the divider')

// ---- 5. an untracked preview is one full-width pane, all added ----
const fullTree = ui.renderBody({ ...baseView, selectedPath: 'docs/readme.md', preview: untrackedFilePreview, selected: new Set() })
const fullPanes = elements(fullTree, 'div').filter(node => node.props.className === 'dshgc-pane dshgc-pane-single')
assert.equal(fullPanes.length, 1, 'an untracked file uses a single pane')
assert.equal(elements(fullTree, 'div').filter(node => node.props.className === 'dshgc-splitter').length, 0, 'no divider without two versions')
const fullLines = elements(fullTree, 'div').filter(node => String(node.props.className).includes('dshgc-editline-add'))
assert.ok(fullLines.length >= 2, 'every untracked line counts as added')

// ---- 6. no preview selected → the hint occupies the right column ----
const emptyTree = ui.renderBody({ ...baseView, selectedPath: '', preview: null })
const hint = elements(emptyTree, 'div').filter(node => node.props.className === 'dshgc-preview-empty')
assert.equal(hint.length, 1, 'an empty right pane explains itself')
assert.equal(hint[0].children[0], 'preview.hint')

// ---- 5b. a deleted file names the empty side instead of showing a blank column ----
const deletedPreview = {
  path: 'src/gone.java',
  kind: 'text',
  untracked: false,
  oldRef: '4f3a2c1',
  additions: 0,
  deletions: 2,
  truncated: false,
  rows: [
    { type: 'hunk', text: '@@ -1,2 +0,0 @@' },
    { type: 'del', oldNo: 1, oldText: 'one' },
    { type: 'del', oldNo: 2, oldText: 'two' },
  ],
}
const deletedTree = ui.renderBody({ ...baseView, selectedPath: 'src/gone.java', preview: deletedPreview })
const notes = elements(deletedTree, 'div').filter(node => node.props.className === 'dshgc-pane-note')
assert.equal(notes.length, 1, 'the working-tree column explains itself')
assert.equal(notes[0].children[0], 'preview.deleted', 'it says the file is deleted')
assert.equal(ui.hasWorkingTreeContent(deletedPreview.rows), false, 'a deleted file has no new lines')
assert.equal(ui.hasWorkingTreeContent(trackedPreview.rows), true, 'a modified file keeps new lines')

// ---- 5c. the working-tree side is always editable, styled as the diff ----
const bodies = elements(tree, 'div').filter(node => node.props.className === 'dshgc-editbody')
assert.equal(bodies.length, 1, 'the working tree is one editable body')
assert.equal(bodies[0].props.contentEditable, 'plaintext-only', 'typing works in place, with no edit mode')
assert.equal(typeof bodies[0].props.onInput, 'function', 'input feeds the gutter and the autosave')
assert.equal(elements(tree, 'textarea').length, 0, 'there is no separate editor control')
const blocks = elements(bodies[0], 'div').filter(node => String(node.props.className).startsWith('dshgc-editline'))
assert.equal(blocks.length, 4, 'every row keeps a block, so both columns stay aligned')
assert.equal(blocks.filter(node => node.props.contentEditable === false).length, 1, 'the hunk row stays a placeholder')
assert.ok(blocks.some(node => node.props.className.includes('dshgc-editline-add')), 'changed lines keep the added colour')
assert.ok(blocks.some(node => node.props.className.includes('dshgc-editline-ctx')), 'context lines keep their plain look')
const gutters = elements(tree, 'div').filter(node => node.props.className === 'dshgc-gutter')
assert.equal(gutters.length, 1, 'a gutter column carries the line numbers')
assert.equal(
  elements(tree, 'button').filter(node => String(node.props.className).startsWith('dshgc-pane-action')).length,
  0, 'no save or cancel buttons remain',
)

// A truncated preview must not be written back from a partial body.
const bigTree = ui.renderBody({ ...baseView, preview: { ...trackedPreview, truncated: true } })
const bigBody = elements(bigTree, 'div').filter(node => node.props.className === 'dshgc-editbody')[0]
assert.equal(bigBody.props.contentEditable, false, 'a truncated file stays read-only')

// An untracked file edits in the same body.
const untrackedTree = ui.renderBody({ ...baseView, selectedPath: 'docs/readme.md', preview: untrackedFilePreview, selected: new Set() })
assert.equal(
  elements(untrackedTree, 'div').filter(node => node.props.className === 'dshgc-editbody').length,
  1, 'an untracked file is editable too',
)

// A deleted file has nothing to edit.
assert.equal(elements(deletedTree, 'div').filter(node => node.props.className === 'dshgc-editbody').length, 0, 'a deleted file has no editor')

// ---- 6b. empty states fill the body so they centre themselves ----
const cleanTree = ui.renderBody({ ...baseView, files: [], data: { repo: { root: '/repo' }, files: [] } })
const cleanStates = elements(cleanTree, 'div').filter(node => node.props.className === 'dshgc-empty')
assert.equal(cleanStates.length, 1, 'a clean tree renders one empty state')
assert.equal(cleanTree, cleanStates[0], 'the empty state is the whole body, not a column inside it')
assert.equal(typeof cleanStates[0].children[0], 'object', 'it still carries its icon and copy')

// ---- 7. a directory without files in a group renders no section ----
const single = ui.renderBody({ ...baseView, files: [files[0]], data: { repo: { root: '/repo' }, files: [files[0]] } })
assert.equal(elements(single, 'input').filter(node => node.props.className === 'dshgc-section-check').length, 1, 'only the non-empty group renders')

// ---- 8. the section is the plugin's own control on its 插件 detail page ----
/**
 * A form serving one snapshot, recording what the section asked to write.
 * @param {object} snapshot - the configuration snapshot to publish.
 * @returns {object} the fake form.
 */
function cardScope(snapshot) {
  const writes = []
  return {
    writes,
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: async (field, value) => { writes.push([field, value]) },
    unset: async (field) => { writes.push([field]) },
  }
}

const overriddenScope = cardScope({
  status: 'ready',
  value: { placement: 'sidebar' },
  base: { placement: 'tab' },
  user: { placement: 'sidebar' },
  writable: true,
})
const cardTree = ui.GitCommitSettingsCard({ t, configForm: overriddenScope })
assert.equal(cardTree.type, 'div', 'the section is one block of the bundle page')
assert.ok(elements(cardTree, 'style').length === 1, 'the card carries its own sheet')
const radios = elements(cardTree, 'button').filter(node => node.props.role === 'radio')
assert.equal(radios.length, 2, 'exactly the two seats are offered')
assert.equal(radios.filter(node => node.props['aria-checked'] === true).length, 1, 'one seat reads as chosen')
assert.equal(radios[1].props['aria-checked'], true, 'the setting says sidebar')
assert.ok(radios[1].props.className.includes('dshgc-seg-btn-on'), 'and the control shows it')
assert.equal(radios.some(node => node.props.disabled), false, 'a writable document leaves the choice open')
assert.equal(
  elements(cardTree, 'button').filter(node => node.props.className === 'dshgc-card-reset').length,
  1, 'an override offers the way back to the row Config',
)
radios[0].props.onClick()
assert.deepEqual(overriddenScope.writes, [['placement', 'tab']], 'the other seat is written by name')
const resets = elements(cardTree, 'button').filter(node => node.props.className === 'dshgc-card-reset')
resets[0].props.onClick()
assert.deepEqual(overriddenScope.writes[1], ['placement'], 'resetting clears the override')

const plainScope = cardScope({ status: 'ready', value: { placement: 'tab' }, base: { placement: 'tab' }, user: {}, writable: true })
const plainTree = ui.GitCommitSettingsCard({ t, configForm: plainScope })
assert.equal(
  elements(plainTree, 'button').filter(node => node.props.className === 'dshgc-card-reset').length,
  0, 'following the deployment needs no reset',
)
plainScope.writes.length = 0
elements(plainTree, 'button').find(node => node.props.role === 'radio' && node.props['aria-checked'] === true).props.onClick()
assert.deepEqual(plainScope.writes, [], 'choosing the seat already in place writes nothing')

assert.equal(
  ui.GitCommitSettingsCard({ t, configForm: cardScope({ status: 'unavailable', writable: false }) }),
  null, 'an entry this client cannot configure leaves no trace',
)
const readOnly = ui.GitCommitSettingsCard({
  t,
  configForm: cardScope({ status: 'ready', value: { placement: 'tab' }, base: {}, user: {}, writable: false }),
})
assert.ok(readOnly !== null, 'a read-only document still shows where the panel sits')
assert.equal(elements(readOnly, 'button').filter(node => node.props.role === 'radio').every(node => node.props.disabled), true, 'but nothing can be changed')

/* ------------------------------------------------------------------ *
 * The branch popup: IDEA's operations, folded into the commit panel.
 * ------------------------------------------------------------------ */
const branchTable = {
  root: '/repo/one',
  current: 'main',
  detached: false,
  upstream: 'origin/main',
  state: null,
  dirty: true,
  remotes: ['origin'],
  stash: 1,
  local: [
    { name: 'main', upstream: 'origin/main', ahead: 2, behind: 0, gone: false, subject: 'init', current: true },
    { name: 'feature', upstream: '', ahead: 0, behind: 3, gone: false, subject: 'work', current: false },
  ],
  remote: [{ name: 'origin/develop', remote: 'origin', branch: 'develop', oid: 'abc1234', subject: 'dev', current: false }],
  tags: [{ name: 'v1.0.0', remote: '', branch: '', oid: 'def4567', subject: 'release' }],
}
const ids = rows => rows.map(row => row.id)

// What one branch row offers depends on where it sits relative to HEAD.
const onMain = ui.branchActions({ ...branchTable.local[0], kind: 'local' }, branchTable, t)
assert.deepEqual(ids(onMain), ['newFrom', 'update', 'push', 'tracking', 'compare'])
const onFeature = ui.branchActions({ ...branchTable.local[1], kind: 'local' }, branchTable, t)
assert.deepEqual(ids(onFeature), ['checkout', 'newFrom', 'merge', 'rebase', 'rename', 'delete', 'compare'])
assert.equal(onFeature.find(row => row.id === 'delete').danger, true, 'only the delete asks for a warning')
// A dirty tree makes the plain checkout the smart one, as IDEA does.
assert.equal(onFeature.find(row => row.id === 'checkout').label, 'branch.checkoutSmart')
const onRemote = ui.branchActions({ ...branchTable.remote[0], kind: 'remote' }, branchTable, t)
assert.deepEqual(ids(onRemote), ['checkout', 'compare', 'merge', 'trackAs', 'deleteRemote'])
assert.equal(onRemote.find(row => row.id === 'deleteRemote').danger, true, 'a remote branch delete warns')
const onTag = ui.branchActions({ ...branchTable.tags[0], kind: 'tag' }, branchTable, t)
assert.deepEqual(ids(onTag), ['checkout', 'compare', 'pushTag', 'deleteTag'], 'a tag is not something to track')
assert.equal(onTag.find(row => row.id === 'deleteTag').danger, true)
assert.equal(onTag.find(row => row.id === 'pushTag').label, 'branch.pushTag')
assert.deepEqual(
  ids(ui.branchActions({ ...branchTable.tags[0], kind: 'tag' }, { ...branchTable, remotes: [] }, t)),
  ['checkout', 'compare', 'deleteTag'],
  'without a remote there is nowhere to push a tag',
)
const detached = { ...branchTable, current: '', detached: true }
assert.deepEqual(
  ids(ui.branchActions({ ...branchTable.local[1], kind: 'local' }, detached, t)),
  ['checkout', 'newFrom', 'compare', 'delete'],
  'a detached HEAD only moves somewhere else, but local rows still delete',
)
assert.deepEqual(
  ids(ui.branchActions({ ...branchTable.remote[0], kind: 'remote' }, detached, t)),
  ['checkout', 'compare', 'deleteRemote'],
  'remote rows delete from a detached HEAD too',
)
assert.deepEqual(
  ids(ui.branchActions({ ...branchTable.tags[0], kind: 'tag' }, detached, t)),
  ['checkout', 'compare', 'pushTag', 'deleteTag'],
  'and tags do as well',
)

const commands = ui.syncActions(branchTable, t)
assert.deepEqual(
  ids(commands),
  ['update', 'fetch', 'push', 'newBranch', 'checkoutRev', 'remotes', 'stash', 'stashPop'],
  'the stash rows appear only when there is something to stash or restore',
)
assert.deepEqual(
  ids(ui.syncActions({ ...branchTable, dirty: false, stash: 0 }, t)),
  ['update', 'fetch', 'push', 'newBranch', 'checkoutRev', 'remotes'],
)
assert.deepEqual(ui.syncActions(null, t).length, 6, 'a table that has not loaded still shows the commands')

const filtered = ui.filterBranches(branchTable, 'DEV')
assert.deepEqual(filtered.local, [], 'nothing local matches')
assert.deepEqual(filtered.remote.map(row => row.name), ['origin/develop'])
assert.deepEqual(ui.filterBranches(branchTable, '').tags.map(row => row.name), ['v1.0.0'])

const popupCalls = []
const popup = ui.renderBranchPopup({
  t,
  data: branchTable,
  loading: false,
  query: '',
  expanded: 'local:feature',
  busy: false,
  onQuery: value => popupCalls.push(['query', value]),
  onToggle: key => popupCalls.push(['toggle', key]),
  onAction: (action, branch) => popupCalls.push([action.id, branch === null ? null : branch.name]),
  collapsedRemotes: new Set(),
  onToggleRemote: remote => popupCalls.push(['remote', remote]),
})
assert.equal(popup.props.role, 'dialog', 'the popup is a dialog of its own')
assert.equal(elements(popup, 'input').length, 1, 'and opens with its search box')
const groupTitles = elements(popup, 'div').filter(node => node.props.className === 'dshgc-branch-title').map(node => node.children[0])
assert.deepEqual(groupTitles, ['branch.local', 'branch.remote', 'branch.tags'])
const branchRows = elements(popup, 'button').filter(node => node.props.className?.startsWith('dshgc-branch-row'))
assert.equal(branchRows.length, 5, 'two local, a remote folder + its leaf, one tag')
assert.ok(branchRows.some(node => node.props.className === 'dshgc-branch-row dshgc-branch-row-on'), 'the current branch is marked')
// IDEA keeps the list clean and hangs the row's operations in a second menu.
assert.equal(elements(popup, 'button').filter(node => node.props.className?.includes('dshgc-branch-op') && !node.props.className.includes('dshgc-branch-command')).length, 0, 'no operation is folded into the list')
assert.equal(branchRows.find(node => node.props['aria-expanded'] === true && !node.props.className.includes('dshgc-branch-remote-head')).props.className, 'dshgc-branch-row dshgc-branch-row-open', 'the active row stays marked out')
assert.equal(elements(popup, 'button').filter(node => node.props['aria-expanded'] === true && !node.props.className.includes('dshgc-branch-remote-head')).length, 1)
// Remote branches nest under a foldable remote-name folder, IDEA-style.
const remoteHead = branchRows.find(node => node.props.className.includes('dshgc-branch-remote-head'))
assert.ok(remoteHead, 'the remote group leads with a folder row')
assert.equal(remoteHead.children[2].children[0], 'origin', 'the folder is named by the remote')
assert.equal(remoteHead.children[3].children[0], '1', 'and counts its branches')
const remoteLeaf = branchRows.find(node => node.props.className.includes('dshgc-branch-row-nested'))
assert.equal(remoteLeaf.children[1].children[0], 'develop', 'the leaf shows only the branch part')
remoteHead.props.onClick()
assert.deepEqual(popupCalls[0], ['remote', 'origin'], 'the folder folds its branches')
const foldedPopup = ui.renderBranchPopup({
  t, data: branchTable, loading: false, query: '', expanded: '', busy: false,
  onQuery: () => {}, onToggle: () => {}, onAction: () => {},
  collapsedRemotes: new Set(['origin']), onToggleRemote: () => {},
})
assert.equal(elements(foldedPopup, 'button').filter(node => node.props.className?.includes('dshgc-branch-row-nested')).length, 0, 'a folded remote hides its leaves')
assert.ok(elements(foldedPopup, 'button').some(node => node.props.className?.includes('dshgc-branch-remote-head')), 'but keeps the folder row')
branchRows[0].props.onClick()
assert.deepEqual(popupCalls[1], ['toggle', 'local:main'], 'a row takes over the submenu')
branchRows[3].props.onMouseEnter()
assert.deepEqual(popupCalls[2], ['toggle', 'remote:origin/develop'], 'hovering is enough to reach a row')
elements(popup, 'button')
  .find(node => node.props.className === 'dshgc-branch-op dshgc-branch-command' && node.children[0] === 'sync.push')
  .props.onClick()
assert.deepEqual(popupCalls[3], ['push', null], 'a command row carries no branch')

// The submenu is the second level of the same popup, driven by the active key.
const submenuCalls = []
const activeBranch = ui.findBranch(branchTable, '', 'local:feature')
assert.deepEqual([activeBranch.name, activeBranch.kind], ['feature', 'local'], 'the key names one row')
const submenu = ui.renderBranchSubmenu({
  t,
  branch: activeBranch,
  data: branchTable,
  busy: false,
  onAction: (action, branch) => submenuCalls.push([action.id, branch.name]),
})
assert.equal(submenu.props.role, 'menu', 'and reads as a menu to the screen reader')
assert.equal(submenu.props['aria-label'], 'feature', 'named after the branch it acts on')
const submenuRows = elements(submenu, 'button')
assert.deepEqual(
  submenuRows.map(node => node.children[0]),
  ['branch.checkoutSmart', 'branch.newFrom', 'branch.merge', 'branch.rebase', 'branch.rename', 'branch.delete', 'branch.compare'],
  'the row offers the same operations as before, one level deeper',
)
submenuRows[0].props.onClick()
assert.deepEqual(submenuCalls[0], ['checkout', 'feature'], 'clicking one runs it for that branch')
assert.equal(ui.findBranch(branchTable, 'zzz', 'local:feature'), null, 'a row filtered out of the list has no submenu')
assert.equal(ui.findBranch(branchTable, '', ''), null, 'no key, no row')
assert.equal(ui.findBranch(null, '', 'local:feature'), null, 'nor before the table has loaded')
assert.equal(ui.renderBranchSubmenu({ t, branch: null, data: branchTable, busy: false, onAction: () => {} }), null)
assert.equal(ui.renderBranchSubmenu({ t, branch: activeBranch, data: null, busy: false, onAction: () => {} }), null)

// The menu belongs beside the row it came from, and never leaves the panel.
const panel = { left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600 }
const list = { left: 14, top: 44, right: 474, bottom: 484, width: 460, height: 440 }
assert.deepEqual(
  ui.submenuPlacement(panel, list, { left: 14, top: 100, right: 474, bottom: 124 }, { width: 240, height: 180 }),
  { left: 480, top: 100 },
  'a roomy panel hangs the menu to the right of the list',
)
assert.deepEqual(
  ui.submenuPlacement({ ...panel, right: 700, width: 700 }, { ...list, left: 300, right: 660, width: 360 }, { left: 300, top: 100, right: 660, bottom: 124 }, { width: 240, height: 180 }),
  { left: 54, top: 100 },
  'with no room on the right it flips to the left of the list',
)
assert.deepEqual(
  ui.submenuPlacement({ ...panel, right: 400, width: 400, bottom: 800, height: 800 }, { ...list, right: 372, width: 358 }, { left: 14, top: 100, right: 372, bottom: 124 }, { width: 240, height: 180 }),
  { left: 14, top: 490 },
  'with no room on either side it hangs below the list, not over the rows',
)
assert.deepEqual(
  ui.submenuPlacement(panel, list, { left: 14, top: 450, right: 474, bottom: 474 }, { width: 240, height: 180 }),
  { left: 480, top: 296 },
  'the last row pulls the menu back inside the list',
)

// An empty search says so instead of drawing an empty table.
const emptyPopup = ui.renderBranchPopup({
  t, data: branchTable, loading: false, query: 'zzz', expanded: '', busy: false,
  onQuery: () => {}, onToggle: () => {}, onAction: () => {},
})
assert.ok(JSON.stringify(emptyPopup).includes('branch.empty'), 'no match is stated plainly')

// ---- history branch filter: the same popup in pick mode ----
const pickCalls = []
const pickPopup = ui.renderBranchPopup({
  t, data: branchTable, loading: false, query: '', picked: 'feature',
  onQuery: () => {}, onPick: value => pickCalls.push(value),
  collapsedRemotes: new Set(), onToggleRemote: () => {},
})
assert.ok(pickPopup.props.className.includes('dshgc-branch-pop-filter'), 'the filter popup hangs under the toolbar, not the header')
assert.equal(pickPopup.props['aria-label'], 'history.branch')
const pickRows = elements(pickPopup, 'button').filter(node => node.props.className?.startsWith('dshgc-branch-row'))
assert.equal(pickRows.length, 5, 'head row, two local, a remote folder + its leaf; no tags')
assert.equal(pickRows[0].children[1].children[0], 'history.branchAll', 'the current branch is one choosable row')
assert.equal(elements(pickPopup, 'button').filter(node => node.props.className?.includes('dshgc-branch-command')).length, 0, 'pick mode runs no operations')
const pickedRow = pickRows.find(node => node.children[1].children[0] === 'feature')
assert.equal(pickedRow.props['aria-pressed'], true, 'the picked ref says so')
assert.ok(pickedRow.props.className.includes('dshgc-branch-row-on'))
assert.ok(pickedRow.children.some(child => child.children?.[0] === '✓'), 'and carries a check')
pickedRow.props.onClick()
assert.deepEqual(pickCalls, [''], 'clicking the picked row clears the filter back to every branch')
pickRows[0].props.onClick()
assert.deepEqual(pickCalls, ['', 'HEAD'], 'the head row picks the current branch')
const unselectedPopup = ui.renderBranchPopup({
  t, data: branchTable, loading: false, query: '', picked: '',
  onQuery: () => {}, onPick: () => {}, collapsedRemotes: new Set(), onToggleRemote: () => {},
})
assert.equal(elements(unselectedPopup, 'button').filter(node => node.props['aria-pressed'] === true).length, 0, 'unselected checks nothing')
const pickFiltered = ui.renderBranchPopup({
  t, data: branchTable, loading: false, query: 'dev', picked: '',
  onQuery: () => {}, onPick: () => {}, collapsedRemotes: new Set(), onToggleRemote: () => {},
})
assert.equal(elements(pickFiltered, 'button').filter(node => node.props.className?.startsWith('dshgc-branch-row')).length, 2, 'the search narrows branches and hides the head row')

// The remote table turns into git calls in a safe order.
const original = [{ name: 'origin', url: 'https://a/one' }, { name: 'old', url: 'https://a/two' }]
assert.deepEqual(ui.diffRemotes(original, original.map(row => ({ ...row, originName: row.name }))), [], 'an untouched table sends nothing')
assert.deepEqual(ui.diffRemotes(original, [
  { name: 'origin', url: 'https://a/changed', originName: 'origin' },
  { name: 'old', url: 'https://a/two', originName: 'old' },
]), [{ action: 'set-url', name: 'origin', url: 'https://a/changed' }])
assert.deepEqual(ui.diffRemotes(original, [
  { name: 'origin', url: 'https://a/one', originName: 'origin' },
  { name: 'upstream', url: 'https://a/two', originName: 'old' },
  { name: 'new', url: 'https://a/three', originName: '' },
]), [
  { action: 'rename', name: 'old', newName: 'upstream' },
  { action: 'add', name: 'new', url: 'https://a/three' },
], 'the rename keeps the URL it already had')
assert.deepEqual(ui.diffRemotes(original, [
  { name: 'gone', url: 'https://a/moved', originName: 'origin' },
  { name: 'old', url: 'https://a/two', originName: 'old' },
]), [
  { action: 'rename', name: 'origin', newName: 'gone' },
  { action: 'set-url', name: 'gone', url: 'https://a/moved' },
], 'a rename that also moves the URL is two calls, in order')
assert.deepEqual(ui.diffRemotes(original, []), [
  { action: 'remove', name: 'origin' },
  { action: 'remove', name: 'old' },
])

const dialogCalls = []
const remoteDialog = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: {
    kind: 'remotes',
    title: 'Git Remotes',
    loading: false,
    error: '',
    original,
    rows: [{ name: 'origin', url: 'https://a/one', originName: 'origin' }, { name: '', url: '', originName: '' }],
  },
  onField: (field, value) => dialogCalls.push(['field', field, value]),
  onRow: (index, field, value) => dialogCalls.push(['row', index, field, value]),
  onCredential: name => dialogCalls.push(['credential', name]),
  onSubmit: () => dialogCalls.push(['submit']),
  onCancel: () => dialogCalls.push(['cancel']),
})
const remoteInputs = elements(remoteDialog, 'input')
assert.equal(remoteInputs.length, 4, 'every row edits its name and its URL')
assert.equal(remoteInputs[0].props.disabled, false, 'an existing remote can be renamed in place')
assert.equal(remoteInputs[2].props.disabled, false, 'the new row types its own name')

// Only a saved http(s) remote can take an account: git has no token for ssh.
const keyRows = elements(remoteDialog, 'button').filter(node => node.props['aria-label'] === 'remote.credential')
assert.equal(keyRows.length, 1, 'the https remote offers its credential button')
keyRows[0].props.onClick()
assert.deepEqual(dialogCalls.at(-1), ['credential', 'origin'], 'and names the saved remote, not the draft')

elements(remoteDialog, 'button').find(node => node.props['aria-label'] === 'remote.remove').props.onClick()
assert.deepEqual(dialogCalls.at(-1), ['row', 0, 'remove', ''])
remoteDialog.props.onClick()
assert.deepEqual(dialogCalls.at(-1), ['cancel'], 'clicking past the card closes it')

// The credential dialog takes an account and a secret, and hides the secret.
const credentialCalls = []
const credentialDialog = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: {
    kind: 'credential',
    title: 'remote.credential',
    hint: 'remote.credentialHint',
    name: 'origin',
    username: 'octocat',
    password: '',
    error: 'remote.credentialIncomplete',
  },
  onField: (field, value) => credentialCalls.push([field, value]),
  onRow: () => {},
  onCredential: () => {},
  onSubmit: () => credentialCalls.push(['submit']),
  onCancel: () => credentialCalls.push(['cancel']),
})
const secretFields = elements(credentialDialog, 'input')
assert.deepEqual(secretFields.map(node => node.props['aria-label']), ['remote.credentialField', 'remote.credentialSecret'])
assert.equal(secretFields[1].props.type, 'password', 'the token is masked')
assert.ok(JSON.stringify(credentialDialog).includes('remote.credentialIncomplete'), 'the dialog reports why it refused')
secretFields[1].props.onChange({ target: { value: 'ghp_token' } })
assert.deepEqual(credentialCalls[0], ['password', 'ghp_token'])
assert.equal(elements(credentialDialog, 'button').find(node => node.props.className === 'dshgc-primary').props.disabled, true,
  'an empty token keeps the button off')
secretFields[1].props.onKeyDown({ key: 'Enter', preventDefault: () => {}, stopPropagation: () => {} })
assert.deepEqual(credentialCalls.at(-1), ['submit'], 'Enter in the token field submits')
const filled = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: { kind: 'credential', title: 'remote.credential', name: 'origin', username: 'octocat', password: 'ghp_token', error: '' },
  onField: () => {}, onRow: () => {}, onCredential: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.equal(elements(filled, 'button').find(node => node.props.className === 'dshgc-primary').props.disabled, false,
  'a full pair of fields enables the button')

// A table that failed to load must not also claim the repository has no remote.
const failedRemoteDialog = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: { kind: 'remotes', title: 'Git Remotes', loading: false, error: 'unknown method "remotes"', rows: [], original: [] },
  onField: () => {}, onRow: () => {}, onCredential: () => {}, onSubmit: () => {}, onCancel: () => {},
})
const failedRemoteText = JSON.stringify(failedRemoteDialog)
assert.ok(failedRemoteText.includes('unknown method'), 'the error is shown')
assert.ok(!failedRemoteText.includes('remote.none'), 'and the empty table is not described as having no remotes')
assert.equal(elements(failedRemoteDialog, 'button').find(node => node.props.className === 'dshgc-primary').props.disabled, false,
  'the dialog still closes on its own buttons')

// A route the running Host does not know is a stale host, and says so.
const stale = new Error('unknown method "pull"')
stale.code = 'not-found'
assert.equal(ui.errorText(t, stale), 'op.stale')
assert.equal(ui.errorText(t, new Error('git failed')), 'git failed')
assert.equal(ui.errorText(t, 'plain'), 'plain')

// git cannot ask for a password here, so an auth failure has to name the fix.
const authLine = "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
assert.equal(ui.authBlocked(authLine), true)
assert.equal(ui.authBlocked('remote: Repository not found.'), false, 'a missing repository is not an account problem')
assert.equal(ui.errorText(t, new Error(authLine)), 'remote.auth')

const compareDialog = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: {
    kind: 'compare',
    title: 'feature against main',
    loading: false,
    error: '',
    data: {
      base: 'main', ref: 'feature', ahead: 1, behind: 0,
      files: [{ status: 'M', path: 'src/a.ts', origPath: null }, { status: 'R', path: 'src/b.ts', origPath: 'src/old.ts' }],
      aheadCommits: [{ hash: 'abc1234', author: 'Test', date: '2026-11-27', subject: 'work' }],
      behindCommits: [],
    },
  },
  onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
const compareText = JSON.stringify(compareDialog)
assert.ok(compareText.includes('compare.ahead'), 'the count line is there')
assert.ok(!compareText.includes('compare.behind'), 'and the side with nothing does not claim anything')
assert.ok(compareText.includes('src/old.ts'), 'a rename shows both names')
assert.equal(elements(compareDialog, 'span').filter(node => node.props.className === 'dshgc-code dshgc-code-renamed').length, 1)

const promptCalls = []
const promptDialog = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: { kind: 'prompt', title: 'New Branch', label: 'Branch name', value: '', method: 'branch', field: 'name', extra: { action: 'create' } },
  onField: (field, value) => promptCalls.push([field, value]),
  onRow: () => {},
  onSubmit: () => promptCalls.push(['submit']),
  onCancel: () => {},
})
const promptInput = elements(promptDialog, 'input')[0]
promptInput.props.onChange({ target: { value: 'next' } })
assert.deepEqual(promptCalls[0], ['value', 'next'])
const promptConfirm = elements(promptDialog, 'button').find(node => node.props.className === 'dshgc-primary')
assert.equal(promptConfirm.props.disabled, true, 'an empty name cannot be submitted')
promptInput.props.onKeyDown({ key: 'Enter', preventDefault: () => {}, stopPropagation: () => promptCalls.push(['stopped']) })
assert.deepEqual(promptCalls.slice(1), [['stopped'], ['submit']], 'Enter submits once, and never reaches the panel handler')

// The tag form adds the optional message that turns a tag annotated.
const tagCalls = []
const tagDialog = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: { kind: 'tag', title: 'prompt.newTag', label: 'prompt.tagName', hint: 'prompt.tagAt', value: 'v1.0', message: '', extra: { action: 'create', rev: 'abc1234' } },
  onField: (field, value) => tagCalls.push([field, value]),
  onRow: () => {},
  onSubmit: () => tagCalls.push(['submit']),
  onCancel: () => {},
})
const tagInputs = elements(tagDialog, 'input')
assert.equal(tagInputs.length, 2, 'name plus an optional message')
assert.equal(tagInputs[1].props['aria-label'], 'prompt.tagMessage')
tagInputs[1].props.onChange({ target: { value: 'release 1.0' } })
assert.deepEqual(tagCalls.at(-1), ['message', 'release 1.0'], 'the message writes back')
const emptyTagName = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: { kind: 'tag', title: 'prompt.newTag', label: 'prompt.tagName', value: '', message: '' },
  onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.equal(elements(emptyTagName, 'button').find(node => node.props.className === 'dshgc-primary').props.disabled, true,
  'a tag needs a name before it can be created')

assert.equal(ui.renderBranchDialog({ t, dialog: null, busy: false, onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {} }), null)

// ---- stash dialog: every entry, its actions, and one unfolded patch ----
const stashCalls = []
const stashTable = [
  { index: 0, ref: 'stash@{0}', branch: 'main', message: 'second stash', date: '2026-12-08 10:00:00 +0800' },
  { index: 1, ref: 'stash@{1}', branch: 'feature', message: 'first stash', date: '2026-12-08 09:00:00 +0800' },
]
const stashDialog = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: {
    kind: 'stash', title: 'stash.title', loading: false, error: '', rows: stashTable,
    busy: '', selected: 0, diff: 'diff --git a/a.txt b/a.txt', diffError: '', diffLoading: false, truncated: false,
  },
  onStashAction: (index, action) => { stashCalls.push([index, action]) },
  onStashDrop: row => { stashCalls.push(['drop', row.index]) },
  onStashView: index => { stashCalls.push(['view', index]) },
  onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
const stashRows = elements(stashDialog, 'div').filter(node => node.props.className === 'dshgc-stash-row')
assert.equal(stashRows.length, 2, 'one row per stash')
// The unfolded row says how to fold it away; the closed one says how to open it.
assert.deepEqual(elements(stashRows[0], 'button').map(node => node.children[0]),
  ['stash.apply', 'stash.pop', 'stash.hide', 'stash.drop'], 'the selected stash offers to hide its contents')
elements(stashRows[1], 'button')[0].props.onClick()
assert.deepEqual(stashCalls.at(-1), [1, 'apply'], 'apply names the stash it works on')
elements(stashRows[1], 'button')[2].props.onClick()
assert.deepEqual(stashCalls.at(-1), ['view', 1], 'view asks for that stash')
elements(stashRows[1], 'button')[3].props.onClick()
assert.deepEqual(stashCalls.at(-1), ['drop', 1], 'drop goes through the confirm-first handler')
const stashPatch = elements(stashDialog, 'pre').find(node => node.props.className === 'dshgc-stash-diff')
assert.match(stashPatch.children[0], /diff --git/, 'the selected stash shows its patch')
// A read in flight disables every action rather than letting them race.
const busyStash = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: { kind: 'stash', title: 'stash.title', loading: false, error: '', rows: stashTable, busy: 'pop', selected: null, diff: '', diffError: '', diffLoading: false, truncated: false },
  onStashAction: () => {}, onStashDrop: () => {}, onStashView: () => {},
  onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
const busyButtons = elements(busyStash, 'button').filter(node => String(node.props.className).includes('dshgc-stash-op'))
assert.ok(busyButtons.length === 8 && busyButtons.every(node => node.props.disabled === true), 'a running stash action locks the rows')
// An empty table says so; a failed read shows the reason instead.
const emptyStash = ui.renderBranchDialog({
  t, busy: false, dialog: { kind: 'stash', title: 'stash.title', loading: false, error: '', rows: [], busy: '', selected: null, diff: '', diffError: '', diffLoading: false, truncated: false },
  onStashAction: () => {}, onStashDrop: () => {}, onStashView: () => {},
  onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.ok(elements(emptyStash, 'div').some(node => node.children[0] === 'stash.empty'), 'an empty stack explains itself')
const brokenStash = ui.renderBranchDialog({
  t, busy: false, dialog: { kind: 'stash', title: 'stash.title', loading: false, error: 'boom', rows: [], busy: '', selected: null, diff: '', diffError: '', diffLoading: false, truncated: false },
  onStashAction: () => {}, onStashDrop: () => {}, onStashView: () => {},
  onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.ok(elements(brokenStash, 'div').some(node => node.props.className === 'dshgc-banner dshgc-banner-error'), 'a failed read shows why')
assert.equal(elements(brokenStash, 'div').some(node => node.children[0] === 'stash.empty'), false, 'and never claims the stack is empty')

// ---- push dialog: preview list, remote picker, force switch ----
const pushCalls = []
const pushDialogProps = {
  kind: 'push',
  title: 'pushDialog.title',
  loading: false,
  error: '',
  remote: 'origin',
  force: false,
  data: { branch: 'main', remotes: ['origin', 'fork'], remote: 'origin', upstream: 'origin/main', rejected: true, firstPush: false, commits: [
    { hash: 'aaa1111', author: 'Test', date: '2026-12-01', subject: 'one ahead' },
    { hash: 'bbb2222', author: 'Test', date: '2026-11-30', subject: 'two ahead' },
  ] },
}
const pushDialog = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: {
    kind: 'push',
    title: 'pushDialog.title',
    loading: false,
    error: '',
    remote: 'origin',
    force: false,
    data: { branch: 'main', remotes: ['origin', 'fork'], remote: 'origin', upstream: 'origin/main', rejected: true, firstPush: false, commits: [
      { hash: 'aaa1111', author: 'Test', date: '2026-12-01', subject: 'one ahead' },
      { hash: 'bbb2222', author: 'Test', date: '2026-11-30', subject: 'two ahead' },
    ] },
  },
  onField: (field, value) => pushCalls.push([field, value]),
  onRow: () => {},
  onSubmit: () => pushCalls.push(['submit']),
  onCancel: () => {},
})
const pushCommitRows = elements(pushDialog, 'div').filter(node => node.props.className === 'dshgc-compare-commit')
assert.equal(pushCommitRows.length, 2, 'the dialog lists the commits about to leave')
assert.ok(elements(pushDialog, 'div').some(node => node.props.className === 'dshgc-banner dshgc-banner-warn'),
  'a refused plain push warns inside the dialog')
const pushRemoteSelect = elements(pushDialog, 'select')[0]
assert.deepEqual(elements(pushRemoteSelect, 'option').map(node => node.props.value), ['origin', 'fork'])
// A plain push names its destination branch too, and the name is editable.
const pushBranchInput = elements(pushDialog, 'input').find(node => node.props['aria-label'] === 'pushDialog.targetBranch')
assert.ok(pushBranchInput, 'the plain push offers the remote branch name')
assert.equal(pushBranchInput.props.value, 'main', 'and starts on the name the Host answered')
pushBranchInput.props.onChange({ target: { value: 'release' } })
assert.deepEqual(pushCalls.at(-1), ['targetBranch', 'release'], 'typing a branch name writes back')
// Editing the name blocks the action until the Host confirms that destination.
const renamedPush = ui.renderBranchDialog({
  t, busy: false,
  dialog: { ...pushDialogProps, targetBranch: 'release' },
  onField: () => {}, onRow: () => {}, onPushTarget: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.equal(elements(renamedPush, 'button').find(node => node.props.className === 'dshgc-primary').props.disabled, true,
  'an unconfirmed branch name keeps the push off')
assert.ok(JSON.stringify(renamedPush).includes('pushDialog.branchPending'), 'and says how to confirm it')
const confirmedPush = ui.renderBranchDialog({
  t, busy: false,
  dialog: {
    ...pushDialogProps, targetBranch: 'release',
    data: { ...pushDialogProps.data, remoteBranch: 'release', rejected: false },
  },
  onField: () => {}, onRow: () => {}, onPushTarget: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.equal(elements(confirmedPush, 'button').find(node => node.props.className === 'dshgc-primary').props.disabled, false,
  'the confirmed destination lets the push run')
assert.ok(JSON.stringify(confirmedPush).includes('main → origin : release'), 'the summary follows the chosen name')
// A destination the remote would refuse waits for the force switch.
const refusedPush = ui.renderBranchDialog({
  t, busy: false,
  dialog: {
    ...pushDialogProps, targetBranch: 'release',
    data: { ...pushDialogProps.data, remoteBranch: 'release', rejected: true },
  },
  onField: () => {}, onRow: () => {}, onPushTarget: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.equal(elements(refusedPush, 'button').find(node => node.props.className === 'dshgc-primary').props.disabled, true,
  'a refused destination is not pushed without force')
pushRemoteSelect.props.onChange({ target: { value: 'fork' } })
assert.deepEqual(pushCalls.at(-1), ['remote', 'fork'], 'the remote picker writes back')
const pushForce = elements(pushDialog, 'input').find(node => node.props.type === 'checkbox')
assert.ok(pushForce, 'the force switch is the dialog checkbox')
pushForce.props.onChange({ target: { checked: true } })
assert.deepEqual(pushCalls.at(-1), ['force', true], 'the force switch writes back')
// The rendered tree is a snapshot; the danger styling follows the dialog's own
// `force` flag, so render it once more with the switch on.
const forcedPush = ui.renderBranchDialog({
  t, busy: false,
  dialog: { ...pushDialogProps, force: true },
  onField: () => {}, onRow: () => {}, onSubmit: () => pushCalls.push(['submit']), onCancel: () => {},
})
const pushGo = elements(forcedPush, 'button').find(node => node.props.className === 'dshgc-danger')
assert.ok(pushGo, 'ticking force turns the action danger-red')
pushGo.props.onClick()
assert.deepEqual(pushCalls.at(-1), ['submit'])
// With a single remote there is no picker; with nothing to push it says so.
const soloPush = ui.renderBranchDialog({
  t, busy: false,
  dialog: { ...pushDialogProps, remote: 'origin',
    data: { branch: 'main', remotes: ['origin'], remote: 'origin', upstream: 'origin/main', rejected: false, firstPush: false, commits: [] } },
  onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.deepEqual(elements(soloPush, 'select'), [], 'one remote needs no picker')
assert.ok(elements(soloPush, 'div').some(node => node.props.className === 'dshgc-branch-note'), 'an empty queue is stated')
// A destination the remote does not hold yet is announced as a creation, not
// as an up-to-date branch.
const createPush = ui.renderBranchDialog({
  t, busy: false,
  dialog: {
    ...pushDialogProps, targetBranch: 'new-name',
    data: {
      ...pushDialogProps.data, remoteBranch: 'new-name', rejected: false, createsBranch: true, commits: [],
    },
  },
  onField: () => {}, onRow: () => {}, onPushTarget: () => {}, onSubmit: () => {}, onCancel: () => {},
})
const createText = JSON.stringify(createPush)
assert.ok(createText.includes('pushDialog.createsBranch'), 'a brand-new remote branch is announced')
assert.ok(!createText.includes('pushDialog.none'), 'and is not also called up to date')

// "Push all up to here" names the target remote branch and lets the user edit it.
const upToCalls = []
const upToPush = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: {
    kind: 'push', title: 'pushDialog.titleUpTo', loading: false, error: '', remote: 'origin', force: false,
    to: 'abc1234def', targetBranch: 'main',
    data: {
      branch: 'main', remoteBranch: 'main', remote: 'origin', upstream: 'origin/main', rejected: false, firstPush: false,
      remotes: ['origin', 'fork'], to: 'abc1234def', remoteBranches: ['main', 'release'],
      commits: [{ hash: 'abc1234', author: 'Test', date: '2026-12-01', subject: 'one to go' }],
    },
  },
  onField: (field, value) => upToCalls.push([field, value]),
  onPushTarget: patch => upToCalls.push(['preview', patch ?? null]),
  onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
const upToText = JSON.stringify(upToPush)
assert.ok(upToText.includes('pushDialog.upTo'), 'the summary states the partial push')
assert.ok(upToText.includes('abc1234'), 'the stopping commit is named')
const targetInput = elements(upToPush, 'input').find(node => node.props['aria-label'] === 'pushDialog.targetBranch')
assert.ok(targetInput, 'the scoped dialog offers a target branch')
assert.equal(targetInput.props.value, 'main', 'and starts on the branch the Host picked')
const targetList = elements(upToPush, 'datalist')[0]
assert.deepEqual(elements(targetList, 'option').map(node => node.props.value), ['main', 'release'],
  'existing remote branches are offered as suggestions')
targetInput.props.onChange({ target: { value: 'release' } })
assert.deepEqual(upToCalls.at(-1), ['targetBranch', 'release'], 'typing the branch writes back')
targetInput.props.onBlur()
assert.deepEqual(upToCalls.at(-1), ['preview', null], 'leaving the field refreshes the preview')
const upToRemote = elements(upToPush, 'select')[0]
upToRemote.props.onChange({ target: { value: 'fork' } })
assert.deepEqual(upToCalls.slice(-2), [['remote', 'fork'], ['preview', { remote: 'fork' }]],
  'switching the remote re-targets and refreshes the preview')
// A Host that ignored `to` leaves no scoped preview, so the action is blocked
// rather than silently turning into a full-branch push.
const unscopedPush = ui.renderBranchDialog({
  t,
  busy: false,
  dialog: {
    kind: 'push', title: 'pushDialog.titleUpTo', loading: false, error: 'pushDialog.unsupported',
    remote: 'origin', force: false, to: 'abc1234', data: null,
  },
  onField: () => {}, onRow: () => {}, onSubmit: () => {}, onCancel: () => {},
})
assert.equal(elements(unscopedPush, 'button').find(node => node.props.className === 'dshgc-primary').props.disabled, true,
  'a scoped push without its preview cannot run')

// A remote call that sits on git's timeout has to read as work, not a frozen panel.
assert.equal(ui.renderOpProgress({ busy: false, label: 'verb.fetch', cancelable: true, onCancel: () => {}, t }), null, 'an idle panel shows no bar')
const progress = ui.renderOpProgress({ busy: true, label: 'verb.fetch', cancelable: false, onCancel: () => {}, t })
assert.equal(progress.props.className, 'dshgc-progress')
assert.equal(progress.props.role, 'progressbar', 'assistive tech hears a progress bar')
assert.equal(progress.props['aria-label'], 'op.running')
assert.deepEqual(elements(progress, 'span').map(node => node.props.className),
  ['dshgc-progress-label', 'dshgc-progress-track', 'dshgc-progress-bar'])
assert.deepEqual(elements(progress, 'button'), [], 'a call the panel cannot interrupt offers no cancel button')
// A sync call the panel owns gets the button, and it is the one that hangs up.
const cancelCalls = []
const cancellable = ui.renderOpProgress({ busy: true, label: 'verb.fetch', cancelable: true, onCancel: () => cancelCalls.push('cancel'), t })
const cancelButton = elements(cancellable, 'button')[0]
assert.equal(cancelButton.props['aria-label'], 'op.cancel')
assert.equal(cancelButton.props['data-tip'], 'op.cancel', 'and the hover hint names it')
cancelButton.props.onClick()
assert.deepEqual(cancelCalls, ['cancel'])
// The operation's own name belongs in the caption, not just the dictionary key.
const captioned = ui.renderOpProgress({ busy: true, label: '抓取', cancelable: false, t: (key, values) => `${key}/${values.label}` })
assert.equal(captioned.children[0].children[0], 'op.running/抓取')
assert.equal(ui.renderOpProgress({ busy: true, label: '', cancelable: false, t }).children[0].children[0], 'op.runningPlain',
  'a call that carries no label, like saving a remote, still gets a caption')

// ---- history view: commit list, commit detail, read-only file diff ----
const historyCommits = [
  { hash: 'aaa1111', author: 'Test', date: '2026-12-01', subject: 'second commit' },
  { hash: 'bbb2222', author: 'Test', date: '2026-11-30', subject: 'root commit' },
]
const historyDetail = {
  loading: false,
  hash: 'aaa1111',
  data: {
    hash: 'aaa1111', author: 'Test', date: '2026-12-01', subject: 'second commit', body: 'the body line',
    parents: ['bbb2222'],
    files: [
      { status: 'M', path: 'src/app.ts', origPath: null },
      { status: 'A', path: 'docs/new.md', origPath: null },
      { status: 'D', path: 'gone.txt', origPath: null },
      { status: 'R', path: 'renamed.txt', origPath: 'old.txt' },
    ],
  },
}
const moreCalls = []
const commitCalls = []
const fileCalls = []
const backCalls = []
const historyView = {
  ...baseView,
  historyOpen: true,
  history: { loading: false, loadingMore: false, error: '', commits: historyCommits, hasMore: true },
  historyHash: 'aaa1111',
  commitDetail: historyDetail,
  preview: null,
  openCommit: hash => commitCalls.push(hash),
  openCommitFile: (hash, file) => fileCalls.push([hash, file.path]),
  closeCommitFile: () => backCalls.push('back'),
  loadHistory: skip => moreCalls.push(skip),
}
const historyTree = ui.renderHistory(historyView)
const historySplit = elements(historyTree, 'div').filter(node => node.props.className === 'dshgc-split')
assert.equal(historySplit.length, 1, 'the history keeps the split layout')
assert.deepEqual(historySplit[0].children.map(node => node.props.className.split(' ')[0]),
  ['dshgc-listcol', 'dshgc-splitter', 'dshgc-previewcol'])

// One row per commit, newest first; the selected one says so.
const historyRows = elements(historyTree, 'div').filter(node => String(node.props.className).includes('dshgc-history-row'))
assert.equal(historyRows.length, 2)
assert.equal(historyRows[0].props['aria-pressed'], true)
assert.equal(historyRows[1].props['aria-pressed'], false)
assert.equal(historyRows[0].children[0].type, 'svg', 'the row leads with the branch graph')
assert.equal(historyRows[0].children[1].children[0], 'aaa1111', 'then the hash')
assert.equal(historyRows[0].children[2].children[0], 'second commit')
historyRows[1].props.onClick()
assert.deepEqual(commitCalls, ['bbb2222'], 'clicking a row opens that commit')
historyRows[1].props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
assert.deepEqual(commitCalls, ['bbb2222', 'bbb2222'], 'the keyboard opens it too')
// Commit rows always select on one click: their detail stays in the panel, so
// the double-click rule never reaches them, in any seat.
assert.equal(historyRows[1].props.onDoubleClick, undefined, 'commits need no double click')
assert.equal(historyRows[1].props.title, undefined, 'no double-click hint on a commit row')
const dblHistory = ui.renderHistory({ ...historyView, externalDiff: true, openOnDblClick: true })
const dblRows = elements(dblHistory, 'div').filter(node => String(node.props.className).includes('dshgc-history-row'))
assert.equal(dblRows[1].props.onDoubleClick, undefined, 'an external seat changes nothing for commit rows')

// Right-clicking a commit opens IDEA's commit menu as a floating panel.
const menuCalls = []
const menuActions = []
const menuView = {
  ...historyView,
  onCommitMenu: (commit, event) => menuCalls.push([commit.hash, event.clientX, event.clientY]),
  commitMenu: { hash: 'aaa1111', fullHash: 'aaa1111bbb2222', x: 120, y: 160 },
  commitMenuRef: { current: null },
  onCommitMenuAction: id => menuActions.push(id),
  commitMenuBusy: false,
}
const menuTree = ui.renderHistory(menuView)
const menuRow = elements(menuTree, 'div').filter(node => String(node.props.className).includes('dshgc-history-row'))[0]
assert.equal(typeof menuRow.props.onContextMenu, 'function', 'a commit row answers the right click')
menuRow.props.onContextMenu({ preventDefault: () => {}, clientX: 120, clientY: 160 })
assert.deepEqual(menuCalls, [['aaa1111', 120, 160]], 'the right click names the row and the pointer')
const commitMenu = elements(menuTree, 'div').find(node => node.props.className === 'dshgc-commit-menu')
assert.ok(commitMenu, 'the menu floats at the pointer')
assert.deepEqual(commitMenu.props.style, { left: '120px', top: '160px' })
assert.equal(commitMenu.props['aria-label'], 'history.commitMenu')
const menuItems = elements(commitMenu, 'button')
assert.deepEqual(menuItems.map(item => item.children[0]),
  ['history.copyRevision', 'branch.new', 'history.newTag', 'history.cherryPick', 'history.revert', 'history.pushUpTo', 'history.reset'],
  'copy, branch and tag lead; the branch-moving operations follow')
assert.equal(elements(commitMenu, 'div').filter(node => node.props.className === 'dshgc-commit-menu-sep').length, 3,
  'the operations sit in the same four groups IDEA uses')
assert.deepEqual(menuItems.map(item => item.props.disabled), [false, false, false, false, false, false, false])
menuItems[0].props.onClick()
menuItems[6].props.onClick()
assert.deepEqual(menuActions, ['copyRevision', 'reset'], 'each entry runs its own operation')
const busyMenu = ui.renderCommitMenu({
  t,
  menu: { hash: 'aaa1111', x: 10, y: 20 },
  busy: true,
  menuRef: { current: null },
  onAction: () => {},
})
assert.deepEqual(elements(busyMenu, 'button').map(item => item.props.disabled),
  [true, true, true, true, true, true, true], 'an operation already running disables the entries')
// A detached HEAD keeps the safe entries: copy, new branch and new tag.
const detachedTree = ui.renderHistory({ ...menuView, detached: true })
const detachedMenu = elements(detachedTree, 'div').find(node => node.props.className === 'dshgc-commit-menu')
assert.deepEqual(elements(detachedMenu, 'button').map(item => item.children[0]),
  ['history.copyRevision', 'branch.new', 'history.newTag'], 'a detached HEAD drops the branch-moving entries')
// Without a handler (or a right-click state) no menu is drawn at all.
const noMenuView = ui.renderHistory({ ...historyView, onCommitMenu: undefined })
const noMenuRow = elements(noMenuView, 'div').filter(node => String(node.props.className).includes('dshgc-history-row'))[0]
assert.equal(noMenuRow.props.onContextMenu, undefined, 'a row without a handler offers no menu')
assert.equal(elements(noMenuView, 'div').some(node => node.props.className === 'dshgc-commit-menu'), false,
  'and no menu is drawn without a right-click state')

// A next page is offered while the host says there is more.
const moreButton = elements(historyTree, 'button').find(node => node.props.className === 'dshgc-retry dshgc-history-more')
assert.ok(moreButton, 'hasMore offers a load-more button')
moreButton.props.onClick()
assert.deepEqual(moreCalls, [2], 'the next page skips what the list already holds')
const noMore = ui.renderHistory({ ...historyView, history: { ...historyView.history, hasMore: false } })
assert.equal(elements(noMore, 'button').find(node => node.props.className === 'dshgc-retry dshgc-history-more'), undefined)

// The detail pane names the commit, its body, and its files.
const detailSubject = elements(historyTree, 'div').find(node => node.props.className === 'dshgc-commitdetail-subject')
assert.equal(detailSubject.children[0], 'second commit')
const detailBody = elements(historyTree, 'pre').find(node => node.props.className === 'dshgc-commitdetail-body')
assert.equal(detailBody.children[0], 'the body line')
const fileButtons = elements(historyTree, 'button').filter(node => node.props.className === 'dshgc-commitfile')
assert.equal(fileButtons.length, 4)
assert.deepEqual(fileButtons.map(button => button.children[0].children[0]), ['M', 'A', 'D', 'R'], 'name-status letters become the usual glyphs')
fileButtons[3].props.onClick()
assert.deepEqual(fileCalls, [['aaa1111', 'renamed.txt']], 'a file opens inside its own commit')
assert.equal(fileButtons[3].props.title, 'old.txt → renamed.txt', 'a rename names both paths')

// With an external seat the detail's file rows wait for the double click too.
const dblDetail = ui.renderHistory({ ...historyView, externalDiff: true, openOnDblClick: true })
const dblFileButtons = elements(dblDetail, 'button').filter(node => node.props.className === 'dshgc-commitfile')
fileCalls.length = 0
dblFileButtons[3].props.onClick()
assert.deepEqual(fileCalls, [], 'a single click does not open the external diff')
dblFileButtons[3].props.onDoubleClick({ preventDefault: () => {} })
assert.deepEqual(fileCalls, [['aaa1111', 'renamed.txt']], 'the double click sends the file to the external seat')
assert.ok(String(dblFileButtons[3].props.title).includes('commitfile.dblHint'), 'the file row hints at the double click')
fileCalls.length = 0
dblFileButtons[3].props.onKeyDown({ key: ' ', preventDefault: () => {} })
assert.deepEqual(fileCalls, [['aaa1111', 'renamed.txt']], 'Space opens it without a double click')
assert.ok(String(dblFileButtons[3].props.title).startsWith('old.txt → renamed.txt'), 'the rename path stays in the title')

// An empty repository and an unselected list read as hints, not errors.
const emptyHistory = ui.renderHistory({ ...historyView, history: { loading: false, error: '', commits: [], hasMore: false }, commitDetail: null })
assert.ok(elements(emptyHistory, 'div').some(node => node.children[0] === 'history.empty'))
assert.ok(elements(emptyHistory, 'div').some(node => node.children[0] === 'history.hint'))

// One file's history names itself, and says so when no commit touched it.
const fileHistory = ui.renderHistory({ ...historyView, fileHistoryPath: 'src/app.ts' })
assert.ok(elements(fileHistory, 'span').some(node => node.props.className === 'dshgc-section-title'
  && node.children[0] === 'history.fileTitle'), 'the list says which file it filtered to')
const emptyFileHistory = ui.renderHistory({
  ...historyView,
  fileHistoryPath: 'src/app.ts',
  history: { loading: false, error: '', commits: [], hasMore: false },
  commitDetail: null,
})
assert.ok(elements(emptyFileHistory, 'div').some(node => node.children[0] === 'history.fileEmpty'),
  'a file no commit has touched reads as an empty history, not an error')

// The filter the panel actually queried with is the one the detail marks, so
// the row that pulled a commit into the list is the row the eye finds first.
const filteredHistory = ui.renderHistory({ ...historyView, historyPathFilter: 'src/app' })
assert.deepEqual(elements(filteredHistory, 'span').filter(node => node.props.className === 'dshgc-path-hit')
  .map(node => node.children[0]), ['src/app'])
assert.deepEqual(elements(fileHistory, 'span').filter(node => node.props.className === 'dshgc-path-hit'), [],
  'the file-history title alone does not mark the list; the applied filter does')

// The panel, not the view, owns the filter state, so the wiring through
// renderBody is what decides whether a mark ever reaches the screen.
assert.deepEqual(elements(ui.renderBody({ ...historyView, historyPathFilter: 'src/app' }), 'span')
  .filter(node => node.props.className === 'dshgc-path-hit').map(node => node.children[0]), ['src/app'],
  'renderBody hands the applied path filter to the commit detail')

// The three destructive gestures share one dialog and say three different
// things about what they cost.
const confirmCalls = []
/**
 * The confirmation as the panel draws it.
 * @param {string} action - rollback | unstage | delete.
 * @returns {object} the rendered modal.
 */
const confirmOf = action => ui.renderFileConfirm({
  t,
  target: { paths: ['src/app.ts'], action },
  onCancel: () => { confirmCalls.push('cancel') },
  onConfirm: () => { confirmCalls.push('confirm') },
})
assert.deepEqual(elements(confirmOf('delete'), 'div')
  .filter(node => ['dshgc-modal-title', 'dshgc-modal-body'].includes(node.props.className))
  .map(node => node.children[0]), ['delete.title', 'delete.body'])
assert.deepEqual(elements(confirmOf('unstage'), 'div')
  .filter(node => ['dshgc-modal-title', 'dshgc-modal-body'].includes(node.props.className))
  .map(node => node.children[0]), ['unstage.title', 'unstage.body'])
assert.deepEqual(elements(confirmOf('rollback'), 'div')
  .filter(node => ['dshgc-modal-title', 'dshgc-modal-body'].includes(node.props.className))
  .map(node => node.children[0]), ['rollback.title', 'rollback.body'])
const confirmButtons = elements(confirmOf('delete'), 'button')
confirmButtons[1].props.onClick()
confirmButtons[0].props.onClick()
assert.deepEqual(confirmCalls, ['confirm', 'cancel'], 'the dialog offers the two ways out')
assert.equal(elements(confirmOf('delete'), 'button')[1].children[0], 'delete.confirm')
assert.equal(elements(confirmOf('unstage'), 'button')[1].children[0], 'unstage.confirm')

// The history stays reachable with a clean working tree: renderBody routes to
// it before the clean empty state.
const cleanHistory = ui.renderBody({
  ...historyView,
  files: [],
  data: { repo: { root: '/repo', branch: 'main' }, files: [] },
})
assert.ok(elements(cleanHistory, 'div').some(node => String(node.props.className).includes('dshgc-history-row')),
  'a clean tree still shows the history')
assert.equal(elements(cleanHistory, 'div').some(node => node.children[0] === 'empty.clean.title'), false)

// A clicked file replaces the detail with the read-only diff and a way back.
const commitPreview = { ...trackedPreview, readOnly: true, rev: 'aaa1111', oldRef: 'bbb2222', extraLines: 0 }
const fileDiff = ui.renderHistory({ ...historyView, preview: commitPreview })
const backButton = elements(fileDiff, 'button').find(node => node.props.className === 'dshgc-history-back')
assert.ok(backButton, 'the file diff offers a way back to the commit')
backButton.props.onClick()
assert.deepEqual(backCalls, ['back'])
const lockedBody = elements(fileDiff, 'div').find(node => node.props.className === 'dshgc-editbody')
assert.equal(lockedBody.props.contentEditable, false, 'a historical pane cannot be typed into')
const historyHeads = elements(fileDiff, 'div').filter(node => node.props.className === 'dshgc-pane-head')
assert.deepEqual(historyHeads.map(head => head.children[0].children[0]), ['preview.old', 'history.version'])
assert.deepEqual(historyHeads.map(head => head.children[1].children[0]), ['bbb2222', 'aaa1111'],
  'the panes name the parent and the commit, not HEAD and the working tree')
// A root commit has no parent: the left pane says so instead of naming one.
const rootDiff = ui.renderHistory({ ...historyView, preview: { ...commitPreview, oldRef: null } })
const rootHeads = elements(rootDiff, 'div').filter(node => node.props.className === 'dshgc-pane-head')
assert.equal(rootHeads[0].children[1].children[0], 'history.root')
// The working-tree preview keeps its editable body and HEAD labels.
const workingTree = ui.renderPreview({
  preview: trackedPreview, t, splitRatio: 0.5,
  diffBoxRef: { current: null }, leftPaneRef: { current: null }, rightPaneRef: { current: null },
  startSplitDrag: () => {}, syncPaneScroll: () => {}, saveState: 'idle',
  editBodyRef: { current: null }, editGutterRef: { current: null }, onEditInput: () => {},
})
assert.equal(elements(workingTree, 'div').find(node => node.props.className === 'dshgc-editbody').props.contentEditable, 'plaintext-only')

// ---- branch graph: a merge diamond lays out into two lanes ----
const dag = [
  { hash: 'mmm', parents: ['aaa', 'bbb'] },
  { hash: 'aaa', parents: ['ccc'] },
  { hash: 'bbb', parents: ['ccc'] },
  { hash: 'ccc', parents: [] },
]
const graph = ui.graphRows(dag)
assert.equal(graph.width, 2, 'the merge opens a second lane')
assert.deepEqual(graph.rows[0].branchOut, [1], 'the merge branches out to the second parent lane')
assert.equal(graph.rows[0].top, false, 'the newest commit has no line from above')
assert.equal(graph.rows[0].bottom, true)
assert.deepEqual(graph.rows[1].pass, [1], 'the other lane passes straight through')
assert.equal(graph.rows[1].lane, 0)
assert.equal(graph.rows[2].lane, 1, 'the second parent sits on its own lane')
assert.deepEqual(graph.rows[3].mergeIn, [1], 'both lanes merge into the shared root')
assert.equal(graph.rows[3].bottom, false, 'the root has no line below')
// A linear history stays one lane wide.
const linear = ui.graphRows([{ hash: 'a', parents: ['b'] }, { hash: 'b', parents: ['c'] }, { hash: 'c', parents: [] }])
assert.equal(linear.width, 1)
assert.ok(linear.rows.every(row => row.lane === 0))
// The cell draws the dot plus the connectors the geometry names.
const cell = ui.graphCell(graph.rows[0], graph.width * 12 + 14, false)
assert.equal(cell.type, 'svg')
assert.equal(cell.props.width, 38)
assert.equal(elements(cell, 'circle').length, 1, 'every commit row carries a dot')
assert.equal(elements(cell, 'path').length, 1, 'the branch-out curve is drawn')
const mergeCell = ui.graphCell(graph.rows[3], 38, true)
assert.equal(elements(mergeCell, 'path').length, 1, 'the merge-in curve is drawn')
assert.equal(elements(mergeCell, 'circle')[0].props.r, 4, 'the selected commit dot is larger')
// Date presets become plain days; no preset means no filter.
assert.equal(ui.sinceForPreset(''), '')
assert.match(ui.sinceForPreset('today'), /^\d{4}-\d{2}-\d{2}$/)
assert.match(ui.sinceForPreset('7'), /^\d{4}-\d{2}-\d{2}$/)
assert.notEqual(ui.sinceForPreset('7'), ui.sinceForPreset('30'))

/* ------------------------------------------------------------------ *
 * 文件比对位置: the diff can leave the panel for a sidebar tab or a
 * floating window; the inline column then stands down.
 * ------------------------------------------------------------------ */
// The option list names the same short seats as the corner switcher.
const tabOptions = ui.diffPlacementOptions()
assert.deepEqual(tabOptions.map(option => option.value), ['inline', 'sidebar', 'float'])
assert.deepEqual(tabOptions.map(option => option.label), ['seat.inline', 'seat.sidebar', 'seat.float'])

// The gear popover also offers the panel's own seat, written through the same
// settings form as the plugin-page card; the sidebar option needs the services.
const panelOptions = ui.panelPlacementOptions(true)
assert.deepEqual(panelOptions.map(option => option.value), ['tab', 'sidebar'])
assert.deepEqual(panelOptions.map(option => option.label), ['card.placement.tab', 'card.placement.sidebar'])
assert.deepEqual(panelOptions.map(option => option.disabled), [false, false])
assert.deepEqual(ui.panelPlacementOptions(false).map(option => option.disabled), [false, true],
  'without the right-sidebar services the sidebar seat is unavailable')

// The comparison area's corner switcher offers all three diff seats as icons,
// marks the current one, names each seat on hover, and writes through the same
// prefs channel as the gear popover.
const seatCalls = []
const switcher = ui.renderSeatSwitcher({ placement: 'float', seatReady: true, onChange: value => seatCalls.push(value), t })
const seatButtons = elements(switcher, 'button')
const seatLabels = ['settings.diffPlacement.inline', 'settings.diffPlacement.sidebar', 'settings.diffPlacement.float']
assert.deepEqual(seatButtons.map(button => button.props['aria-label']), seatLabels)
assert.deepEqual(seatButtons.map(button => button.props['data-tip']), seatLabels, 'hover hints carry the full seat names')
assert.ok(seatButtons.every(button => button.children[0].type === 'svg'), 'each seat is an icon')
assert.deepEqual(seatButtons.map(button => button.props['aria-checked']), [false, false, true],
  'the current seat is the selected one')
seatButtons[0].props.onClick()
assert.deepEqual(seatCalls, ['inline'], 'a choice writes the new placement')
seatButtons[2].props.onClick()
assert.deepEqual(seatCalls, ['inline'], 'clicking the current seat is a no-op')
const offlineSwitcher = ui.renderSeatSwitcher({ placement: 'inline', seatReady: false, onChange: () => {}, t })
assert.deepEqual(elements(offlineSwitcher, 'button').map(button => button.props.disabled), [false, true, true],
  'without the sidebar services only the inline seat is offered')
assert.equal(ui.renderSeatSwitcher({ placement: 'inline', seatReady: true, t }), null, 'no writer, no switcher')
// The panel wires the switcher into both inline columns.
const wiredTree = ui.renderBody({ ...baseView, seatPlacement: 'inline', seatReady: true, onSeatChange: () => {} })
assert.ok(elements(wiredTree, 'div').some(node => node.props.className === 'dshgc-seatseg'),
  'the working-tree preview column carries the switcher')
const wiredHistory = ui.renderHistory({ ...historyView, seatPlacement: 'inline', seatReady: true, onSeatChange: () => {} })
assert.ok(elements(wiredHistory, 'div').some(node => node.props.className === 'dshgc-seatseg'),
  'the history right column carries the switcher')

// With the diff external, the working-tree body is the list alone: no preview
// column and no divider to drag against nothing.
const soloTree = ui.renderBody({ ...baseView, externalDiff: true, openOnDblClick: true })
assert.equal(elements(soloTree, 'div').filter(node => node.props.className === 'dshgc-previewcol').length, 0, 'no inline preview column')
assert.equal(elements(soloTree, 'div').filter(node => String(node.props.className).includes('dshgc-list-split')).length, 0, 'no list divider')
assert.equal(elements(soloTree, 'div').filter(node => node.props.className === 'dshgc-listcol').length, 1, 'the file list stays')
assert.ok(elements(soloTree, 'div').some(node => node.props.className === 'dshgc-split dshgc-solo'), 'the body marks the solo layout')
const soloButtons = elements(soloTree, 'button').filter(node => node.props.className === 'dshgc-row-main')
assert.equal(soloButtons.length, 2, 'every file row still opens the diff')
// External seat: a plain click only marks the row; the double click opens.
soloButtons[0].props.onClick()
assert.deepEqual(previewCalls, [], 'a single click does not open the external diff')
assert.deepEqual(singleCalls, ['src/app.ts'], 'a single click marks the row instead')
soloButtons[0].props.onDoubleClick({ preventDefault: () => {} })
assert.deepEqual(previewCalls, ['src/app.ts'], 'the double click sends the diff to the external seat')
assert.ok(String(soloButtons[0].props.title).includes('list.dblHint'), 'the row hints at the double click')
// A keyboard press has no double, so Enter/Space open straight away.
previewCalls.length = 0
soloButtons[0].props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
assert.deepEqual(previewCalls, ['src/app.ts'], 'Enter opens the external diff without a double click')
previewCalls.length = 0
singleCalls.length = 0

// Without the double-click flag (e.g. the setting moved back while the old
// seat still hosted), rows keep opening on one click as before.
const soloSingle = ui.renderBody({ ...baseView, externalDiff: true })
const soloSingleButtons = elements(soloSingle, 'button').filter(node => node.props.className === 'dshgc-row-main')
soloSingleButtons[0].props.onClick()
assert.deepEqual(previewCalls, ['src/app.ts'], 'a plain external render opens on one click')
previewCalls.length = 0

// The rule itself: an external seat with services waits for the double click.
assert.equal(ui.opensDiffOnDblClick('sidebar', true), true)
assert.equal(ui.opensDiffOnDblClick('float', true), true)
assert.equal(ui.opensDiffOnDblClick('inline', true), false, 'inline keeps the single click')
assert.equal(ui.opensDiffOnDblClick('float', false), false, 'no seat, no double-click gate')

// No external seat hosts the commit detail: the history keeps its split and
// the detail stays in the panel's right column, whatever 文件比对位置 says.
// Clicking a file in the detail is what opens the external comparison.
const externalHistory = ui.renderHistory({ ...historyView, externalDiff: true })
assert.ok(elements(externalHistory, 'div').some(node => node.props.className === 'dshgc-split'), 'the history keeps the split with an external diff seat')
assert.ok(elements(externalHistory, 'div').some(node => node.props.className === 'dshgc-commitdetail-subject'), 'the commit detail stays in the panel')
assert.equal(elements(externalHistory, 'div').filter(node => String(node.props.className).includes('dshgc-history-row')).length, 2, 'the commit log stays')
// renderBody routes the history view the same way for both external seats,
// while the working-tree list above still goes solo.
const externalBodyHistory = ui.renderBody({ ...historyView, externalDiff: true })
assert.ok(elements(externalBodyHistory, 'div').some(node => node.props.className === 'dshgc-commitdetail-subject'), 'the detail stays in the panel through renderBody')
assert.equal(elements(externalBodyHistory, 'div').some(node => node.props.className === 'dshgc-split dshgc-solo'), false, 'the history never goes solo')

// The commit detail block is shared with the external tab and opens files
// through the callback it is handed.
const detailCalls = []
const detailTree = ui.renderCommitDetail({
  detail: historyDetail.data, t, onOpenFile: entry => detailCalls.push(entry.path),
})
assert.equal(elements(detailTree, 'div').find(node => node.props.className === 'dshgc-commitdetail-subject').children[0], 'second commit')
const detailFiles = elements(detailTree, 'button').filter(node => node.props.className === 'dshgc-commitfile')
assert.equal(detailFiles.length, 4)
detailFiles[3].props.onClick()
assert.deepEqual(detailCalls, ['renamed.txt'])

// The history detail offers IDEA's commit operations when one is wired up.
const actionCalls = []
const actionableDetail = ui.renderCommitDetail({
  detail: historyDetail.data, t, onOpenFile: () => {}, onAction: id => actionCalls.push(id),
})
// They are glyph buttons: the name lives in the hover tip, not on the face.
const actionButtons = elements(actionableDetail, 'button').filter(node => String(node.props.className) === 'dshgc-icon-button dshgc-tip')
assert.deepEqual(actionButtons.map(node => node.props.title), ['history.cherryPick', 'history.revert', 'history.reset'])
assert.deepEqual(actionButtons.map(node => node.props['data-tip']), actionButtons.map(node => node.props.title),
  'the tip text is what the tip layer reads')
actionButtons[0].props.onClick()
actionButtons[2].props.onClick()
assert.deepEqual(actionCalls, ['cherryPick', 'reset'])
// Without the callback (the external tab, or a detached HEAD) they are absent.
assert.deepEqual(elements(detailTree, 'button').filter(node => String(node.props.className) === 'dshgc-icon-button dshgc-tip'), [],
  'the shared detail block shows no actions unless the view wires them')

// The tip layer must size to its own text. An absolutely placed box shrink-wraps
// to whatever room `left` leaves it, which wrapped a four-character label two
// characters a line as soon as its button sat near the panel edge.
const tipRule = /\.dshgc-tip-layer\{([^}]*)\}/.exec(source)?.[1] ?? ''
assert.match(tipRule, /width:max-content/, 'the tip takes its width from the text, not the leftover room')
assert.match(tipRule, /max-width:min\(/, 'and still stops short of the panel edge')

// A filtered log lists every file the touched commit changed, so the matched
// run of the path is what explains why the row belongs in the list at all.
assert.deepEqual(ui.pathMatchParts('src/app.ts', ''), [{ text: 'src/app.ts', hit: false }])
assert.deepEqual(ui.pathMatchParts('src/app.ts', 'app'), [
  { text: 'src/', hit: false }, { text: 'app', hit: true }, { text: '.ts', hit: false },
])
assert.deepEqual(ui.pathMatchParts('src/App.ts', 'src/app'), [
  { text: 'src/App', hit: true }, { text: '.ts', hit: false },
], 'the filter matches whatever case it was typed in')
assert.deepEqual(ui.pathMatchParts('docs/new.md', 'src/'), [{ text: 'docs/new.md', hit: false }])
assert.deepEqual(ui.pathMatchParts('gone.txt', '   '), [{ text: 'gone.txt', hit: false }])

const filteredDetail = ui.renderCommitDetail({
  detail: historyDetail.data, t, onOpenFile: () => {}, pathFilter: 'src/app',
})
assert.deepEqual(elements(filteredDetail, 'span').filter(node => node.props.className === 'dshgc-path-hit')
  .map(node => node.children[0]), ['src/app'], 'only the matching part of one path is marked')
assert.deepEqual(elements(detailTree, 'span').filter(node => node.props.className === 'dshgc-path-hit'), [],
  'an unfiltered commit detail marks nothing')
assert.deepEqual(elements(detailTree, 'span').filter(node => node.props.className === 'dshgc-path-name')
  .map(node => node.children[0]), ['src/app.ts', 'docs/new.md', 'gone.txt', 'renamed.txt'],
'the whole path still reaches the row')

// sendDiffToSeat opens the diff's resource address with the payload and the
// native destination: one tab per session, docked or floating, never a copy.
const diffAddress = 'dsh-resource://git-commit-diff/view'
function fakeController() {
  const calls = []
  return { calls, openResource: (address, options) => calls.push(['openResource', address, options]) }
}
const docked = fakeController()
assert.equal(ui.sendDiffToSeat(docked, diffAddress, { mode: 'file', cwd: '/repo', path: 'a.ts' }, false), true)
assert.deepEqual(docked.calls, [['openResource', diffAddress, { params: { mode: 'file', cwd: '/repo', path: 'a.ts' }, destination: 'sidebar' }]],
  'a docked open carries the payload and asks for the sidebar host')
const floated = fakeController()
assert.equal(ui.sendDiffToSeat(floated, diffAddress, { mode: 'file', cwd: '/repo', path: 'a.ts' }, true), true)
assert.deepEqual(floated.calls, [['openResource', diffAddress, { params: { mode: 'file', cwd: '/repo', path: 'a.ts' }, destination: 'float' }]],
  'the window setting asks for the float host, which leaves the column as it is')
// Without the sidebar services nothing opens and nothing throws.
assert.equal(ui.sendDiffToSeat(null, diffAddress, {}, true), false)
const broken = { openResource: () => { throw new Error('no session') } }
assert.equal(ui.sendDiffToSeat(broken, diffAddress, {}, false), false)

// A controller with the full layout face: a new diff float is seated docked
// first, floated at a comfortable viewport-relative rectangle, and the column
// is put back the way it was — the host only takes a rectangle from a docked tab.
function fullController({ expanded = false, tabs = [] } = {}) {
  const calls = []
  let isExpanded = expanded
  return {
    calls,
    mounted: { getSnapshot: () => 's1' },
    openTabs: { getSnapshot: () => tabs },
    openResource: (address, options) => {
      calls.push(['openResource', address, options])
      if (options?.destination === 'sidebar') isExpanded = true
    },
    isExpanded: () => isExpanded,
    toggleExpanded: () => { isExpanded = !isExpanded; calls.push(['toggleExpanded']) },
    active: () => ({ id: 'tab1' }),
    float: (tabId, rect) => calls.push(['float', tabId, rect]),
  }
}
const diffTabRecord = { sessionId: 's1', tabId: 'tab1', kind: 'git-commit-diff', contentId: 'view' }
const seatParams = { mode: 'file', cwd: '/repo', path: 'a.ts' }
ui.window.localStorage.removeItem('dsh-git-commit.float-sized.v1.s1')
const fresh = fullController({ expanded: false })
assert.equal(ui.sendDiffToSeat(fresh, diffAddress, seatParams, true), true)
assert.deepEqual(fresh.calls[0], ['openResource', diffAddress, { params: seatParams, destination: 'sidebar' }],
  'a new float is seated docked first, because only a docked tab takes a rectangle')
assert.equal(fresh.calls[1][0], 'float')
assert.equal(fresh.calls[1][1], 'tab1')
const seatRect = fresh.calls[1][2]
assert.ok(seatRect.width >= 560 && seatRect.width <= 1440 - 48, 'the float width is comfortable and stays on screen')
assert.ok(seatRect.height >= 420 && seatRect.height <= 900 - 48, 'the float height is comfortable and stays on screen')
assert.ok(seatRect.x >= 0 && seatRect.y >= 0, 'the float position stays on screen')
assert.deepEqual(fresh.calls[2], ['toggleExpanded'], 'the collapsed column is put back after the float leaves it')
// Once a sized float has landed, an existing floating diff keeps its rectangle:
// the open only reveals it, never resizes what the user may have dragged.
ui.diffSeatReports.set('tab1', true)
const keeping = fullController({ tabs: [diffTabRecord] })
assert.equal(ui.sendDiffToSeat(keeping, diffAddress, seatParams, true), true)
assert.deepEqual(keeping.calls, [['openResource', diffAddress, { params: seatParams, destination: 'float' }]],
  'a sized floating diff is revealed in place, keeping the user rectangle')
// Before the marker exists (an upgrade from the old small default), an existing
// floating diff is re-seated once at the comfortable size.
ui.window.localStorage.removeItem('dsh-git-commit.float-sized.v1.s1')
const legacy = fullController({ tabs: [diffTabRecord] })
assert.equal(ui.sendDiffToSeat(legacy, diffAddress, seatParams, true), true)
assert.equal(legacy.calls[0][2].destination, 'sidebar')
assert.equal(legacy.calls[1][0], 'float')
assert.ok(legacy.calls[1][2].width >= 560, 'the legacy small window is re-seated at the comfortable size')
// A docked diff tab has no user float rectangle to keep: it floats sized too.
ui.diffSeatReports.set('tab1', false)
const redocked = fullController({ expanded: true, tabs: [diffTabRecord] })
assert.equal(ui.sendDiffToSeat(redocked, diffAddress, seatParams, true), true)
assert.equal(redocked.calls[0][2].destination, 'sidebar')
assert.equal(redocked.calls[1][0], 'float')
assert.equal(redocked.calls.length, 2, 'an already expanded column is left alone')
// A docked tab whose body unmounted (inactive beside the panel tab in the
// sidebar seat) has no seat report: it must still float sized, never reveal
// straight into the host's small default rectangle.
ui.diffSeatReports.delete('tab1')
const unreported = fullController({ expanded: true, tabs: [diffTabRecord] })
assert.equal(ui.sendDiffToSeat(unreported, diffAddress, seatParams, true), true)
assert.equal(unreported.calls[0][2].destination, 'sidebar')
assert.equal(unreported.calls[1][0], 'float')
assert.ok(unreported.calls[1][2].width >= 560, 'a report-less docked tab floats at the comfortable size')

// ---- recent commit-message history: store per project, cap, backfill ----
{
  const project = '/repo/notes'
  const historyKey = `dsh-git-commit.msg-history.v1.${project}`
  assert.deepEqual(ui.readMessageHistory(project), [], 'a project starts with no remembered messages')
  ui.pushMessageHistory(project, '  feat: first  ')
  ui.pushMessageHistory(project, 'fix: second')
  assert.deepEqual(ui.readMessageHistory(project), ['fix: second', 'feat: first'], 'the newest message leads')
  assert.deepEqual(JSON.parse(ui.window.localStorage.getItem(historyKey)), ['fix: second', 'feat: first'],
    'the list is stored as plain JSON under the project key')
  ui.pushMessageHistory(project, 'feat: first')
  assert.deepEqual(ui.readMessageHistory(project), ['feat: first', 'fix: second'],
    'reusing a message moves it to the front instead of saving a second copy')
  ui.pushMessageHistory(project, '   ')
  ui.pushMessageHistory(project, null)
  assert.deepEqual(ui.readMessageHistory(project), ['feat: first', 'fix: second'],
    'an amend that kept the old message stores nothing new')
  for (let index = 0; index < 30; index += 1) ui.pushMessageHistory(project, `chore: change ${index}`)
  const capped = ui.readMessageHistory(project)
  assert.equal(capped.length, 20, 'one project remembers at most twenty messages')
  assert.equal(capped[0], 'chore: change 29', 'the latest commit is still at the top')
  assert.ok(!capped.includes('feat: first'), 'the oldest messages fall off the bottom')
  ui.pushMessageHistory('/repo/other', 'docs: elsewhere')
  assert.deepEqual(ui.readMessageHistory('/repo/other'), ['docs: elsewhere'], 'each project keeps its own list')
  assert.equal(ui.readMessageHistory(project).length, 20, 'a second project does not disturb the first')
  assert.deepEqual(ui.readMessageHistory(''), [], 'no project directory means no history')
  ui.window.localStorage.setItem(historyKey, 'not json')
  assert.deepEqual(ui.readMessageHistory(project), [], 'a damaged entry is ignored rather than thrown')

  const picked = []
  const menu = ui.renderMsgHistoryMenu({ t: key => key, items: ['fix: second', 'feat: first'], onPick: text => picked.push(text) })
  assert.ok(String(menu.props.className).includes('dshgc-msg-menu'), 'the dropdown is the panel menu shape')
  const menuItems = elements(menu, 'button')
  assert.deepEqual(menuItems.map(node => node.children[0]), ['fix: second', 'feat: first'], 'rows list newest first')
  menuItems[1].props.onClick()
  assert.deepEqual(picked, ['feat: first'], 'picking a row backfills exactly that message')
  const empty = ui.renderMsgHistoryMenu({ t: key => key, items: [], onPick: () => {} })
  assert.deepEqual(elements(empty, 'button'), [], 'an empty list offers nothing to click')
  assert.ok(collect(empty, node => String(node.props.className ?? '').includes('dshgc-msg-history-empty')).length === 1,
    'an empty list says so instead of showing a blank box')
}

// ---- AI split dialog: batches, moves, unassigned units, and the payload ----
{
  const plan = {
    granularity: 'hunk',
    model: 'p/m',
    files: [
      {
        path: 'src/a.js', origPath: null, kind: 'modified', additions: 3, deletions: 1,
        blocks: [
          { id: 0, key: 'k0', header: '@@ -1,1 +1,1 @@', additions: 2, deletions: 1 },
          { id: 1, key: 'k1', header: '@@ -9,1 +9,1 @@', additions: 1, deletions: 0 },
        ],
      },
      { path: 'b.txt', origPath: null, kind: 'untracked', additions: 1, deletions: 0, blocks: [] },
    ],
    batches: [
      { title: 'one', message: 'feat: a', reason: 'why', files: [], hunks: [{ path: 'src/a.js', ids: [0], keys: ['k0'] }] },
      { title: 'two', message: 'chore: b', reason: '', files: ['b.txt'], hunks: [] },
    ],
    unassigned: { files: [], hunks: [{ path: 'src/a.js', ids: [1], keys: ['k1'] }] },
    warnings: ['the budget cut the diff'],
  }
  assert.deepEqual(ui.splitPlanRequestOf('/repo', [], null, 'zh'), { cwd: '/repo', language: 'zh' },
    'with nothing checked the Host sees every pending change and its own default granularity')
  assert.deepEqual(ui.splitPlanRequestOf('/repo', ['src/a.js'], 'hunk', 'en'), {
    cwd: '/repo', paths: ['src/a.js'], granularity: 'hunk', language: 'en',
  }, 'the checked paths, the switched granularity and the panel language reach the Host')
  const draft = ui.splitDraftOf(plan)
  assert.equal(draft.phase, 'ready')
  assert.equal(draft.granularity, 'hunk')
  assert.equal(draft.batches.length, 2)
  assert.deepEqual(draft.batches[0].hunks[0].keys, ['k0'], 'the plan key rides along')
  assert.deepEqual(draft.unassigned.hunks[0].ids, [1], 'leftovers stay unassigned')

  // Moving the leftover block into the first batch keeps its key and empties
  // the unassigned list; moving a whole file out works the same way.
  const block = { kind: 'hunk', path: 'src/a.js', ids: [1], keys: ['k1'] }
  const moved = ui.splitMoveUnit(draft, block, draft.batches[0].id)
  assert.deepEqual(moved.unassigned.hunks, [], 'a moved block leaves the unassigned list')
  assert.deepEqual(moved.batches[0].hunks.map(row => row.ids), [[0], [1]], 'the block joined the batch')
  assert.deepEqual(moved.batches[0].hunks[1].keys, ['k1'], 'and kept the key the host needs')
  const out = ui.splitMoveUnit(moved, { kind: 'file', path: 'b.txt' }, -1)
  assert.deepEqual(out.batches[1].files, [], 'moving a file out empties its batch')
  assert.deepEqual(out.unassigned.files, ['b.txt'], 'the file lands in unassigned')

  const removed = ui.splitRemoveBatch(moved, moved.batches[1].id)
  assert.equal(removed.batches.length, 1, 'deleting a batch leaves the others')
  assert.deepEqual(removed.unassigned.files, ['b.txt'], 'its units fall back to unassigned')

  const added = ui.splitAddBatch(draft)
  assert.equal(added.batches.length, 3, 'an empty batch can be added')
  const payload = ui.splitPayloadOf(added)
  assert.equal(payload.ok, true, 'an empty batch does not block the run')
  assert.equal(payload.batches.length, 2, 'and is not sent to the host')
  assert.deepEqual(payload.batches[1], { message: 'chore: b', files: ['b.txt'], hunks: [] })
  const missing = ui.splitPayloadOf({
    ...draft,
    batches: draft.batches.map((batch, index) => (index === 0 ? { ...batch, message: '   ' } : batch)),
  })
  assert.deepEqual([missing.ok, missing.reason], [false, 'message'], 'a batch with work needs a message')
  assert.deepEqual([ui.splitPayloadOf({ ...draft, batches: [] }).ok], [false], 'no batch means nothing to run')

  const noop = () => {}
  const dialogTree = ui.renderSplitDialog({
    t,
    split: draft,
    onClose: noop,
    onRetry: noop,
    onGranularity: noop,
    onEditBatch: noop,
    onRemoveBatch: noop,
    onAddBatch: noop,
    onMove: noop,
    onRun: noop,
    onResume: noop,
    onSkip: noop,
    onOpenFile: noop,
  })
  assert.equal(dialogTree.props.className, 'dshgc-modal-mask', 'the split plan is a modal')
  const cards = elements(dialogTree, 'div').filter(node => node.props.className === 'dshgc-split-batch')
  assert.equal(cards.length, 2, 'each batch is a card')
  const titles = elements(dialogTree, 'input').filter(node => node.props.className === 'dshgc-split-title-input')
  assert.deepEqual(titles.map(node => node.props.value), ['one', 'two'], 'titles are editable inputs')
  const messages = elements(dialogTree, 'textarea').filter(node => node.props.className === 'dshgc-split-message')
  assert.deepEqual(messages.map(node => node.props.value), ['feat: a', 'chore: b'], 'messages are editable too')
  const pickers = elements(dialogTree, 'select').filter(node => node.props.className === 'dshgc-split-unit-move')
  assert.equal(pickers.length, 3, 'every unit has a move picker, including the unassigned block')
  assert.equal(elements(dialogTree, 'div').filter(node => node.props.className === 'dshgc-split-unassigned').length, 1,
    'the leftover block gets its own section')
  const grays = elements(dialogTree, 'button').filter(node => String(node.props.className).startsWith('dshgc-split-gran'))
  assert.equal(grays.length, 2, 'both granularities are offered')
  assert.ok(String(grays[1].props.className).includes('dshgc-split-gran-on'), 'the plan granularity is marked')
  const runButton = elements(dialogTree, 'button').find(node => String(node.props.className).includes('dshgc-primary'))
  assert.equal(runButton.props.disabled, false, 'a complete plan can run')

  const badTree = ui.renderSplitDialog({
    t,
    split: { ...draft, batches: draft.batches.map((batch, index) => (index === 1 ? { ...batch, message: '' } : batch)) },
    onClose: noop,
    onRetry: noop,
    onGranularity: noop,
    onEditBatch: noop,
    onRemoveBatch: noop,
    onAddBatch: noop,
    onMove: noop,
    onRun: noop,
    onResume: noop,
    onSkip: noop,
    onOpenFile: noop,
  })
  const badRun = elements(badTree, 'button').find(node => String(node.props.className).includes('dshgc-primary'))
  assert.equal(badRun.props.disabled, true, 'a missing message disables the run')
  assert.equal(elements(badTree, 'div').filter(node => node.props.className === 'dshgc-split-error').length, 1,
    'and the reason is shown')
}

// Every label the view asks for has to exist in both dictionaries, or an
// English panel would fall back to Chinese text (or to the raw key).
{
  const block = (name) => {
    const start = source.indexOf(`const ${name} = {`)
    assert.ok(start >= 0, `${name} dictionary is missing`)
    let depth = 0
    for (let index = source.indexOf('{', start); index < source.length; index += 1) {
      if (source[index] === '{') depth += 1
      else if (source[index] === '}') {
        depth -= 1
        if (depth === 0) return source.slice(start, index)
      }
    }
    throw new Error(`unterminated ${name} dictionary`)
  }
  const keysOf = (text) => [...text.matchAll(/^\s+'([a-zA-Z0-9._-]+)':/gm)].map(match => match[1])
  const zhKeys = keysOf(block('zh'))
  const enKeys = keysOf(block('en'))
  assert.deepEqual(zhKeys.filter(key => !enKeys.includes(key)), [], 'the English dictionary is missing keys')
  assert.deepEqual(enKeys.filter(key => !zhKeys.includes(key)), [], 'the Chinese dictionary is missing keys')
  assert.equal(new Set(zhKeys).size, zhKeys.length, 'a key is declared twice')
  // Some keys reach `t()` through a table or a template string, so scan the
  // whole source for anything shaped like a key and insist it is declared.
  // The known prefixes come from the dictionaries themselves.
  const families = new Set(zhKeys.map(key => key.split('.')[0]))
  const mentioned = [...new Set([...source.matchAll(/'([a-z][a-z0-9]*(?:\.[a-zA-Z0-9_-]+)+)'/g)]
    .map(match => match[1])
    .filter(key => families.has(key.split('.')[0])))]
  assert.ok(mentioned.includes('toolbar.remotes'), 'the key scan found nothing to check')
  for (const key of mentioned) {
    assert.ok(zhKeys.includes(key), `zh is missing "${key}"`)
    assert.ok(enKeys.includes(key), `en is missing "${key}"`)
  }
}

console.log('RENDER OK')
