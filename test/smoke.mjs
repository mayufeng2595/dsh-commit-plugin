import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { apply, Config } from '../index.js'

const dir = await mkdtemp(join(tmpdir(), 'dshgc-'))
const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })

git(['init', '-q'])
git(['config', 'user.email', 'test@example.com'])
git(['config', 'user.name', 'Test'])
await writeFile(join(dir, 'a.txt'), 'one\ntwo\nconst value = 1\n')
await writeFile(join(dir, 'b.txt'), 'bee\n')
git(['add', '-A'])
git(['commit', '-qm', 'init'])
await writeFile(join(dir, 'a.txt'), 'one\nTWO\nthree\nconst value = 2\n')
await writeFile(join(dir, 'c.txt'), 'new\nfile\n')
await writeFile(join(dir, 'b.txt'), 'bee\nmore\n')
git(['add', 'b.txt'])
await writeFile(join(dir, 'b.txt'), 'bee\nmore\nmore\n')

let route
const listeners = new Map()
const disposers = []
const ctx = {
  effect: (fn, label) => { const dispose = fn(); disposers.push([label, dispose]) },
  on: (event, listener) => { listeners.set(event, listener); return () => {} },
  inject: () => {},
  logger: { warn: (message) => console.error('[warn]', message) },
  webServer: { register: (registered) => { route = registered; return () => {} } },
}
apply(ctx, { agentCommit: 'forbid' })
assert.equal(route.path, '/dsh-git-commit/api')

const server = createServer((req, res) => { void route.handler(req, res) })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`

const call = async (method, payload) => {
  const response = await fetch(`${origin}/dsh-git-commit/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  assert.equal(body.ok, true, JSON.stringify(body))
  return body.data
}

const status = await call('status', { cwd: dir })
console.log('status', JSON.stringify(status, null, 2))
assert.equal(status.repo.branch, 'main')
assert.equal(status.files.length, 3)
const a = status.files.find(file => file.path === 'a.txt')
assert.equal(a.kind, 'modified')
assert.ok(a.additions >= 1 && a.deletions >= 1)
assert.ok(status.files.some(file => file.path === 'c.txt' && file.kind === 'untracked'))
assert.equal(a.touched, false)

listeners.get('tools/result')({ name: 'write', agent: { id: 'session-1' }, arguments: { file_path: join(dir, 'a.txt') } }, { isError: false })
const touchedStatus = await call('status', { cwd: dir, sessionId: 'session-1' })
console.log('touched', touchedStatus.files.filter(file => file.touched).map(file => file.path))
assert.ok(touchedStatus.files.some(file => file.path === 'a.txt' && file.touched === true))
assert.ok(touchedStatus.files.filter(file => file.touched).length === 1)

const diff = await call('diff', { cwd: dir, path: 'a.txt' })
console.log('diff a.txt\n' + diff.diff)
assert.match(diff.diff, /\+TWO/)

// Preview: a tracked file yields aligned two-column rows, an untracked file
// yields its full content as added lines.
const trackedPreview = await call('preview', { cwd: dir, path: 'a.txt' })
console.log('preview a.txt', trackedPreview.rows.slice(0, 8))
assert.equal(trackedPreview.kind, 'text')
assert.equal(trackedPreview.untracked, false)
const modified = trackedPreview.rows.filter(row => row.type === 'mod')
assert.ok(modified.length >= 1, 'a modified line pairs old and new text')
assert.equal(modified[0].oldText, 'two')
assert.equal(modified[0].newText, 'TWO')
assert.ok(modified[0].oldNo > 0 && modified[0].newNo > 0)
assert.ok(trackedPreview.rows.some(row => row.type === 'add' && row.newText === 'three'))
// git hands one delete run and one add run per change block. Pairing them by
// position would read `const value = 1` as having become `three`, so the runs
// pair by what they share instead.
assert.equal(modified.some(row => row.newText === 'three'), false, 'an inserted line is not an edit of another')
const renumbered = modified.find(row => row.oldText === 'const value = 1')
assert.deepEqual(renumbered.newText, 'const value = 2', 'the edited line found its own counterpart')
// A modified line also carries the character ranges that differ, which is how
// the panel marks the words rather than painting the whole row.
assert.deepEqual(renumbered.oldRanges, [[14, 15]], 'only the number differs on the old side')
assert.deepEqual(renumbered.newRanges, [[14, 15]], 'and on the new side')
assert.equal(renumbered.newText.slice(...renumbered.newRanges[0]), '2', 'the range holds that number')
assert.deepEqual(modified[0].oldRanges, [[0, 3]], 'a line with nothing in common marks the line')
assert.equal(trackedPreview.rows.find(row => row.type === 'ctx').oldRanges, undefined, 'unchanged lines carry no marks')
// The whole file comes back, not three lines around each change: a line far
// away from the edit is still present as context.
const fullContext = trackedPreview.rows.filter(row => row.type === 'ctx')
assert.ok(fullContext.length >= 1, 'unchanged lines are part of the payload')
const untrackedWhole = await call('preview', { cwd: dir, path: 'a.txt' })
assert.equal(untrackedWhole.rows.some(row => row.type === 'hunk' && String(row.text).includes('@@ -1')), true)
const untrackedPreviewRows = await call('preview', { cwd: dir, path: 'c.txt' })
console.log('preview c.txt', untrackedPreviewRows.rows)
assert.equal(untrackedPreviewRows.untracked, true)
assert.deepEqual(untrackedPreviewRows.rows.map(row => row.newText), ['new', 'file'])
assert.deepEqual(untrackedPreviewRows.rows.map(row => row.newNo), [1, 2])
assert.equal(untrackedPreviewRows.additions, 2)

const untrackedDiff = await call('diff', { cwd: dir, path: 'c.txt' })
console.log('diff c.txt\n' + untrackedDiff.diff)
assert.match(untrackedDiff.diff, /\+new/)
assert.match(untrackedDiff.diff, /^--- \/dev\/null/)

const committed = await call('commit', { cwd: dir, message: 'only a.txt', paths: ['a.txt'] })
console.log('commit', committed.commit)
assert.equal(committed.commit.files.length, 1)
assert.equal(committed.commit.files[0], 'a.txt')
const after = committed.status
console.log('after', after.files.map(file => [file.path, file.kind, file.index, file.worktree]))
assert.ok(!after.files.some(file => file.path === 'a.txt'))
assert.ok(after.files.some(file => file.path === 'c.txt'))
assert.equal(execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: dir, encoding: 'utf8' }).trim(), 'only a.txt')
assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: dir, encoding: 'utf8' }).trim(), 'b.txt')

const bad = await fetch(`${origin}/dsh-git-commit/api/commit`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cwd: dir, message: '' }),
})
assert.equal(bad.status, 400)
console.log('empty message ->', (await bad.json()).error)

const notRepo = await call('status', { cwd: tmpdir() })
console.log('notRepo', notRepo.reason)
assert.equal(notRepo.repo, null)

// Discard an untracked file, then a tracked file with staged+unstaged changes.
const rolledUntracked = await call('rollback', { cwd: dir, paths: ['c.txt'] })
assert.deepEqual(rolledUntracked.rolledBack, ['c.txt'])
assert.ok(!rolledUntracked.status.files.some(file => file.path === 'c.txt'))
const rolledTracked = await call('rollback', { cwd: dir, paths: ['b.txt'] })
assert.deepEqual(rolledTracked.rolledBack, ['b.txt'])
assert.equal(rolledTracked.status.files.length, 0)
assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }), '')
assert.equal(await (await import('node:fs/promises')).readFile(join(dir, 'b.txt'), 'utf8'), 'bee\n')

// The file menu's other two gestures: a staged new file goes back to
// untracked with its text intact, and `.gitignore` gains a path once only.
await writeFile(join(dir, 'e.txt'), 'see\n')
git(['add', 'e.txt'])
const unstaged = await call('unstage', { cwd: dir, paths: ['e.txt'] })
assert.deepEqual(unstaged.unstaged, ['e.txt'])
assert.equal(unstaged.status.files.find(file => file.path === 'e.txt').kind, 'untracked')
assert.equal(await readFile(join(dir, 'e.txt'), 'utf8'), 'see\n', 'the disk keeps what the index forgot')
const ignored = await call('gitignore', { cwd: dir, path: 'e.txt' })
assert.equal(ignored.added, true)
assert.equal(await readFile(join(dir, '.gitignore'), 'utf8'), 'e.txt\n')
assert.ok(!ignored.status.files.some(file => file.path === 'e.txt'), 'the ignored file leaves the list')
const ignoredAgain = await call('gitignore', { cwd: dir, path: 'e.txt' })
assert.equal(ignoredAgain.added, false, 'a second ask writes nothing')
assert.equal(await readFile(join(dir, '.gitignore'), 'utf8'), 'e.txt\n')
// A name git would otherwise read as syntax still lands as a literal path.
await writeFile(join(dir, 'f g.txt'), 'eff\n')
const spaced = await call('gitignore', { cwd: dir, path: 'f g.txt' })
assert.equal(spaced.pattern, 'f\\ g.txt')
assert.ok(!spaced.status.files.some(file => file.path === 'f g.txt'), 'git honours the escaped line')
// Nothing staged is not a silent success: the panel has to be told.
const unstageNothing = await fetch(`${origin}/dsh-git-commit/api/unstage`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cwd: dir, paths: ['a.txt'] }),
})
assert.equal(unstageNothing.status, 400)
console.log('unstage with nothing staged ->', (await unstageNothing.json()).error)

// `placement` is the row Config the browser half needs but never sees, so the
// `config` route is the only way it travels. Omitted means the tab seat.
assert.deepEqual(await call('config', {}), { placement: 'tab' })

await rm(dir, { recursive: true, force: true })
console.log('SMOKE OK')

// Second scenario: initial commit in an empty repository, then a rename.
const dir2 = await mkdtemp(join(tmpdir(), 'dshgc2-'))
const git2 = args => execFileSync('git', args, { cwd: dir2, encoding: 'utf8' })
git2(['init', '-q'])
git2(['config', 'user.email', 'test@example.com'])
git2(['config', 'user.name', 'Test'])
await writeFile(join(dir2, 'first.txt'), 'hello\n')
const untrackedFirst = await call('diff', { cwd: dir2, path: 'first.txt' })
assert.match(untrackedFirst.diff, /\+hello/)
git2(['add', 'first.txt'])
const stagedFirst = await call('diff', { cwd: dir2, path: 'first.txt' })
console.log('staged-first diff\n' + stagedFirst.diff)
assert.match(stagedFirst.diff, /\+hello/)
const emptyStatus = await call('status', { cwd: dir2 })
assert.equal(emptyStatus.repo.head, null)
assert.equal(emptyStatus.files.length, 1)
const firstCommit = await call('commit', { cwd: dir2, message: 'initial', paths: ['first.txt'], push: true })
console.log('initial commit', firstCommit.commit, firstCommit.push)
assert.equal(firstCommit.push.ok, false)
// A branch with no upstream now pushes to the default remote, but this
// repository has no remote at all, so there is nowhere to create one.
assert.equal(firstCommit.push.code, 'no-remote')
assert.equal(firstCommit.commit.hash.length >= 7, true)

git2(['mv', 'first.txt', 'renamed.txt'])
const renameStatus = await call('status', { cwd: dir2 })
console.log('rename status', renameStatus.files.map(file => [file.path, file.origPath, file.kind]))
assert.equal(renameStatus.files.length, 1)
assert.equal(renameStatus.files[0].path, 'renamed.txt')
assert.equal(renameStatus.files[0].origPath, 'first.txt')
assert.equal(renameStatus.files[0].kind, 'renamed')
const renameDiff = await call('diff', { cwd: dir2, path: 'renamed.txt', origPath: 'first.txt' })
console.log('rename diff\n' + renameDiff.diff)
assert.match(renameDiff.diff, /rename/)
const renameCommit = await call('commit', { cwd: dir2, message: 'rename', paths: ['renamed.txt'] })
console.log('rename commit', renameCommit.commit)
assert.deepEqual(renameCommit.commit.files, ['renamed.txt', 'first.txt'])
assert.equal(renameCommit.status.files.length, 0)

await rm(dir2, { recursive: true, force: true })
console.log('SMOKE2 OK')

// Third scenario: a conflicted merge is refused, and '#' message lines survive.
const dir3 = await mkdtemp(join(tmpdir(), 'dshgc3-'))
const git3 = args => execFileSync('git', args, { cwd: dir3, encoding: 'utf8' })
git3(['init', '-q'])
git3(['config', 'user.email', 'test@example.com'])
git3(['config', 'user.name', 'Test'])
await writeFile(join(dir3, 'c.txt'), 'base\n')
git3(['add', '-A'])
git3(['commit', '-qm', 'base #42'])
assert.match(execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: dir3, encoding: 'utf8' }), /#42/)
git3(['checkout', '-qb', 'side'])
await writeFile(join(dir3, 'c.txt'), 'side\n')
git3(['commit', '-qam', 'side'])
git3(['checkout', '-q', 'main'])
await writeFile(join(dir3, 'c.txt'), 'main\n')
git3(['commit', '-qam', 'main'])
try { git3(['merge', 'side']) } catch { /* expected conflict */ }
const conflictStatus = await call('status', { cwd: dir3 })
console.log('conflict status', conflictStatus.files.map(file => [file.path, file.kind]))
assert.ok(conflictStatus.files.some(file => file.path === 'c.txt' && file.kind === 'conflict'))
const conflictCommit = await fetch(`${origin}/dsh-git-commit/api/commit`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cwd: dir3, message: 'should fail', paths: ['c.txt'] }),
})
assert.equal(conflictCommit.status, 400)
const conflictError = (await conflictCommit.json()).error
console.log('conflict commit ->', conflictError)
assert.equal(conflictError.code, 'unresolved-conflict')

// ---- resolve: one side is checked out and staged, then the merge commits ----
const resolveFails = async (payload, code) => {
  const response = await fetch(`${origin}/dsh-git-commit/api/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const body = await response.json()
  assert.equal(response.status, 400, JSON.stringify(body))
  assert.equal(body.ok, false)
  assert.equal(body.error.code, code)
}
await resolveFails({ cwd: dir3, path: 'c.txt', side: 'mine' }, 'bad-request')
await resolveFails({ cwd: dir3, path: 'nope.txt', side: 'ours' }, 'not-conflicted')
await resolveFails({ cwd: dir3, path: '../escape.txt', side: 'ours' }, 'bad-path')
const resolvedOurs = await call('resolve', { cwd: dir3, path: 'c.txt', side: 'ours' })
assert.equal(resolvedOurs.side, 'ours')
assert.equal(resolvedOurs.removed, false)
assert.ok(!resolvedOurs.status.files.some(file => file.kind === 'conflict'))
assert.equal(await readFile(join(dir3, 'c.txt'), 'utf8'), 'main\n')
// Keeping ours leaves the file identical to HEAD, so nothing is left to
// commit; the open merge is finished the way the banner does it.
assert.equal(resolvedOurs.status.repo.state, 'merge')
const finishedMerge = await call('merge', { cwd: dir3, action: 'continue' })
assert.equal(finishedMerge.status.files.length, 0)
assert.equal(git3(['log', '-1', '--pretty=%P']).trim().split(' ').length, 2, 'the resolution became a merge commit')

// The other side: a fresh conflict on its own file, this time taking theirs.
await writeFile(join(dir3, 'd.txt'), 'base d\n')
git3(['add', '-A'])
git3(['commit', '-qm', 'base d'])
git3(['checkout', '-qb', 'side2'])
await writeFile(join(dir3, 'd.txt'), 'side d\n')
git3(['commit', '-qam', 'side d'])
git3(['checkout', '-q', 'main'])
await writeFile(join(dir3, 'd.txt'), 'main d\n')
git3(['commit', '-qam', 'main d'])
try { git3(['merge', 'side2']) } catch { /* expected conflict */ }
const resolvedTheirs = await call('resolve', { cwd: dir3, path: 'd.txt', side: 'theirs' })
assert.equal(await readFile(join(dir3, 'd.txt'), 'utf8'), 'side d\n')
const theirsEntry = resolvedTheirs.status.files.find(file => file.path === 'd.txt')
assert.equal(theirsEntry.kind, 'modified')
assert.equal(theirsEntry.index, 'M')
// A partial commit is not allowed while a merge is open, so the panel drops the
// pathspec there and lets git write the merge commit.
assert.equal((await call('commit', { cwd: dir3, message: 'take theirs', paths: ['d.txt'] })).status.files.length, 0)
assert.equal(git3(['log', '-1', '--pretty=%P']).trim().split(' ').length, 2)

// A side that deleted the file has no blob to check out: taking that side
// stages the deletion instead.
await writeFile(join(dir3, 'e.txt'), 'base e\n')
git3(['add', '-A'])
git3(['commit', '-qm', 'base e'])
git3(['checkout', '-qb', 'side3'])
await writeFile(join(dir3, 'e.txt'), 'side e\n')
git3(['commit', '-qam', 'side e'])
git3(['checkout', '-q', 'main'])
git3(['rm', '-q', 'e.txt'])
git3(['commit', '-qm', 'drop e'])
try { git3(['merge', 'side3']) } catch { /* expected conflict */ }
const resolvedDeletion = await call('resolve', { cwd: dir3, path: 'e.txt', side: 'ours' })
assert.equal(resolvedDeletion.removed, true)
assert.equal(await readFile(join(dir3, 'e.txt'), 'utf8').catch(() => null), null, 'the side that deleted it really removed it')
assert.ok(!resolvedDeletion.status.files.some(file => file.kind === 'conflict'))
assert.equal((await call('merge', { cwd: dir3, action: 'continue' })).status.files.length, 0)
assert.equal(git3(['ls-files', 'e.txt']).trim(), '', 'the deletion is in the merge commit')

await rm(dir3, { recursive: true, force: true })
console.log('SMOKE3 OK')

// Fourth scenario: discovery finds nested repositories under a multi-project root.
const dir4 = await mkdtemp(join(tmpdir(), 'dshgc4-'))
await mkdir(join(dir4, 'project-a'), { recursive: true })
await mkdir(join(dir4, 'tools/helper'), { recursive: true })
await mkdir(join(dir4, 'notes'), { recursive: true })
execFileSync('git', ['init', '-q'], { cwd: join(dir4, 'project-a') })
execFileSync('git', ['init', '-q'], { cwd: join(dir4, 'tools/helper') })
await writeFile(join(dir4, 'notes/readme.txt'), 'plain folder\n')
const discoveredRepos = await call('discover', { cwd: dir4 })
console.log('discovered', discoveredRepos)
assert.equal(discoveredRepos.truncated, false)
assert.deepEqual(discoveredRepos.repos.map(repo => repo.name).sort(), ['helper', 'project-a'])
// cached answer is stable and refresh recomputes
const again = await call('discover', { cwd: dir4 })
assert.deepEqual(again, discoveredRepos)
execFileSync('git', ['init', '-q'], { cwd: join(dir4, 'notes') })
const refreshed = await call('discover', { cwd: dir4, refresh: true })
assert.equal(refreshed.repos.length, 3)
const missing = await fetch(`${origin}/dsh-git-commit/api/discover`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cwd: join(tmpdir(), 'definitely-missing-dshgc') }),
})
assert.equal(missing.status, 404)
await rm(dir4, { recursive: true, force: true })
console.log('SMOKE4 OK')

// Fourth-and-a-half scenario: a file deleted from the working tree still has a
// preview (the HEAD content, all lines removed) instead of failing.
{
  const dir6 = await mkdtemp(join(tmpdir(), 'dshgc6-'))
  execFileSync('git', ['init', '-q'], { cwd: dir6 })
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir6 })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir6 })
  await writeFile(join(dir6, 'gone.txt'), 'one\ntwo\n')
  execFileSync('git', ['add', '-A'], { cwd: dir6 })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir6 })
  await rm(join(dir6, 'gone.txt'))
  const deleted = await call('preview', { cwd: dir6, path: 'gone.txt' })
  assert.equal(deleted.untracked, false, 'a deleted file is still compared against HEAD')
  assert.ok(deleted.deletions >= 2, 'every removed line is reported')
  assert.ok(deleted.rows.some(row => row.type === 'del' && row.oldText === 'one'))
  assert.equal(deleted.rows.some(row => row.newText !== undefined && row.newText !== null), false)
  await rm(dir6, { recursive: true, force: true })
}
console.log('SMOKE DELETED OK')

// Working-tree edit round trip: read the file, write it back, see the diff.
{
  const dir7 = await mkdtemp(join(tmpdir(), 'dshgc7-'))
  execFileSync('git', ['init', '-q'], { cwd: dir7 })
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: dir7 })
  execFileSync('git', ['config', 'user.name', 't'], { cwd: dir7 })
  await writeFile(join(dir7, 'edit.txt'), 'alpha\n')
  const source = await call('read', { cwd: dir7, path: 'edit.txt' })
  assert.equal(source.content, 'alpha\n')
  const written = await call('write', { cwd: dir7, path: 'edit.txt', content: 'alpha\nbeta\n' })
  assert.equal(written.bytes, 11)
  assert.equal(await (await import('node:fs/promises')).readFile(join(dir7, 'edit.txt'), 'utf8'), 'alpha\nbeta\n')
  const after = await call('preview', { cwd: dir7, path: 'edit.txt' })
  assert.ok(after.rows.some(row => row.type === 'add' && row.newText === 'beta'), 'the new line shows up')
  // Escaping the repository is refused.
  await assert.rejects(() => call('write', { cwd: dir7, path: '../escape.txt', content: 'x' }), /repository|path/i)
  await rm(dir7, { recursive: true, force: true })
}
console.log('SMOKE EDIT OK')

// Fifth scenario: a plain folder can be initialized into a repository.
// The project sits in its own parent: the shared system temp folder can hold
// more directories than one discovery scan visits, hiding the new repository.
const dir5Parent = await mkdtemp(join(tmpdir(), 'dshgc5p-'))
const dir5 = join(dir5Parent, 'project')
await mkdir(dir5)
await writeFile(join(dir5, 'notes.md'), '# draft\n')
const beforeInit = await call('status', { cwd: dir5 })
assert.equal(beforeInit.repo, null)
assert.equal(beforeInit.reason, 'not-a-repository')
const initialized = await call('init', { cwd: dir5, sessionId: 's5' })
assert.ok(initialized.repo !== null, 'init returns a repository status')
assert.equal(initialized.repo.root, execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir5, encoding: 'utf8' }).trim())
assert.ok(initialized.files.some(file => file.path === 'notes.md' && file.kind === 'untracked'))
assert.deepEqual(initialized.created, ['.gitignore'])
assert.ok(initialized.files.some(file => file.path === '.gitignore' && file.kind === 'untracked'))
const ignoreText = await (await import('node:fs/promises')).readFile(join(dir5, '.gitignore'), 'utf8')
assert.match(ignoreText, /node_modules\//)
assert.equal(initialized.repo.branch, 'main')
// Initializing again is a no-op that still answers with the status and never
// overwrites an existing scaffold file.
await (await import('node:fs/promises')).writeFile(join(dir5, '.gitignore'), 'custom\n')
const reinit = await call('init', { cwd: dir5 })
assert.equal(reinit.repo.root, initialized.repo.root)
assert.equal(await (await import('node:fs/promises')).readFile(join(dir5, '.gitignore'), 'utf8'), 'custom\n')
const discoverAfter = await call('discover', { cwd: dir5Parent })
assert.ok(discoverAfter.repos.some(repo => repo.path.endsWith(basename(dir5)) || repo.name === basename(dir5)))
await rm(dir5Parent, { recursive: true, force: true })

// Re-applying with `placement: sidebar` swaps the mounted route, and the answer
// is what decides which seat the Client mounts. Any other value keeps `tab`.
apply(ctx, { agentCommit: 'forbid', placement: 'sidebar' })
assert.deepEqual(await call('config', {}), { placement: 'sidebar' })
apply(ctx, { agentCommit: 'forbid', placement: 'nonsense' })
assert.deepEqual(await call('config', {}), { placement: 'tab' })
server.close()
console.log('SMOKE5 OK')

// The volatile `placement` field is how the GUI reaches this plugin: the DSH
// settings service projects `Config` into a form, the Loader commits a write
// into the running reference, and the `config` route follows it live.
{
  // The schema the settings service projects: `placement` volatile, the rest
  // ordinary configuration that stays out of the form.
  assert.equal(Config.meta.volatile, undefined, 'the object itself is not one live field')
  assert.equal(Config.dict.placement.meta.volatile, true, 'placement is editable without a remount')
  assert.equal(Config.dict.agentCommit.meta.volatile, undefined, 'the agent gate is deployment only')
  // Resolving through the schema is what the Loader does: a volatile field
  // arrives as a reference, an ordinary one as a value.
  const resolved = Config({ agentCommit: 'forbid' })
  assert.equal(typeof resolved.placement.get, 'function', 'placement arrives as a live reference')
  assert.equal(resolved.placement.get(), 'tab')
  assert.equal(resolved.agentCommit, 'forbid')
  assert.throws(() => Config({ placement: 'deck' }), /placement/, 'the form cannot write a junk seat')
  // The serialized envelope is what a configuration surface renders from, and
  // it carries the volatile marker through to the field node.
  const wire = Config.toJSON()
  const placementRef = wire.refs[wire.refs[wire.uid].dict.placement]
  assert.equal(placementRef.meta.volatile, true, 'the envelope keeps the volatile marker')
  assert.deepEqual(placementRef.list.map(id => wire.refs[id].value), ['tab', 'sidebar'])

  // The host reads the reference on every request, so a committed value needs
  // no re-apply. `updateVolatile` is the Loader's internal commit; the test
  // drives the same reference shape directly.
  let committed = 'tab'
  const guiCtx = {
    effect: (fn, label) => { const dispose = fn(); disposers.push([label, dispose]) },
    on: () => () => {},
    inject: () => {},
    logger: { warn: () => {} },
    webServer: { register: (registered2) => { route = registered2; return () => {} } },
  }
  apply(guiCtx, { agentCommit: 'forbid', placement: { get: () => committed } })

  const server2 = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server2.listen(0, '127.0.0.1', resolve))
  const origin2 = `http://127.0.0.1:${String(server2.address().port)}`
  const call2 = async (method, payload) => {
    const response = await fetch(`${origin2}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    return (await response.json()).data
  }
  assert.deepEqual(await call2('config', {}), { placement: 'tab' })
  committed = 'sidebar'
  assert.deepEqual(await call2('config', {}), { placement: 'sidebar' }, 'a committed choice is what travels')
  committed = 'tab'
  assert.deepEqual(await call2('config', {}), { placement: 'tab' }, 'and so is a reset back to the row Config')
  server2.close()
}
console.log('SMOKE6 OK')

// Seventh scenario: the branch popup family against a real remote. Push creates
// its own upstream, then fetch / pull / checkout (plain, smart, refused) /
// branch create-rename-delete / merge / rebase / compare / tracking / stash.
{
  const work = await mkdtemp(join(tmpdir(), 'dshgc-work-'))
  const seed = await mkdtemp(join(tmpdir(), 'dshgc-seed-'))
  const remote = await mkdtemp(join(tmpdir(), 'dshgc-remote-'))
  const run = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
  /**
   * Start one repository with a fixed identity, on `main`.
   * @param {string} cwd - the directory.
   */
  const setup = (cwd) => {
    run(cwd, ['init', '-q', '-b', 'main'])
    run(cwd, ['config', 'user.email', 'test@example.com'])
    run(cwd, ['config', 'user.name', 'Test'])
    run(cwd, ['config', 'commit.gpgsign', 'false'])
  }
  setup(work)
  run(remote, ['init', '--bare', '-q', '-b', 'main'])
  await writeFile(join(work, 'a.txt'), 'one\n')
  run(work, ['add', '-A'])
  run(work, ['commit', '-qm', 'work base'])
  run(work, ['remote', 'add', 'origin', remote])

  const server3 = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server3.listen(0, '127.0.0.1', resolve))
  const origin3 = `http://127.0.0.1:${String(server3.address().port)}`
  /**
   * Call one method and require success.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<object>} the data envelope.
   */
  const api3 = async (method, payload) => {
    const response = await fetch(`${origin3}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const body = await response.json()
    assert.equal(body.ok, true, `${method}: ${JSON.stringify(body)}`)
    return body.data
  }
  /**
   * Call one method and require the failure envelope.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<{ status: number, code: string, message: string }>} the error.
   */
  const fails3 = async (method, payload) => {
    const response = await fetch(`${origin3}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const body = await response.json()
    assert.notEqual(body.ok, true, `${method} was expected to fail`)
    return { status: response.status, ...body.error }
  }
  /**
   * Write one file and commit it through the panel's own endpoint.
   * @param {string} name - repository-relative path.
   * @param {string} text - file body.
   * @param {string} message - commit message.
   */
  const commitFile = async (name, text, message) => {
    await writeFile(join(work, name), text)
    run(work, ['add', '--', name])
    await api3('commit', { cwd: work, message, paths: [name] })
  }

  const fresh = await api3('branches', { cwd: work })
  assert.equal(fresh.current, 'main')
  assert.equal(fresh.detached, false)
  assert.equal(fresh.state, null)
  assert.deepEqual(fresh.remotes, ['origin'])
  assert.equal(fresh.upstream, '')
  assert.deepEqual(fresh.local.map(branch => branch.name), ['main'])
  assert.equal(fresh.local[0].current, true)
  assert.equal(fresh.remote.length, 0)

  // No upstream and no remote branch yet: push makes origin/main and links it.
  const pushed = await api3('push', { cwd: work })
  assert.equal(pushed.setUpstream, true)
  const afterPush = await api3('branches', { cwd: work })
  assert.equal(afterPush.upstream, 'origin/main')
  assert.equal(afterPush.dirty, false)
  assert.ok(afterPush.remote.some(branch => branch.name === 'origin/main'))

  // A second clone moves the remote branch, and the panel catches up.
  execFileSync('git', ['clone', '-q', '-b', 'main', remote, seed])
  await writeFile(join(seed, 'b.txt'), 'seed\n')
  run(seed, ['add', '-A'])
  run(seed, ['commit', '-qm', 'seed adds b'])
  run(seed, ['push', '-q'])
  await api3('fetch', { cwd: work })
  assert.equal((await api3('status', { cwd: work })).repo.behind, 1)
  const pulled = await api3('pull', { cwd: work })
  assert.equal(pulled.status.repo.behind, 0)
  assert.equal(pulled.status.files.length, 0)

  // Branch create + checkout, then stash away and back over a dirty file.
  const created = await api3('branch', { cwd: work, action: 'create', name: 'feature', checkout: true })
  assert.equal(created.status.repo.branch, 'feature')
  await writeFile(join(work, 'a.txt'), 'dirty\n')
  assert.equal((await api3('stash', { cwd: work, action: 'push' })).status.files.length, 0)
  assert.equal((await api3('branches', { cwd: work })).stash, 1)
  assert.equal((await api3('stash', { cwd: work, action: 'pop' })).status.files.length, 1)

  // Smart checkout carries the dirty file across; a plain one refuses.
  const smart = await api3('checkout', { cwd: work, rev: 'main', smart: true })
  assert.equal(smart.status.repo.branch, 'main')
  assert.equal(smart.stashed, true)
  assert.equal(smart.stashKept, false)
  assert.equal(smart.status.files.length, 1)
  assert.equal((await api3('branches', { cwd: work })).stash, 0)
  const refused = await fails3('checkout', { cwd: work, rev: 'feature' })
  assert.equal(refused.code, 'local-changes')
  assert.equal(refused.status, 409)
  await api3('rollback', { cwd: work, paths: ['a.txt'] })

  // The stash list names every entry, and one number picks which to restore.
  await writeFile(join(work, 'a.txt'), 'stash one\n')
  await api3('stash', { cwd: work, action: 'push', message: 'first stash' })
  await writeFile(join(work, 'a.txt'), 'stash two\n')
  await api3('stash', { cwd: work, action: 'push', message: 'second stash' })
  const stashList = await api3('stash', { cwd: work, action: 'list' })
  assert.deepEqual(stashList.stashes.map(row => row.index), [0, 1])
  assert.deepEqual(stashList.stashes.map(row => row.message), ['second stash', 'first stash'])
  assert.equal(stashList.stashes[0].ref, 'stash@{0}')
  assert.equal(stashList.stashes[0].branch, 'main')
  assert.ok(stashList.stashes[0].date !== '')
  const stashPatch = await api3('stash', { cwd: work, action: 'show', index: 0 })
  assert.equal(stashPatch.ref, 'stash@{0}')
  assert.match(stashPatch.diff, /\+stash two/)
  // Applying the older one by number keeps both; popping it removes that one.
  assert.equal((await api3('stash', { cwd: work, action: 'apply', index: 1 })).index, 1)
  assert.match(await readFile(join(work, 'a.txt'), 'utf8'), /stash one/)
  assert.equal((await api3('branches', { cwd: work })).stash, 2, 'apply keeps the stash')
  await api3('rollback', { cwd: work, paths: ['a.txt'] })
  assert.equal((await api3('stash', { cwd: work, action: 'pop', index: 1 })).index, 1)
  assert.match(await readFile(join(work, 'a.txt'), 'utf8'), /stash one/)
  assert.equal((await api3('branches', { cwd: work })).stash, 1, 'pop removes that entry')
  await api3('rollback', { cwd: work, paths: ['a.txt'] })
  assert.equal((await api3('stash', { cwd: work, action: 'drop', index: 0 })).index, 0)
  assert.equal((await api3('branches', { cwd: work })).stash, 0)
  assert.equal((await fails3('stash', { cwd: work, action: 'show', index: 4 })).code, 'unknown-revision')
  assert.equal((await fails3('stash', { cwd: work, action: 'pop', index: -1 })).code, 'bad-request')
  assert.equal((await fails3('stash', { cwd: work, action: 'yank' })).code, 'bad-request')
  assert.equal((await api3('checkout', { cwd: work, rev: 'feature' })).status.repo.branch, 'feature')

  // Compare reads one branch against the working HEAD.
  await commitFile('f.txt', 'feature\n', 'feature work')
  const compared = await api3('compare', { cwd: work, ref: 'main' })
  assert.equal(compared.ahead, 0)
  assert.equal(compared.behind, 1)
  assert.ok(compared.files.some(file => file.path === 'f.txt' && file.status === 'D'))
  assert.deepEqual(compared.aheadCommits, [], 'main holds nothing that feature lacks')
  assert.ok(compared.behindCommits.some(commit => commit.subject === 'feature work'))

  // Merge: main takes feature's work, here as a fast-forward.
  await api3('checkout', { cwd: work, rev: 'main' })
  const merged = await api3('merge', { cwd: work, ref: 'feature' })
  assert.equal(merged.status.files.length, 0)
  assert.match(run(work, ['log', '-1', '--pretty=%s']), /feature work/)

  // Rebase: a divergent branch lands cleanly on top of main.
  await api3('branch', { cwd: work, action: 'create', name: 'rb', checkout: true })
  await commitFile('r.txt', 'rb\n', 'rb work')
  await api3('checkout', { cwd: work, rev: 'main' })
  await commitFile('m.txt', 'from main\n', 'main work')
  await api3('checkout', { cwd: work, rev: 'rb' })
  const rebased = await api3('rebase', { cwd: work, onto: 'main' })
  assert.equal(rebased.status.repo.state, null)
  assert.equal((await api3('compare', { cwd: work, ref: 'main' })).ahead, 0)

  // A conflicting merge stops with the operation still open, and aborts clean.
  await api3('checkout', { cwd: work, rev: 'main' })
  await api3('branch', { cwd: work, action: 'create', name: 'bad', checkout: true })
  await commitFile('m.txt', 'from bad\n', 'bad change')
  await api3('checkout', { cwd: work, rev: 'main' })
  await commitFile('m.txt', 'from main again\n', 'main change again')
  const mergeFail = await fails3('merge', { cwd: work, ref: 'bad' })
  assert.equal(mergeFail.code, 'merge-interrupted')
  const midMerge = await api3('status', { cwd: work })
  assert.equal(midMerge.repo.state, 'merge')
  assert.ok(midMerge.files.some(file => file.kind === 'conflict'))
  assert.equal((await api3('merge', { cwd: work, action: 'abort' })).status.repo.state, null)

  // The same shape for a rebase that cannot finish.
  await api3('checkout', { cwd: work, rev: 'bad' })
  const rebaseFail = await fails3('rebase', { cwd: work, onto: 'main' })
  assert.equal(rebaseFail.code, 'rebase-interrupted')
  assert.equal((await api3('status', { cwd: work })).repo.state, 'rebase')
  assert.equal((await api3('rebase', { cwd: work, action: 'abort' })).status.repo.state, null)

  // Tracking branch: set, read back, unset.
  await api3('tracking', { cwd: work, branch: 'rb', upstream: 'origin/main' })
  assert.equal((await api3('branches', { cwd: work })).local.find(branch => branch.name === 'rb').upstream, 'origin/main')
  await api3('tracking', { cwd: work, branch: 'rb', upstream: '' })
  assert.equal((await api3('branches', { cwd: work })).local.find(branch => branch.name === 'rb').upstream, '')

  // Rename, then delete: unmerged needs the force flag.
  await api3('checkout', { cwd: work, rev: 'main' })
  const renamed = await api3('branch', { cwd: work, action: 'rename', name: 'bad', newName: 'bad2' })
  assert.ok(renamed.status.repo.branch === 'main')
  assert.equal((await fails3('branch', { cwd: work, action: 'delete', name: 'bad2' })).code, 'branch-failed')
  const forceDeleted = await api3('branch', { cwd: work, action: 'delete', name: 'bad2', force: true })
  assert.ok(!forceDeleted.output.includes('error'))
  assert.ok(!(await api3('branches', { cwd: work })).local.some(branch => branch.name === 'bad2'))

  // A tag is a checkout target, and it leaves a detached HEAD.
  run(work, ['tag', 'v9.9.9'])
  const detached = await api3('checkout', { cwd: work, rev: 'v9.9.9' })
  assert.equal(detached.status.repo.detached, true)
  assert.equal(detached.status.repo.branch, null)
  const detachedTable = await api3('branches', { cwd: work })
  assert.equal(detachedTable.detached, true)
  assert.equal(detachedTable.current, '')
  assert.ok(detachedTable.tags.some(tag => tag.name === 'v9.9.9'))
  await api3('checkout', { cwd: work, rev: 'main' })

  // Rewriting history makes a plain push impossible; the lease-protected one works.
  await api3('branch', { cwd: work, action: 'create', name: 'amp', checkout: true })
  await commitFile('amp.txt', 'amp\n', 'amp work')
  await api3('push', { cwd: work })
  run(work, ['reset', '-q', '--hard', 'HEAD~1'])
  assert.equal((await fails3('push', { cwd: work })).code, 'push-failed')
  const forced = await api3('push', { cwd: work, force: true })
  assert.ok(forced.output.includes('forced update'), forced.output)
  await api3('checkout', { cwd: work, rev: 'main' })

  // Update with the rebase strategy: the local commit ends on top.
  await commitFile('later.txt', 'later\n', 'local ahead')
  await writeFile(join(seed, 'seed2.txt'), 'seed2\n')
  run(seed, ['add', '-A'])
  run(seed, ['commit', '-qm', 'seed ahead'])
  run(seed, ['push', '-q'])
  const rebasedAgain = await api3('pull', { cwd: work, strategy: 'rebase' })
  assert.equal(rebasedAgain.status.repo.behind, 0)
  assert.match(run(work, ['log', '-1', '--pretty=%s']), /local ahead/)

  // Remotes: read the table, add one (which fetches it), re-point, rename, remove.
  const table = await api3('remotes', { cwd: work })
  assert.deepEqual(table.remotes.map(row => row.name), ['origin'])
  assert.equal(table.remotes[0].url, remote)
  assert.equal(table.remotes[0].pushUrl, '')
  const added = await api3('remote', { cwd: work, action: 'add', name: 'peer', url: seed })
  assert.ok(added.remotes.some(row => row.name === 'peer'))
  assert.ok((await api3('branches', { cwd: work })).remote.some(branch => branch.name === 'peer/main'))
  // The remote HEAD pointer (refname:short collapses it to the bare remote
  // name) must not appear as a checkout-able branch.
  run(work, ['remote', 'set-head', 'origin', '-a'])
  assert.ok((await api3('branches', { cwd: work })).remote.every(branch => branch.name.includes('/')),
    'the remote HEAD pointer is not listed as a branch')
  const repointed = await api3('remote', { cwd: work, action: 'set-url', name: 'peer', url: remote })
  assert.equal(repointed.remotes.find(row => row.name === 'peer').url, remote)
  const renamedRemote = await api3('remote', { cwd: work, action: 'rename', name: 'peer', newName: 'peer2' })
  assert.deepEqual(renamedRemote.remotes.map(row => row.name).sort(), ['origin', 'peer2'])
  const removed = await api3('remote', { cwd: work, action: 'remove', name: 'peer2' })
  assert.deepEqual(removed.remotes.map(row => row.name), ['origin'])
  assert.equal((await fails3('remote', { cwd: work, action: 'add', name: 'bad', url: '' })).code, 'bad-request')
  assert.equal((await fails3('remote', { cwd: work, action: 'add', name: '  ', url: remote })).code, 'bad-request')
  assert.equal((await fails3('remote', { cwd: work, action: 'add', name: 'bad', url: '--help' })).code, 'bad-url')
  // Even the last remote can go, and come back.
  assert.deepEqual((await api3('remote', { cwd: work, action: 'remove', name: 'origin' })).remotes, [])
  assert.equal((await fails3('push', { cwd: work })).code, 'no-remote', 'a repository with no remote cannot push')
  await api3('remote', { cwd: work, action: 'add', name: 'origin', url: remote })

  // Names that git would read as an option, or that are not one name at all.
  assert.equal((await fails3('checkout', { cwd: work, rev: '--force' })).code, 'bad-ref')
  assert.equal((await fails3('checkout', { cwd: work, rev: 'two words' })).code, 'bad-ref')
  assert.equal((await fails3('compare', { cwd: work, ref: 'no-such-branch' })).code, 'unknown-revision')

  await rm(work, { recursive: true, force: true })
  await rm(seed, { recursive: true, force: true })
  await rm(remote, { recursive: true, force: true })
  server3.close()
}
console.log('SMOKE7 OK')

// Eighth scenario: a remote that never answers. `ext::` runs its command as the
// transport, so the fetch just hangs, which is what a dead host looks like from
// here. The panel has to be able to stop it instead of waiting out git.
{
  const dir8 = await mkdtemp(join(tmpdir(), 'dshgc-cancel-'))
  const run8 = args => execFileSync('git', args, { cwd: dir8, encoding: 'utf8' })
  run8(['init', '-q', '-b', 'main'])
  run8(['config', 'user.email', 'test@example.com'])
  run8(['config', 'user.name', 'Test'])
  run8(['commit', '-q', '--allow-empty', '-m', 'init'])
  // ext is refused unless the repository allows it, exactly as for a user.
  run8(['config', 'protocol.ext.allow', 'user'])
  run8(['remote', 'add', 'slow', 'ext::sleep 30'])

  const server8 = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server8.listen(0, '127.0.0.1', resolve))
  const origin8 = `http://127.0.0.1:${String(server8.address().port)}`
  /**
   * Call one method and hand back whichever envelope arrived.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<{ status: number, body: object }>} response.
   */
  const ask8 = async (method, payload) => {
    const response = await fetch(`${origin8}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    return { status: response.status, body: await response.json() }
  }

  assert.deepEqual(await ask8('cancel', { cwd: dir8 }), { status: 200, body: { ok: true, data: { killed: 0 } } },
    'nothing in flight means nothing to cancel')

  const startedAt = Date.now()
  const hanging = ask8('fetch', { cwd: dir8, remote: 'slow' })
  // Give git a moment to spawn the transport, then keep trying until it lands.
  let killed = 0
  for (let attempt = 0; attempt < 30 && killed === 0; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100))
    killed = (await ask8('cancel', { cwd: dir8 })).body.data.killed
  }
  assert.ok(killed >= 1, 'the hung fetch was stopped')
  const { status, body } = await hanging
  const elapsed = Date.now() - startedAt
  console.log('cancel ->', status, JSON.stringify(body.error), `${elapsed}ms`)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'cancelled')
  assert.ok(elapsed < 10_000, `cancel answered in ${elapsed}ms, not the 30s the transport sleeps`)

  // The repository is untouched by all that, and still answers normally.
  const after = await ask8('status', { cwd: dir8 })
  assert.equal(after.body.ok, true, 'the panel can still read the repository')
  assert.equal(after.body.data.repo.branch, 'main')

  await rm(dir8, { recursive: true, force: true })
  server8.close()
}
console.log('SMOKE8 OK')

// Ninth scenario: the history view. `log` pages through the branch's commits,
// `show` answers one commit's message and files, and `preview` with a `rev`
// renders that commit's own change, read-only.
{
  const dir9 = await mkdtemp(join(tmpdir(), 'dshgc-history-'))
  const run9 = args => execFileSync('git', args, { cwd: dir9, encoding: 'utf8' })
  run9(['init', '-q', '-b', 'main'])
  run9(['config', 'user.email', 'test@example.com'])
  run9(['config', 'user.name', 'Test'])

  const server9 = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => server9.listen(0, '127.0.0.1', resolve))
  const origin9 = `http://127.0.0.1:${String(server9.address().port)}`
  /**
   * Call one method and require success.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<object>} the data envelope.
   */
  const api9 = async (method, payload) => {
    const response = await fetch(`${origin9}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const body = await response.json()
    assert.equal(body.ok, true, `${method}: ${JSON.stringify(body)}`)
    return body.data
  }
  /**
   * Call one method and require the failure envelope.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<{ status: number, code: string, message: string }>} the error.
   */
  const fails9 = async (method, payload) => {
    const response = await fetch(`${origin9}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const body = await response.json()
    assert.notEqual(body.ok, true, `${method} was expected to fail`)
    return { status: response.status, ...body.error }
  }
  const shortHead = () => run9(['rev-parse', '--short', 'HEAD']).trim()

  // An unborn HEAD has no history yet: an empty page, not an error.
  assert.deepEqual(await api9('log', { cwd: dir9 }), { commits: [], hasMore: false, skip: 0, authors: [] })

  // Root commit: two files and a message body.
  await writeFile(join(dir9, 'a.txt'), 'one\ntwo\n')
  await writeFile(join(dir9, 'b.txt'), 'bee\n')
  run9(['add', '-A'])
  run9(['commit', '-qm', 'root commit', '-m', 'the body line'])
  const rootHash = shortHead()

  // Second commit: modify a, delete b, add c.
  await writeFile(join(dir9, 'a.txt'), 'one\nTWO\nthree\n')
  await rm(join(dir9, 'b.txt'))
  await writeFile(join(dir9, 'c.txt'), 'new\n')
  run9(['add', '-A'])
  run9(['commit', '-qm', 'second commit'])
  const secondHash = shortHead()

  // The list is newest first and names author, date, subject.
  const page = await api9('log', { cwd: dir9 })
  assert.equal(page.commits.length, 2)
  assert.equal(page.hasMore, false)
  assert.equal(page.commits[0].hash, secondHash)
  assert.equal(page.commits[0].fullHash, run9(['rev-parse', 'HEAD']).trim(),
    'the row carries the full hash for Copy revision number')
  assert.equal(page.commits[0].subject, 'second commit')
  assert.equal(page.commits[0].author, 'Test')
  assert.match(page.commits[0].date, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(page.commits[1].hash, rootHash)

  // Root detail: every file added, the body kept, no parents.
  const rootShow = await api9('show', { cwd: dir9, hash: rootHash })
  assert.equal(rootShow.subject, 'root commit')
  assert.equal(rootShow.body, 'the body line')
  assert.deepEqual(rootShow.parents, [])
  assert.deepEqual(rootShow.files.map(file => `${file.status}:${file.path}`).sort(), ['A:a.txt', 'A:b.txt'])

  // Second detail: one modification, one deletion, one addition.
  const secondShow = await api9('show', { cwd: dir9, hash: secondHash })
  assert.deepEqual(secondShow.files.map(file => `${file.status}:${file.path}`).sort(), ['A:c.txt', 'D:b.txt', 'M:a.txt'])
  assert.equal(secondShow.parents.length, 1)
  // The detail header shows the clock time, not just the day the list rows show.
  assert.match(secondShow.date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

  // A revision preview is the commit's own change, labelled and read-only.
  const revPreview = await api9('preview', { cwd: dir9, path: 'a.txt', rev: secondHash })
  assert.equal(revPreview.readOnly, true)
  assert.equal(revPreview.rev, secondHash)
  assert.equal(revPreview.oldRef, rootHash)
  assert.equal(revPreview.untracked, false)
  const revMod = revPreview.rows.find(row => row.type === 'mod')
  assert.equal(revMod.oldText, 'two')
  assert.equal(revMod.newText, 'TWO')
  assert.ok(revPreview.rows.some(row => row.type === 'add' && row.newText === 'three'))
  // The working tree is not part of it: editing the file leaves the commit's
  // preview untouched, while the plain preview follows the working tree.
  await writeFile(join(dir9, 'a.txt'), 'totally different\n')
  const againPreview = await api9('preview', { cwd: dir9, path: 'a.txt', rev: secondHash })
  assert.deepEqual(againPreview.rows, revPreview.rows)
  const workPreview = await api9('preview', { cwd: dir9, path: 'a.txt' })
  assert.notEqual(workPreview.readOnly, true)
  assert.ok(workPreview.rows.some(row => row.type === 'del' && row.oldText === 'one'))
  // Put the committed text back so the later branch checkout starts clean.
  await writeFile(join(dir9, 'a.txt'), 'one\nTWO\nthree\n')

  // Root commit preview: everything added, no parent to name.
  const rootPreview = await api9('preview', { cwd: dir9, path: 'b.txt', rev: rootHash })
  assert.equal(rootPreview.readOnly, true)
  assert.equal(rootPreview.oldRef, null)
  assert.deepEqual(rootPreview.rows.filter(row => row.type === 'add').map(row => row.newText), ['bee'])

  // The commit that deleted b shows only removals for it.
  const deletedPreview = await api9('preview', { cwd: dir9, path: 'b.txt', rev: secondHash })
  assert.ok(deletedPreview.rows.some(row => row.type === 'del' && row.oldText === 'bee'))
  assert.equal(deletedPreview.rows.some(row => row.type === 'add' || row.type === 'ctx' || row.type === 'mod'), false)

  // A rename keeps its source, and the preview accepts both paths.
  run9(['mv', 'c.txt', 'renamed.txt'])
  run9(['commit', '-qm', 'rename c'])
  const renameHash = shortHead()
  const renameShow = await api9('show', { cwd: dir9, hash: renameHash })
  const renameEntry = renameShow.files.find(file => file.status === 'R')
  assert.equal(renameEntry.path, 'renamed.txt')
  assert.equal(renameEntry.origPath, 'c.txt')
  const renamePreview = await api9('preview', { cwd: dir9, path: 'renamed.txt', origPath: 'c.txt', rev: renameHash })
  assert.equal(renamePreview.readOnly, true)

  // Pagination: 55 more commits make 58; an explicit limit of 50 pages through
  // them, and skip hands over the rest without overlap.
  for (let index = 0; index < 55; index += 1) {
    run9(['commit', '-q', '--allow-empty', '-m', `bulk ${index}`])
  }
  const firstPage = await api9('log', { cwd: dir9, limit: 50 })
  assert.equal(firstPage.commits.length, 50)
  assert.equal(firstPage.hasMore, true)
  assert.equal(firstPage.commits[0].subject, 'bulk 54')
  const secondPage = await api9('log', { cwd: dir9, skip: 50, limit: 50 })
  assert.equal(secondPage.skip, 50)
  assert.equal(secondPage.commits.length, 8)
  assert.equal(secondPage.hasMore, false)
  assert.equal(secondPage.commits[secondPage.commits.length - 1].subject, 'root commit')
  const firstHashes = new Set(firstPage.commits.map(commit => commit.hash))
  assert.ok(secondPage.commits.every(commit => !firstHashes.has(commit.hash)), 'pages do not overlap')
  // The default page is 200: all 58 fit on one screen, nothing more promised.
  const defaultPage = await api9('log', { cwd: dir9 })
  assert.equal(defaultPage.commits.length, 58)
  assert.equal(defaultPage.hasMore, false)
  assert.equal((await fails9('log', { cwd: dir9, limit: 0 })).code, 'bad-request')
  assert.equal((await fails9('log', { cwd: dir9, limit: 1001 })).code, 'bad-request')
  assert.equal((await fails9('log', { cwd: dir9, limit: 'x' })).code, 'bad-request')

  // A merge is shown against its first parent, the way an IDE log does.
  run9(['checkout', '-q', '-b', 'side', rootHash])
  await writeFile(join(dir9, 'side.txt'), 'side\n')
  run9(['add', '-A'])
  run9(['commit', '-qm', 'side work'])
  run9(['checkout', '-q', 'main'])
  run9(['merge', '-q', '--no-ff', 'side', '-m', 'merge side'])
  const mergeHash = shortHead()
  const mergeShow = await api9('show', { cwd: dir9, hash: mergeHash })
  assert.equal(mergeShow.parents.length, 2)
  assert.deepEqual(mergeShow.files.map(file => file.path), ['side.txt'])

  // The graph needs parents: the root has none, the second points at the root,
  // and the merge carries two. (Read them from `show`, not from a log page:
  // same-second commit dates make page tails order-unstable.)
  assert.deepEqual(rootShow.parents, [])
  assert.equal(secondShow.parents.length, 1)
  assert.ok(secondShow.parents[0].startsWith(rootHash), 'the second commit points at the root')
  const graphPage = await api9('log', { cwd: dir9 })
  const mergeRow = graphPage.commits.find(commit => commit.subject === 'merge side')
  assert.equal(mergeRow.parents.length, 2, 'log rows carry parents for the graph')
  assert.ok(mergeShow.parents.every((full, index) => full.startsWith(mergeRow.parents[index])),
    'abbreviated log parents match the full ones')
  // The user filter lists every author on the ref.
  assert.ok(Array.isArray(graphPage.authors) && graphPage.authors.includes('Test'))

  // An omitted ref is the filter's unselected state: every branch. An unmerged
  // side commit shows by default, while an explicit HEAD stays on main.
  run9(['checkout', '-q', '-b', 'solo', rootHash])
  await writeFile(join(dir9, 'solo.txt'), 'solo\n')
  run9(['add', '-A'])
  run9(['commit', '-qm', 'solo work'])
  run9(['checkout', '-q', 'main'])
  assert.deepEqual((await api9('log', { cwd: dir9, path: 'solo.txt' })).commits.map(commit => commit.subject), ['solo work'])
  assert.deepEqual((await api9('log', { cwd: dir9, ref: 'HEAD', path: 'solo.txt' })).commits, [])

  // Author filter: a matching name keeps commits, a stranger empties the page.
  const byAuthor = await api9('log', { cwd: dir9, author: 'Test' })
  assert.ok(byAuthor.commits.length > 0)
  assert.ok(byAuthor.commits.every(commit => commit.author === 'Test'))
  assert.deepEqual((await api9('log', { cwd: dir9, author: 'nobody-here' })).commits, [])
  assert.equal((await fails9('log', { cwd: dir9, author: '--all' })).code, 'bad-request')

  // Path filter: only commits that touched the path survive.
  const byPath = await api9('log', { cwd: dir9, path: 'a.txt' })
  const pathSubjects = byPath.commits.map(commit => commit.subject)
  assert.ok(pathSubjects.includes('root commit') && pathSubjects.includes('second commit'))
  assert.equal(pathSubjects.includes('bulk 0'), false)
  assert.equal((await fails9('log', { cwd: dir9, path: '../escape' })).code, 'bad-path')

  // Date filter: a future day empties the page, an old day keeps everything.
  // (git's date parser overflows on far-future years, so use tomorrow.)
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  assert.deepEqual((await api9('log', { cwd: dir9, since: tomorrow })).commits, [])
  assert.ok((await api9('log', { cwd: dir9, since: '2000-01-01' })).commits.length > 0)
  assert.equal((await fails9('log', { cwd: dir9, since: 'not-a-date' })).code, 'bad-request')

  // Names git would read as options, or that resolve to nothing.
  assert.equal((await fails9('show', { cwd: dir9 })).code, 'bad-request')
  assert.equal((await fails9('show', { cwd: dir9, hash: 'no-such' })).code, 'unknown-revision')
  assert.equal((await fails9('log', { cwd: dir9, ref: 'no-such-branch' })).code, 'unknown-revision')
  assert.equal((await fails9('log', { cwd: dir9, ref: '--all' })).code, 'bad-ref')
  assert.equal((await fails9('preview', { cwd: dir9, path: 'a.txt', rev: 'no-such' })).code, 'unknown-revision')

  await rm(dir9, { recursive: true, force: true })
  server9.close()
}
console.log('SMOKE9 OK')

// Tenth scenario: the 0.3.0 history-and-commit operations — amend, cherry-pick,
// revert, reset, squash merge, and the push dialog's preview and force switch.
{
  const dirA = await mkdtemp(join(tmpdir(), 'dshgc-ops-'))
  const runA = args => execFileSync('git', args, { cwd: dirA, encoding: 'utf8' })
  runA(['init', '-q', '-b', 'main'])
  runA(['config', 'user.email', 'test@example.com'])
  runA(['config', 'user.name', 'Test'])
  runA(['config', 'commit.gpgsign', 'false'])

  const serverA = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => serverA.listen(0, '127.0.0.1', resolve))
  const originA = `http://127.0.0.1:${String(serverA.address().port)}`
  /**
   * Call one method and require success.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<object>} the data envelope.
   */
  const apiA = async (method, payload) => {
    const response = await fetch(`${originA}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const body = await response.json()
    assert.equal(body.ok, true, `${method}: ${JSON.stringify(body)}`)
    return body.data
  }
  /**
   * Call one method and require the failure envelope.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<{ status: number, code: string, message: string }>} the error.
   */
  const failsA = async (method, payload) => {
    const response = await fetch(`${originA}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const body = await response.json()
    assert.notEqual(body.ok, true, `${method} was expected to fail`)
    return { status: response.status, ...body.error }
  }
  const headA = format => runA(['log', '-1', `--pretty=${format}`]).trim()

  // ---- amend ----
  await writeFile(join(dirA, 'a.txt'), 'one\n')
  await apiA('commit', { cwd: dirA, message: 'first', paths: ['a.txt'] })
  const firstHash = headA('%h')

  // Amend with a new file and a new message: HEAD is replaced, not extended.
  await writeFile(join(dirA, 'b.txt'), 'bee\n')
  const amended = await apiA('commit', { cwd: dirA, message: 'first fixed', paths: ['b.txt'], amend: true })
  assert.equal(runA(['rev-list', '--count', 'HEAD']).trim(), '1', 'amend replaces the last commit')
  assert.equal(headA('%s'), 'first fixed')
  assert.notEqual(headA('%h'), firstHash, 'the hash changed')
  assert.deepEqual(amended.commit.files, ['b.txt'])

  // Amend with an empty message keeps the old one; selection still applies.
  await writeFile(join(dirA, 'c.txt'), 'cee\n')
  await apiA('commit', { cwd: dirA, message: '', paths: ['c.txt'], amend: true })
  assert.equal(headA('%s'), 'first fixed', 'the message survived')
  assert.ok(headA('%h') !== amended.commit.hash, 'still a rewrite')
  assert.equal(runA(['ls-files', 'c.txt']).trim(), 'c.txt', 'the new file joined the commit')
  assert.equal(runA(['status', '--porcelain']).trim(), '', 'the tree is clean again')

  // An amend with nothing selected and no message rewrites HEAD with its own
  // message: a new commit object, the same content.
  const beforeNoop = headA('%T')
  await apiA('commit', { cwd: dirA, message: '', amend: true })
  assert.equal(headA('%s'), 'first fixed')
  assert.equal(headA('%T'), beforeNoop, 'the tree survived the rewrite unchanged')

  // A dirty tree must not ride along: an amend that names no files rewrites the
  // message alone, and every unchecked change stays exactly where it is.
  await writeFile(join(dirA, 'c.txt'), 'cee edited\n')
  await writeFile(join(dirA, 'e.txt'), 'eee\n')
  const beforeMessageOnly = headA('%T')
  const messageOnly = await apiA('commit', { cwd: dirA, message: 'message only', paths: [], amend: true })
  assert.equal(headA('%s'), 'message only', 'the last commit was rewritten')
  assert.equal(headA('%T'), beforeMessageOnly, 'no unchecked change folded into it')
  assert.deepEqual(messageOnly.commit.files, [], 'the amended commit names no files')
  assert.deepEqual(
    runA(['status', '--porcelain']).split('\n').filter(Boolean).map(line => line.trim()).sort(),
    ['?? e.txt', 'M c.txt'],
    'the edit and the untracked file stayed out of the commit',
  )

  // The same empty list without an amend still means "commit everything", which
  // is how the agent tool commits when it names no paths.
  await apiA('commit', { cwd: dirA, message: 'everything', paths: [] })
  assert.equal(runA(['status', '--porcelain']).trim(), '', 'the plain fallback still swept the tree')

  // A plain commit with an empty message is still refused.
  await writeFile(join(dirA, 'd.txt'), 'dee\n')
  assert.equal((await failsA('commit', { cwd: dirA, message: '', paths: ['d.txt'] })).code, 'empty-message')
  // And an amend cannot invent a first commit in a repository without one.
  const dirEmpty = await mkdtemp(join(tmpdir(), 'dshgc-amend-empty-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dirEmpty })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dirEmpty })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dirEmpty })
  await writeFile(join(dirEmpty, 'x.txt'), 'x\n')
  assert.equal((await failsA('commit', { cwd: dirEmpty, message: '', amend: true })).code, 'nothing-to-amend')
  await rm(dirEmpty, { recursive: true, force: true })
  await apiA('rollback', { cwd: dirA, paths: ['d.txt'] })

  // ---- branches for the pick / revert / squash work ---- (from a clean base)
  runA(['checkout', '-q', '--detach', 'main'])
  runA(['clean', '-qfd'])
  runA(['checkout', '-q', '-b', 'side'])
  await writeFile(join(dirA, 'side.txt'), 'side\n')
  await apiA('commit', { cwd: dirA, message: 'side feature', paths: ['side.txt'] })
  const sideHash = headA('%h')
  runA(['checkout', '-q', 'main'])

  // Cherry-pick onto main: the change lands as a new commit.
  const picked = await apiA('cherryPick', { cwd: dirA, hash: sideHash })
  assert.equal(picked.status.repo.state, null)
  assert.equal(headA('%s'), 'side feature')
  assert.ok(picked.status.files.length === 0)

  // Revert it: a new commit undoes the change, the file goes away.
  const pickHash = headA('%h')
  const reverted = await apiA('revert', { cwd: dirA, hash: pickHash })
  assert.match(headA('%s'), /Revert "side feature"/)
  assert.equal(reverted.status.files.length, 0)
  try { runA(['rev-parse', '--verify', 'HEAD:side.txt']); assert.fail('side.txt should be gone') } catch { /* expected */ }

  // A pick that conflicts stays open as `cherry-pick` and aborts clean.
  runA(['checkout', '-q', '-b', 'clash', 'main'])
  await writeFile(join(dirA, 'conflict.txt'), 'base\n')
  await apiA('commit', { cwd: dirA, message: 'base conflict file', paths: ['conflict.txt'] })
  runA(['checkout', '-q', '-b', 'other'])
  await writeFile(join(dirA, 'conflict.txt'), 'other side\n')
  await apiA('commit', { cwd: dirA, message: 'other change', paths: ['conflict.txt'] })
  const otherHash = headA('%h')
  runA(['checkout', '-q', 'clash'])
  await writeFile(join(dirA, 'conflict.txt'), 'clash side\n')
  await apiA('commit', { cwd: dirA, message: 'clash change', paths: ['conflict.txt'] })
  const clashFail = await failsA('cherryPick', { cwd: dirA, hash: otherHash })
  assert.equal(clashFail.code, 'cherry-pick-interrupted')
  assert.equal((await apiA('status', { cwd: dirA })).repo.state, 'cherry-pick')
  assert.ok((await apiA('status', { cwd: dirA })).files.some(file => file.kind === 'conflict'))
  const aborted = await apiA('cherryPick', { cwd: dirA, action: 'abort' })
  assert.equal(aborted.status.repo.state, null)
  assert.equal(headA('%s'), 'clash change', 'the aborted pick left no commit')
  runA(['checkout', '-q', 'main'])

  // Same shape for a revert that conflicts: undoing an old commit whose line
  // later commits rewrote cannot land cleanly.
  runA(['checkout', '-q', '-b', 'rv'])
  await writeFile(join(dirA, 'r.txt'), 'alpha\n')
  await apiA('commit', { cwd: dirA, message: 'add r', paths: ['r.txt'] })
  const addRHash = headA('%h')
  await writeFile(join(dirA, 'r.txt'), 'beta\n')
  await apiA('commit', { cwd: dirA, message: 'rewrite r', paths: ['r.txt'] })
  const revertFail = await failsA('revert', { cwd: dirA, hash: addRHash })
  assert.equal(revertFail.code, 'revert-interrupted')
  assert.equal((await apiA('status', { cwd: dirA })).repo.state, 'revert')
  assert.equal((await apiA('revert', { cwd: dirA, action: 'abort' })).status.repo.state, null)
  assert.equal(headA('%s'), 'rewrite r', 'the aborted revert left no commit')
  runA(['checkout', '-q', 'main'])

  // Bad names are refused before git ever runs.
  assert.equal((await failsA('cherryPick', { cwd: dirA })).code, 'bad-request')
  assert.equal((await failsA('revert', { cwd: dirA, hash: '--help' })).code, 'bad-ref')
  assert.equal((await failsA('cherryPick', { cwd: dirA, hash: 'no-such' })).code, 'cherry-pick-failed')

  // ---- reset ---- (a fresh linear branch keeps the expectations exact)
  runA(['checkout', '-q', '-b', 'rst'])
  await writeFile(join(dirA, 'z0.txt'), 'z0\n')
  await apiA('commit', { cwd: dirA, message: 'rst zero', paths: ['z0.txt'] })
  await writeFile(join(dirA, 'z1.txt'), 'z1\n')
  await apiA('commit', { cwd: dirA, message: 'rst one', paths: ['z1.txt'] })
  await writeFile(join(dirA, 'z2.txt'), 'z2\n')
  await apiA('commit', { cwd: dirA, message: 'rst two', paths: ['z2.txt'] })
  // The full hash: a `--short` of an older commit is not always enough for
  // git's own rev parser to resolve it.
  const resetBase = runA(['rev-parse', 'HEAD~1']).trim()
  const beforeReset = headA('%h')
  // soft: HEAD moves, the dropped commits' content stays staged.
  const soft = await apiA('reset', { cwd: dirA, mode: 'soft', rev: resetBase })
  assert.equal(headA('%H'), resetBase)
  assert.equal(soft.head, runA(['rev-parse', '--short', 'HEAD']).trim(), 'the answer says where HEAD landed')
  assert.equal(soft.status.repo.branch, 'rst')
  assert.ok(soft.status.files.some(file => file.path === 'z2.txt' && file.index === 'A'), 'staged after soft reset')
  // mixed: unstages, everything stays in the working tree.
  await apiA('reset', { cwd: dirA, mode: 'mixed', rev: resetBase })
  const mixedStatus = await apiA('status', { cwd: dirA })
  assert.ok(!mixedStatus.files.some(file => file.path === 'z2.txt' && file.index === 'A'), 'not staged after mixed')
  assert.ok(mixedStatus.files.some(file => file.path === 'z2.txt'), 'still present in the tree')
  // hard: tracked changes go, untracked files too.
  await writeFile(join(dirA, 'scratch.txt'), 'untracked\n')
  const hard = await apiA('reset', { cwd: dirA, mode: 'hard', rev: resetBase })
  // HEAD lands back on the base commit: z1 and z2 are gone from the index,
  // their files deleted, and scratch.txt cleaned away with them.
  assert.equal(hard.status.files.length, 0, 'a hard reset leaves nothing behind')
  // The scratch file is gone for real, not just hidden from the list.
  try { await import('node:fs/promises').then(fs => fs.stat(join(dirA, 'scratch.txt'))); assert.fail('scratch.txt should be deleted') } catch (error) { if (error?.code !== 'ENOENT') throw error }
  assert.notEqual(headA('%h'), beforeReset)
  assert.equal((await failsA('reset', { cwd: dirA, mode: 'keep', rev: resetBase })).code, 'bad-request')
  assert.equal((await failsA('reset', { cwd: dirA, mode: 'hard', rev: 'no-such' })).code, 'unknown-revision')

  // ---- squash merge ---- (from the restored tip of rst)
  runA(['checkout', '-q', '-b', 'sq', 'rst'])
  await writeFile(join(dirA, 's1.txt'), 'one\n')
  await apiA('commit', { cwd: dirA, message: 'sq one', paths: ['s1.txt'] })
  await writeFile(join(dirA, 's2.txt'), 'two\n')
  await apiA('commit', { cwd: dirA, message: 'sq two', paths: ['s2.txt'] })
  runA(['checkout', '-q', 'main'])
  const squashed = await apiA('merge', { cwd: dirA, ref: 'sq', squash: true })
  const staged = squashed.status.files.filter(file => file.path.startsWith('s'))
  assert.deepEqual(staged.map(file => [file.path, file.index]), [['s1.txt', 'A'], ['s2.txt', 'A']],
    'both files arrive staged, not committed')
  assert.equal(headA('%s'), runA(['log', '-1', '--pretty=%s', 'main']).trim())
  // The panel then commits what squash staged.
  await apiA('commit', { cwd: dirA, message: 'squashed sq', paths: ['s1.txt', 's2.txt'] })
  // The squash lands as one ordinary commit: the panel's own files are in it,
  // and it has a single parent (no merge commit).
  assert.equal(runA(['log', '-1', '--pretty=%P', 'main']).trim().split(' ').length, 1, 'a squash leaves a normal parent')
  assert.deepEqual(runA(['show', '--name-only', '--format=', 'HEAD']).trim().split('\n').sort(), ['s1.txt', 's2.txt'])
  assert.equal(runA(['log', '-1', '--pretty=%P', 'main']).trim().split(' ').length, 1, 'a squash leaves a normal parent')
  // Aborting a squash merge keeps the changes as working-tree edits.
  runA(['checkout', '-q', '-b', 'sq2'])
  await writeFile(join(dirA, 's3.txt'), 'three\n')
  await apiA('commit', { cwd: dirA, message: 'sq three', paths: ['s3.txt'] })
  runA(['checkout', '-q', 'main'])
  await apiA('merge', { cwd: dirA, ref: 'sq2', squash: true })
  const squashAbort = await apiA('merge', { cwd: dirA, action: 'abort' })
  assert.equal(squashAbort.status.repo.state, null)
  assert.ok(squashAbort.status.files.some(file => file.path === 's3.txt'), 'the squashed change survives the abort')
  await apiA('rollback', { cwd: dirA, paths: ['s3.txt'] })

  // ---- tags ---- (lightweight without a message, annotated with one)
  const tagTarget = headA('%H')
  const lightTag = await apiA('tag', { cwd: dirA, action: 'create', name: 'v0.1.0', rev: tagTarget })
  assert.equal(lightTag.hash, tagTarget)
  assert.equal(lightTag.annotated, false)
  assert.equal(runA(['cat-file', '-t', 'refs/tags/v0.1.0']).trim(), 'commit', 'an empty message stays lightweight')
  const annotatedTag = await apiA('tag', { cwd: dirA, action: 'create', name: 'v0.2.0', rev: tagTarget, message: 'release notes' })
  assert.equal(annotatedTag.annotated, true)
  assert.equal(runA(['cat-file', '-t', 'refs/tags/v0.2.0']).trim(), 'tag', 'a message makes an annotated tag')
  assert.match(runA(['tag', '-n', 'v0.2.0']), /release notes/)
  assert.ok((await apiA('branches', { cwd: dirA })).tags.some(tag => tag.name === 'v0.1.0'))
  assert.equal((await failsA('tag', { cwd: dirA, action: 'create', name: 'v0.1.0', rev: tagTarget })).code, 'tag-failed')
  assert.equal((await failsA('tag', { cwd: dirA, action: 'create', name: '--bad' })).code, 'bad-ref')
  assert.equal((await failsA('tag', { cwd: dirA, action: 'create', name: 'v9', rev: 'no-such' })).code, 'unknown-revision')
  assert.equal((await failsA('tag', { cwd: dirA, action: 'remove', name: 'v0.1.0' })).code, 'bad-request')
  // A tag row deletes the local tag; the annotated one stays.
  const removedTag = await apiA('tag', { cwd: dirA, action: 'delete', name: 'v0.1.0' })
  assert.equal(removedTag.deleted, true)
  assert.ok(!runA(['tag', '--list']).split('\n').includes('v0.1.0'))
  assert.ok(runA(['tag', '--list']).split('\n').includes('v0.2.0'))
  assert.ok(!(await apiA('branches', { cwd: dirA })).tags.some(tag => tag.name === 'v0.1.0'))
  assert.equal((await failsA('tag', { cwd: dirA, action: 'delete', name: 'v0.1.0' })).code, 'tag-failed')
  assert.equal((await failsA('tag', { cwd: dirA, action: 'delete', name: '--bad' })).code, 'bad-ref')

  // ---- push preview + remote switch ---- (back on main, away from rst)
  runA(['checkout', '-q', 'main'])
  const remoteDir = await mkdtemp(join(tmpdir(), 'dshgc-pushremote-'))
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main', remoteDir])
  runA(['remote', 'add', 'fork', remoteDir])
  const preview = await apiA('push', { cwd: dirA, preview: true })
  assert.equal(preview.branch, 'main')
  assert.deepEqual(preview.remotes, ['fork'], 'the listed remotes feed the dialog picker')
  assert.equal(preview.remote, 'fork', 'with no origin the first remote is the default')
  assert.ok(Array.isArray(preview.commits), 'the dialog gets its commit list')
  const forkPush = await apiA('push', { cwd: dirA, remote: 'fork' })
  assert.equal(forkPush.setUpstream, true, 'the first push to a named remote links it')
  assert.ok(execFileSync('git', ['ls-remote', '--heads', remoteDir], { encoding: 'utf8' }).includes('refs/heads/main'),
    'the named remote received the branch')
  // With no upstream, the preview still lists what would leave and finds the
  // remote tip once the push created it.
  const previewFork = await apiA('push', { cwd: dirA, preview: true, remote: 'fork' })
  assert.equal(previewFork.rejected, false, 'fork holds exactly what main holds now')

  // ---- tag push ---- (a local tag goes to the chosen remote)
  const tagPush = await apiA('tag', { cwd: dirA, action: 'push', name: 'v0.2.0', remote: 'fork' })
  assert.equal(tagPush.pushed, true)
  assert.ok(runA(['ls-remote', '--tags', 'fork']).includes('refs/tags/v0.2.0'), 'the tag landed on the remote')
  assert.equal((await failsA('tag', { cwd: dirA, action: 'push', name: 'no-such-tag', remote: 'fork' })).code, 'unknown-revision')
  assert.equal((await failsA('tag', { cwd: dirA, action: 'push', name: 'v0.2.0', remote: '--bad' })).code, 'bad-ref')

  // ---- push all up to here ---- (the remote stops at the chosen commit)
  const baseBefore = runA(['rev-parse', 'HEAD']).trim()
  await writeFile(join(dirA, 'p1.txt'), 'p1\n')
  await apiA('commit', { cwd: dirA, message: 'push one', paths: ['p1.txt'] })
  const pushOne = headA('%H')
  await writeFile(join(dirA, 'p2.txt'), 'p2\n')
  await apiA('commit', { cwd: dirA, message: 'push two', paths: ['p2.txt'] })
  const upToPreview = await apiA('push', { cwd: dirA, preview: true, to: pushOne })
  assert.equal(upToPreview.to, pushOne)
  assert.equal(upToPreview.remoteBranch, 'main')
  assert.deepEqual(upToPreview.commits.map(commit => commit.subject), ['push one'],
    'the preview lists only the commits up to the chosen one')
  assert.equal(upToPreview.rejected, false)
  const upToPush = await apiA('push', { cwd: dirA, to: pushOne })
  assert.equal(upToPush.setUpstream, false, 'the branch already tracked its remote')
  assert.equal(
    execFileSync('git', ['--git-dir', remoteDir, 'rev-parse', 'main'], { encoding: 'utf8' }).trim(),
    pushOne,
    'the remote branch stopped at the chosen commit',
  )
  assert.equal((await apiA('status', { cwd: dirA })).repo.ahead, 1, 'the later commit stays local')
  // The destination branch is the caller's choice, not only the upstream name.
  const releasePreview = await apiA('push', { cwd: dirA, preview: true, to: pushOne, branch: 'release' })
  assert.equal(releasePreview.remoteBranch, 'release', 'the preview honours the named target branch')
  assert.ok(releasePreview.remoteBranches.includes('main'), 'the dialog gets the remote branch list')
  const releasePush = await apiA('push', { cwd: dirA, to: pushOne, branch: 'release' })
  assert.equal(releasePush.setUpstream, false, 'pushing elsewhere leaves the tracked branch alone')
  assert.equal((await apiA('branches', { cwd: dirA })).upstream, 'fork/main')
  assert.equal(
    execFileSync('git', ['--git-dir', remoteDir, 'rev-parse', 'release'], { encoding: 'utf8' }).trim(),
    pushOne,
    'the chosen commit landed on the named remote branch',
  )
  const releaseAhead = await apiA('push', { cwd: dirA, preview: true, to: headA('%H'), branch: 'release' })
  assert.deepEqual(releaseAhead.commits.map(commit => commit.subject), ['push two'],
    'the preview compares against the chosen target branch, not the upstream')
  assert.equal((await failsA('push', { cwd: dirA, preview: true, to: pushOne, branch: '--bad' })).code, 'bad-ref')
  // The remote now holds later work than an older target: a plain push is refused.
  const stalePreview = await apiA('push', { cwd: dirA, preview: true, to: baseBefore })
  assert.equal(stalePreview.rejected, true, 'a non-fast-forward partial push is flagged')
  assert.equal((await failsA('push', { cwd: dirA, to: baseBefore })).code, 'push-failed')
  assert.equal((await failsA('push', { cwd: dirA, preview: true, to: 'no-such' })).code, 'unknown-revision')
  assert.equal((await failsA('push', { cwd: dirA, preview: true, to: 'sq2' })).code, 'not-on-branch',
    'only commits on the current branch can be pushed up to')
  // A first partial push on an untracked branch links its upstream afterwards.
  runA(['checkout', '-q', '-b', 'partial'])
  await writeFile(join(dirA, 'partial1.txt'), 'part 1\n')
  await apiA('commit', { cwd: dirA, message: 'partial one', paths: ['partial1.txt'] })
  const partialOne = headA('%H')
  await writeFile(join(dirA, 'partial2.txt'), 'part 2\n')
  await apiA('commit', { cwd: dirA, message: 'partial two', paths: ['partial2.txt'] })
  const partialPreview = await apiA('push', { cwd: dirA, preview: true, to: partialOne })
  assert.equal(partialPreview.firstPush, true)
  assert.equal(partialPreview.remoteBranch, 'partial')
  const partialPush = await apiA('push', { cwd: dirA, to: partialOne })
  assert.equal(partialPush.setUpstream, true, 'the first partial push creates the upstream')
  assert.equal((await apiA('branches', { cwd: dirA })).upstream, 'fork/partial')
  assert.equal(
    execFileSync('git', ['--git-dir', remoteDir, 'rev-parse', 'partial'], { encoding: 'utf8' }).trim(),
    partialOne,
  )
  // A plain push may name the destination branch; the local branch keeps its
  // name, and a first push links whatever name it created.
  runA(['checkout', '-q', '-b', 'renamed'])
  await writeFile(join(dirA, 'renamed.txt'), 'renamed\n')
  await apiA('commit', { cwd: dirA, message: 'renamed work', paths: ['renamed.txt'] })
  const renamedPreview = await apiA('push', { cwd: dirA, preview: true, branch: 'topic/renamed' })
  assert.equal(renamedPreview.remoteBranch, 'topic/renamed', 'the preview honours the named destination')
  assert.equal(renamedPreview.firstPush, true, 'and still reports that the branch has no upstream')
  assert.equal(renamedPreview.rejected, false, 'a name the remote does not hold yet is accepted')
  assert.equal(renamedPreview.createsBranch, true, 'and the dialog can say it will create that branch')
  const renamedPush = await apiA('push', { cwd: dirA, branch: 'topic/renamed' })
  assert.equal(renamedPush.setUpstream, true, 'the first push links the branch it created')
  assert.equal((await apiA('branches', { cwd: dirA })).upstream, 'fork/topic/renamed')
  const renamedHeads = execFileSync('git', ['ls-remote', '--heads', remoteDir], { encoding: 'utf8' })
  assert.ok(renamedHeads.includes('refs/heads/topic/renamed'), 'the chosen name landed on the remote')
  assert.ok(!renamedHeads.includes('refs/heads/renamed'), 'the local name was not created as well')
  const renamedAfter = await apiA('push', { cwd: dirA, preview: true, branch: 'topic/renamed' })
  assert.equal(renamedAfter.createsBranch, false, 'once the ref exists the preview no longer claims a create')
  // A later push under another name is a one-off: it lands there and leaves the
  // tracking reference alone.
  const oneOffPush = await apiA('push', { cwd: dirA, branch: 'topic/oneoff' })
  assert.equal(oneOffPush.setUpstream, false, 'a one-off destination is not tracked')
  assert.equal((await apiA('branches', { cwd: dirA })).upstream, 'fork/topic/renamed')
  assert.ok(execFileSync('git', ['ls-remote', '--heads', remoteDir], { encoding: 'utf8' })
    .includes('refs/heads/topic/oneoff'))
  // The branch's own name back is a plain push, not a rename.
  const echoedPush = await apiA('push', { cwd: dirA, preview: true, branch: 'renamed' })
  assert.equal(echoedPush.remoteBranch, 'renamed')
  assert.equal((await failsA('push', { cwd: dirA, preview: true, branch: '--bad' })).code, 'bad-ref')
  runA(['checkout', '-q', 'main'])
  // A remote row deletes the branch on the remote, and the tracking ref with it.
  runA(['branch', 'doomed', 'main'])
  runA(['push', '-q', 'fork', 'doomed'])
  assert.ok(runA(['branch', '-r']).includes('fork/doomed'))
  const doomedDelete = await apiA('branch', { cwd: dirA, action: 'delete', kind: 'remote', remote: 'fork', name: 'doomed' })
  assert.equal(doomedDelete.gone, undefined, 'a live branch really goes through the remote push')
  assert.ok(!runA(['ls-remote', '--heads', 'fork']).includes('refs/heads/doomed'), 'the remote branch is gone')
  assert.ok(!runA(['branch', '-r']).includes('fork/doomed'), 'the local tracking ref went away too')
  assert.ok(runA(['branch', '--list', 'doomed']).includes('doomed'), 'the local branch survives')
  // A stale tracking ref (the branch already left the remote) is pruned cleanly.
  runA(['update-ref', 'refs/remotes/fork/stale', 'HEAD'])
  assert.ok(runA(['branch', '-r']).includes('fork/stale'))
  const staleDelete = await apiA('branch', { cwd: dirA, action: 'delete', kind: 'remote', remote: 'fork', name: 'stale' })
  assert.equal(staleDelete.gone, true, 'an already-gone branch reports as pruned')
  assert.equal(staleDelete.status.repo.branch, 'main', 'and still answers with a fresh status')
  assert.ok(!runA(['branch', '-r']).includes('fork/stale'), 'the stale tracking ref is gone')
  assert.equal(
    (await apiA('branch', { cwd: dirA, action: 'delete', kind: 'remote', remote: 'fork', name: 'doomed' })).gone,
    true,
    'deleting it again is a clean no-op',
  )
  assert.equal((await failsA('branch', { cwd: dirA, action: 'delete', kind: 'remote', remote: '--bad', name: 'doomed' })).code, 'bad-ref')

  await rm(remoteDir, { recursive: true, force: true })
  runA(['remote', 'remove', 'fork'])

  await rm(dirA, { recursive: true, force: true })
  serverA.close()
}
console.log('SMOKE10 OK')

// Eleventh scenario: AI commit-message generation. The panel reads the model
// through the host `llm` service, which this plugin never imports, so the fake
// here is only the two methods the code calls: `stream` and `resolveModelInfo`.
{
  const dirG = await mkdtemp(join(tmpdir(), 'dshgc-generate-'))
  const runG = args => execFileSync('git', args, { cwd: dirG, encoding: 'utf8' })
  runG(['init', '-q', '-b', 'main'])
  runG(['config', 'user.email', 'test@example.com'])
  runG(['config', 'user.name', 'Test'])
  await writeFile(join(dirG, 'svc.js'), 'export const load = () => 1\n')
  runG(['add', '-A'])
  runG(['commit', '-qm', 'init'])
  await writeFile(join(dirG, 'svc.js'), 'export const load = () => 2\n')

  let llm = null
  let captured = null
  const gCtx = {
    effect: (fn, label) => { const dispose = fn(); disposers.push([label, dispose]) },
    on: () => () => {},
    inject: () => {},
    logger: { warn: () => {} },
    get: name => (name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm' }) } : undefined),
    webServer: { register: (registered) => { route = registered; return () => {} } },
  }
  apply(gCtx, { agentCommit: 'forbid' })
  const serverG = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => serverG.listen(0, '127.0.0.1', resolve))
  const originG = `http://127.0.0.1:${String(serverG.address().port)}`
  /**
   * Call one method and hand back whichever envelope arrived.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<{ status: number, body: object }>} response.
   */
  const askG = async (method, payload) => {
    const response = await fetch(`${originG}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    return { status: response.status, body: await response.json() }
  }
  /**
   * Build an `llm` service whose stream yields the given chunks.
   * @param {Array<object>} chunks - chunks handed back in order.
   * @returns {object} a fake service.
   */
  const streaming = chunks => ({
    stream(options) {
      captured = options
      return (async function* generate() { for (const chunk of chunks) yield chunk })()
    },
  })

  const noLlm = await askG('generate', { cwd: dirG })
  assert.deepEqual([noLlm.status, noLlm.body.error.code], [503, 'llm-unavailable'],
    'a deployment without an LLM layer says so plainly')

  llm = streaming([
    { type: 'text-delta', index: 0, text: '```' },
    { type: 'text-delta', index: 0, text: '\nfeat: load returns two\n' },
    { type: 'text-delta', index: 0, text: '```' },
  ])
  const ok = await askG('generate', { cwd: dirG, language: 'zh' })
  console.log('generate ->', JSON.stringify(ok.body.data))
  assert.equal(ok.status, 200)
  assert.equal(ok.body.data.message, 'feat: load returns two', 'fences are stripped')
  assert.equal(ok.body.data.model, 'p/m')
  assert.match(captured.system, /Conventional Commits/, 'the prompt asks for a conventional subject')
  assert.ok(captured.messages[0].content[0].text.includes('+export const load = () => 2'), 'the diff reaches the model')
  assert.ok(captured.messages[0].content[0].text.includes('svc.js'), 'and so does the file list')
  assert.equal(captured.messages[0].source.kind, 'plugin', 'the message is marked as the plugin\'s own')
  assert.equal(captured.maxTokens, 512)
  assert.equal(captured.reasoningEffort, undefined, 'a model with no ladder gets no effort')

  // A model that advertises a ladder is asked for its cheapest setting: one
  // subject line should not spend the output budget on thinking.
  llm = {
    ...streaming([{ type: 'text-delta', index: 0, text: '"fix: quoted answer"' }, { type: 'finish', reason: { kind: 'stop' } }]),
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high' }, { id: 'low' }, { id: 'off' }] } }),
  }
  const cheapest = await askG('generate', { cwd: dirG })
  assert.equal(captured.reasoningEffort, 'off', 'the lowest effort on the ladder is requested')
  assert.equal(cheapest.body.data.message, 'fix: quoted answer', 'outer quotes come off too')

  llm = streaming([{ type: 'text-delta', index: 0, text: 'feat: never finished' }, { type: 'finish', reason: { kind: 'error' } }])
  const broken = await askG('generate', { cwd: dirG })
  assert.deepEqual([broken.status, broken.body.error.code], [502, 'generate-failed'],
    'a failed stream is reported, not swallowed, because llm.stream does not throw')

  llm = streaming([{ type: 'finish', reason: { kind: 'max-tokens' } }])
  const empty = await askG('generate', { cwd: dirG })
  assert.equal(empty.body.error.code, 'generate-failed')
  assert.match(empty.body.error.message, /budget on thinking/, 'and says the model thought itself dry')

  // Nothing selected that git still reports: the stale path is skipped and the
  // call has nothing to describe.
  const nothing = await askG('generate', { cwd: dirG, paths: ['gone.js'] })
  assert.deepEqual([nothing.status, nothing.body.error.code], [400, 'nothing-to-describe'])

  // An adapter that throws instead of yielding a terminal chunk is still a
  // clean error, and the abort signal the host sets must reach the stream.
  llm = {
    stream(options) {
      captured = options
      return (async function* fail() { throw new Error('connection reset by peer') })()
    },
  }
  const thrown = await askG('generate', { cwd: dirG })
  assert.deepEqual([thrown.status, thrown.body.error.code], [502, 'generate-failed'])
  assert.match(thrown.body.error.message, /connection reset/, 'the adapter reason survives the hop')
  assert.ok(captured.signal instanceof AbortSignal, 'the host gives the stream a cancel signal')

  // Once the change set is committed there is nothing left to describe.
  runG(['status', '--porcelain'])
  await rm(dirG, { recursive: true, force: true })
  serverG.close()
}
console.log('SMOKE11 OK')

// Twelfth scenario: hunk-level partial commit. The panel ticks one block out of
// a two-block file; the host must land only that block in the commit, leave the
// other change in the working tree, and never disturb the user's own index.
{
  const dirH = await mkdtemp(join(tmpdir(), 'dshgc-hunks-'))
  const runH = args => execFileSync('git', args, { cwd: dirH, encoding: 'utf8' })
  runH(['init', '-q', '-b', 'main'])
  runH(['config', 'user.email', 'test@example.com'])
  runH(['config', 'user.name', 'Test'])
  const baseLines = []
  for (let index = 1; index <= 12; index += 1) baseLines.push(`line ${String(index)}`)
  await writeFile(join(dirH, 'wide.txt'), `${baseLines.join('\n')}\n`)
  await writeFile(join(dirH, 'ren.txt'), 'rename me\n')
  runH(['add', '-A'])
  runH(['commit', '-qm', 'init'])

  const ctxH = {
    effect: (fn, label) => { const dispose = fn(); disposers.push([label, dispose]) },
    on: () => () => {},
    inject: () => {},
    logger: { warn: () => {} },
    webServer: { register: (registered) => { route = registered; return () => {} } },
  }
  apply(ctxH, { agentCommit: 'forbid' })
  const serverH = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => serverH.listen(0, '127.0.0.1', resolve))
  const originH = `http://127.0.0.1:${String(serverH.address().port)}`
  /**
   * Call one method and hand back whichever envelope arrived.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<{ status: number, body: object }>} response.
   */
  const askH = async (method, payload) => {
    const response = await fetch(`${originH}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    return { status: response.status, body: await response.json() }
  }

  // Two edits far apart read as two selectable blocks; the second line and the
  // eleventh are each their own `-U0` hunk.
  const edited = [...baseLines]
  edited[1] = 'line TWO'
  edited[10] = 'line ELEVEN'
  await writeFile(join(dirH, 'wide.txt'), `${edited.join('\n')}\n`)

  // The user stages two things of their own that must survive a partial commit
  // untouched: a rename (path metadata) and a plain added file.
  runH(['mv', 'ren.txt', 'ren2.txt'])
  await writeFile(join(dirH, 'kept.txt'), 'staged\n')
  runH(['add', 'kept.txt'])

  const preview = await askH('preview', { cwd: dirH, path: 'wide.txt' })
  assert.equal(preview.status, 200)
  const blocks = preview.body.data.blocks
  assert.ok(Array.isArray(blocks) && blocks.length === 2, 'two runs far apart are two blocks')
  assert.deepEqual(blocks.map(block => block.id), [0, 1], 'blocks are numbered in file order')
  assert.equal(blocks[0].oldStart, 2, 'the first block starts at the edited second line')
  assert.ok(blocks[1].oldStart > blocks[0].oldStart, 'the second block sits lower down')

  // Every block unticked is not a whole-file commit: it is an empty one, refused.
  const none = await askH('commit', { cwd: dirH, message: 'nothing', paths: ['wide.txt'], hunks: [{ path: 'wide.txt', ids: [] }] })
  assert.deepEqual([none.status, none.body.error.code], [400, 'nothing-to-commit'], 'all unticked has nothing to land')

  // A block id past the end is stale, not a silent clamp.
  const overrun = await askH('commit', { cwd: dirH, message: 'ghost', paths: ['wide.txt'], hunks: [{ path: 'wide.txt', ids: [5] }] })
  assert.deepEqual([overrun.status, overrun.body.error.code], [400, 'stale-hunks'], 'an id the file no longer has is refused')

  // A rename cannot be cut by line: it commits whole or not at all.
  const renamed = await askH('commit', { cwd: dirH, message: 'cut a rename', paths: ['ren2.txt'], hunks: [{ path: 'ren2.txt', ids: [0] }] })
  assert.deepEqual([renamed.status, renamed.body.error.code], [400, 'stale-hunks'], 'a staged rename is not blockable')

  // Now commit only the top block of wide.txt.
  const partial = await askH('commit', { cwd: dirH, message: 'top only', paths: ['wide.txt'], hunks: [{ path: 'wide.txt', ids: [0] }] })
  assert.equal(partial.status, 200, JSON.stringify(partial.body))
  assert.deepEqual(partial.body.data.commit.files, ['wide.txt'], 'only the cut file went into the commit')

  const committedBlob = runH(['show', 'HEAD:wide.txt'])
  assert.ok(committedBlob.includes('line TWO'), 'the selected block is in the commit')
  assert.ok(!committedBlob.includes('line ELEVEN'), 'the unticked block stayed out of the commit')
  assert.ok(committedBlob.includes('line 12'), 'untouched lines carry through')

  // The user's own staged state is untouched: neither leaked into the commit...
  const treeFiles = runH(['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')
  assert.ok(!treeFiles.includes('kept.txt'), 'the staged add was not dragged into the partial commit')
  assert.ok(!treeFiles.includes('ren2.txt'), 'nor was the staged rename')
  assert.ok(treeFiles.includes('ren.txt'), 'the pre-rename path still sits in history unchanged')
  // ...and it is still sitting in the real index exactly as the user left it.
  const stagedNow = runH(['diff', '--cached', '--name-only']).split('\n')
  assert.ok(stagedNow.includes('kept.txt'), 'the real index still holds the user\'s staged add')
  assert.ok(stagedNow.includes('ren2.txt'), 'and still holds their staged rename')

  // The partial commit moved HEAD, so the index entry for the file it touched
  // must follow: only the unticked block is left, and it is unstaged.
  const wideStatus = runH(['status', '--porcelain', '--', 'wide.txt']).trim()
  assert.equal(wideStatus, 'M wide.txt', 'the real index follows the partial commit instead of showing a phantom staged blob')

  // The working file keeps both edits; the unticked one is still uncommitted.
  const workContent = await readFile(join(dirH, 'wide.txt'), 'utf8')
  assert.ok(workContent.includes('line TWO') && workContent.includes('line ELEVEN'), 'the working tree is never rewritten')
  // Against the new HEAD only the unticked block is still pending; the ticked
  // one is already committed, so it no longer shows in the diff.
  const afterDiff = runH(['diff', 'HEAD', '--', 'wide.txt'])
  assert.ok(afterDiff.includes('+line ELEVEN'), 'the unticked block is still an open change')
  assert.ok(!afterDiff.includes('+line TWO'), 'the committed block is no longer pending')

  // Amending is a whole-commit rewrite; combining it with a block cut is refused.
  const amendCut = await askH('commit', { cwd: dirH, message: 'amend cut', paths: ['wide.txt'], amend: true, hunks: [{ path: 'wide.txt', ids: [1] }] })
  assert.deepEqual([amendCut.status, amendCut.body.error.code], [400, 'hunks-amend'], 'a partial commit cannot amend')

  await rm(dirH, { recursive: true, force: true })
  serverH.close()
}
console.log('SMOKE12 OK')

// Thirteenth scenario: AI split plan. The host reads the change set, asks the
// model for a grouping, and validates the answer against what it actually sent.
// File mode, hunk mode, unusable JSON, omitted units and an over-budget diff
// each have to end in a plan the dialog can safely show.
{
  const dirS = await mkdtemp(join(tmpdir(), 'dshgc-split-'))
  const runS = args => execFileSync('git', args, { cwd: dirS, encoding: 'utf8' })
  runS(['init', '-q', '-b', 'main'])
  runS(['config', 'user.email', 'test@example.com'])
  runS(['config', 'user.name', 'Test'])
  const baseLines = []
  for (let index = 1; index <= 12; index += 1) baseLines.push(`line ${String(index)}`)
  await writeFile(join(dirS, 'wide.txt'), `${baseLines.join('\n')}\n`)
  await writeFile(join(dirS, 'readme.md'), 'hello\n')
  runS(['add', '-A'])
  runS(['commit', '-qm', 'init'])
  const editedLines = [...baseLines]
  editedLines[1] = 'line TWO'
  editedLines[10] = 'line ELEVEN'
  await writeFile(join(dirS, 'wide.txt'), `${editedLines.join('\n')}\n`)
  await writeFile(join(dirS, 'readme.md'), 'hello world\n')
  await writeFile(join(dirS, 'new.txt'), 'brand new\n')

  let llm = null
  let captured = null
  const ctxS = {
    effect: (fn, label) => { const dispose = fn(); disposers.push([label, dispose]) },
    on: () => () => {},
    inject: () => {},
    logger: { warn: () => {} },
    get: name => (name === 'llm' ? llm : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm' }) } : undefined),
    webServer: { register: (registered) => { route = registered; return () => {} } },
  }
  apply(ctxS, { agentCommit: 'forbid' })
  const serverS = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => serverS.listen(0, '127.0.0.1', resolve))
  const originS = `http://127.0.0.1:${String(serverS.address().port)}`
  /**
   * Call one method and hand back whichever envelope arrived.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<{ status: number, body: object }>} response.
   */
  const askS = async (method, payload) => {
    const response = await fetch(`${originS}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    return { status: response.status, body: await response.json() }
  }
  /**
   * Answer the next plan call with one literal piece of text.
   * @param {string} text - the model's whole answer.
   * @returns {object} a fake llm service.
   */
  const answering = text => ({
    stream(options) {
      captured = options
      return (async function* generate() { yield { type: 'text-delta', index: 0, text } })()
    },
  })

  const noLlm = await askS('split-plan', { cwd: dirS })
  assert.deepEqual([noLlm.status, noLlm.body.error.code], [503, 'llm-unavailable'],
    'a deployment without an LLM layer refuses the split cleanly')

  // Hunk mode: two far-apart edits are two assignable blocks.
  llm = answering(JSON.stringify({
    batches: [
      { title: 'top', message: 'feat: change the second line', reason: 'feature work', hunks: [{ path: 'wide.txt', ids: [0] }] },
      { title: 'bottom', message: 'fix: change the eleventh line', reason: 'bug fix', hunks: [{ path: 'wide.txt', ids: [1] }] },
      { title: 'docs', message: 'docs: update readme and add a file', files: ['readme.md', 'new.txt'] },
    ],
  }))
  const hunkPlan = await askS('split-plan', { cwd: dirS, granularity: 'hunk', language: 'en' })
  console.log('split plan (hunk) ->', JSON.stringify(hunkPlan.body.data.batches))
  assert.equal(hunkPlan.status, 200, JSON.stringify(hunkPlan.body))
  const plan = hunkPlan.body.data
  assert.equal(plan.granularity, 'hunk')
  assert.equal(plan.model, 'p/m')
  assert.equal(plan.batches.length, 3)
  assert.deepEqual(plan.batches[0].hunks[0].ids, [0])
  const wide = plan.files.find(file => file.path === 'wide.txt')
  assert.equal(wide.blocks.length, 2, 'two runs far apart are two blocks')
  assert.ok(wide.additions > 0 && wide.deletions > 0, 'the plan carries the file line counts the dialog shows')
  assert.equal(plan.batches[0].hunks[0].keys[0], wide.blocks[0].key, 'the plan carries the block key')
  assert.deepEqual(plan.unassigned, { files: [], hunks: [] }, 'every unit was assigned')
  assert.equal(plan.budget.truncated, false)
  assert.match(captured.messages[0].content[0].text, /\[block 0\]/, 'hunk headers carry their block id')
  assert.match(captured.messages[0].content[0].text, /\[block 1\]/)
  assert.match(captured.system, /hunk/i, 'the prompt states the requested granularity')

  // File mode: a model that answers with hunks is bent back to whole files.
  llm = answering(JSON.stringify({
    batches: [{ title: 'wide', message: 'feat: change wide', hunks: [{ path: 'wide.txt', ids: [0] }] }],
  }))
  const filePlan = await askS('split-plan', { cwd: dirS, granularity: 'file' })
  assert.equal(filePlan.status, 200, JSON.stringify(filePlan.body))
  assert.deepEqual(filePlan.body.data.batches[0].files, ['wide.txt'], 'file mode commits the whole file')
  assert.deepEqual(filePlan.body.data.batches[0].hunks, [])
  assert.equal(filePlan.body.data.files.find(file => file.path === 'wide.txt').blocks.length, 0,
    'file mode does not surface blocks')

  // A model that answers with prose degrades to one batch holding everything.
  llm = answering('I cannot split this change set.')
  const fallback = await askS('split-plan', { cwd: dirS, granularity: 'hunk', language: 'zh' })
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body))
  assert.equal(fallback.body.data.batches.length, 1, 'an unusable answer is one batch')
  assert.equal(fallback.body.data.batches[0].title, '全部改动')
  assert.deepEqual(fallback.body.data.batches[0].files.slice().sort(), ['new.txt', 'readme.md', 'wide.txt'],
    'the fallback batch holds the whole change set')
  assert.ok(fallback.body.data.warnings.some(warning => /usable plan/.test(warning)), 'and says why')

  // A unit the model leaves out is reported instead of silently dropped.
  llm = answering(JSON.stringify({
    batches: [{ title: 'docs', message: 'docs: readme only', files: ['readme.md'] }],
  }))
  const partial = await askS('split-plan', { cwd: dirS, granularity: 'hunk' })
  assert.equal(partial.status, 200, JSON.stringify(partial.body))
  assert.deepEqual(partial.body.data.unassigned.files, ['new.txt'], 'untouched files are listed as unassigned')
  assert.deepEqual(partial.body.data.unassigned.hunks[0].ids, [0, 1], 'and so are the blocks nobody took')

  await rm(dirS, { recursive: true, force: true })
  serverS.close()

  // A large change set is cut down to the configured analysis budget, with the
  // head slice and the omission both visible in the prompt and the response.
  const dirT = await mkdtemp(join(tmpdir(), 'dshgc-split-big-'))
  const runT = args => execFileSync('git', args, { cwd: dirT, encoding: 'utf8' })
  runT(['init', '-q', '-b', 'main'])
  runT(['config', 'user.email', 'test@example.com'])
  runT(['config', 'user.name', 'Test'])
  const bigLines = []
  for (let index = 1; index <= 600; index += 1) bigLines.push(`row ${String(index)} original text`)
  await writeFile(join(dirT, 'big.txt'), `${bigLines.join('\n')}\n`)
  runT(['add', '-A'])
  runT(['commit', '-qm', 'init'])
  await writeFile(join(dirT, 'big.txt'), `${bigLines.map((_, index) => `row ${String(index + 1)} changed with more text`).join('\n')}\n`)

  let bigCaptured = null
  const bigCtx = {
    effect: (fn, label) => { const dispose = fn(); disposers.push([label, dispose]) },
    on: () => () => {},
    inject: () => {},
    logger: { warn: () => {} },
    get: name => (name === 'llm' ? {
      stream(options) {
        bigCaptured = options
        return (async function* generate() {
          yield { type: 'text-delta', index: 0, text: JSON.stringify({ batches: [{ message: 'chore: big file', files: ['big.txt'] }] }) }
        })()
      },
    } : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm' }) } : undefined),
    webServer: { register: (registered) => { route = registered; return () => {} } },
  }
  apply(bigCtx, { agentCommit: 'forbid', splitBudgetChars: 4000 })
  const serverT = createServer((req, res) => { void route.handler(req, res) })
  await new Promise(resolve => serverT.listen(0, '127.0.0.1', resolve))
  const originT = `http://127.0.0.1:${String(serverT.address().port)}`
  const responseT = await fetch(`${originT}/dsh-git-commit/api/split-plan`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: dirT }),
  })
  const bigPlan = await responseT.json()
  assert.equal(responseT.status, 200, JSON.stringify(bigPlan))
  assert.equal(bigPlan.data.budget.chars, 4000)
  assert.equal(bigPlan.data.budget.truncated, true, 'the budget cut the diff')
  assert.ok(bigPlan.data.budget.used <= 4000, 'the sent diff stays inside the budget')
  const promptText = bigCaptured.messages[0].content[0].text
  assert.match(promptText, /\(first \d+ of \d+ characters\)/, 'a head slice stands in for the whole diff')
  assert.match(promptText, /\.\.\.\(diff truncated\)/)
  assert.ok(promptText.length < 12_000, 'the prompt stays bounded')
  assert.ok(bigPlan.data.warnings.some(warning => /analysis budget/.test(warning)), 'the response says it truncated')

  await rm(dirT, { recursive: true, force: true })
  serverT.close()
}
console.log('SMOKE13 OK')

// Fourteenth scenario: serial split execution. Confirmed batches run one after
// another against fresh status; a stale batch stops the run, and a hunk batch
// finds its blocks again after earlier commits moved `HEAD`.
{
  const dirU = await mkdtemp(join(tmpdir(), 'dshgc-run-'))
  const runU = args => execFileSync('git', args, { cwd: dirU, encoding: 'utf8' })
  runU(['init', '-q', '-b', 'main'])
  runU(['config', 'user.email', 'test@example.com'])
  runU(['config', 'user.name', 'Test'])
  await writeFile(join(dirU, 'a.txt'), 'one\n')
  await writeFile(join(dirU, 'b.txt'), 'bee\n')
  runU(['add', '-A'])
  runU(['commit', '-qm', 'init'])
  await writeFile(join(dirU, 'a.txt'), 'one changed\n')
  await writeFile(join(dirU, 'b.txt'), 'bee changed\n')
  await writeFile(join(dirU, 'kept.txt'), 'staged and must stay that way\n')
  runU(['add', 'kept.txt'])

  const ctxU = {
    effect: (fn, label) => { const dispose = fn(); disposers.push([label, dispose]) },
    on: () => () => {},
    inject: () => {},
    logger: { warn: () => {} },
    webServer: { register: (registered) => { route = registered; return () => {} } },
  }
  apply(ctxU, { agentCommit: 'forbid' })
  const routeU = route
  const serverU = createServer((req, res) => { void routeU.handler(req, res) })
  await new Promise(resolve => serverU.listen(0, '127.0.0.1', resolve))
  const originU = `http://127.0.0.1:${String(serverU.address().port)}`
  /**
   * Call one method and hand back whichever envelope arrived.
   * @param {string} method - route suffix.
   * @param {object} payload - JSON body.
   * @returns {Promise<{ status: number, body: object }>} response.
   */
  const askU = async (method, payload) => {
    const response = await fetch(`${originU}/dsh-git-commit/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    return { status: response.status, body: await response.json() }
  }

  // A stale batch in the middle stops the run; the batch after it never runs,
  // and the user's own staged file is never dragged into either commit.
  const stopped = await askU('split-commit', {
    cwd: dirU,
    batches: [
      { message: 'feat: first file', files: ['a.txt'] },
      { message: 'feat: ghost file', files: ['ghost.txt'] },
      { message: 'feat: second file', files: ['b.txt'] },
    ],
  })
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body))
  assert.equal(stopped.body.data.commits.length, 1, 'only the first batch committed')
  assert.equal(stopped.body.data.stopped.index, 1)
  assert.equal(stopped.body.data.stopped.code, 'state-changed', 'a vanished path stops the run')
  assert.equal(stopped.body.data.remaining.length, 2, 'the failed batch and everything after it remain')
  assert.equal(runU(['show', 'HEAD:a.txt']).trim(), 'one changed')
  assert.ok(runU(['status', '--porcelain']).includes(' M b.txt'), 'the later batch did not run')
  assert.ok(runU(['diff', '--cached', '--name-only']).includes('kept.txt'), 'the staged file is still staged')
  assert.ok(!runU(['ls-tree', '-r', '--name-only', 'HEAD']).includes('kept.txt'), 'and was not committed')

  const resumed = await askU('split-commit', {
    cwd: dirU,
    batches: [{ message: 'feat: second file', files: ['b.txt'] }],
  })
  assert.equal(resumed.body.data.commits.length, 1, 'the remaining batch can be run on its own')
  assert.equal(resumed.body.data.stopped, null)
  assert.equal(runU(['show', 'HEAD:b.txt']).trim(), 'bee changed')
  assert.ok(!runU(['ls-tree', '-r', '--name-only', 'HEAD']).includes('kept.txt'), 'the pre-staged add never leaks in')
  assert.ok(runU(['diff', '--cached', '--name-only']).includes('kept.txt'), 'and stays in the real index')

  // Hunk batches: the second batch must find its block after the first commit
  // changed `HEAD`, and the block keys are what make that possible.
  await writeFile(join(dirU, 'wide.txt'), `${Array.from({ length: 12 }, (_, index) => `line ${String(index + 1)}`).join('\n')}\n`)
  runU(['add', 'wide.txt'])
  // Only wide.txt: kept.txt is still staged from the earlier scenario and must
  // not ride along just because this commit has to be set up.
  runU(['commit', '-qm', 'add wide', '--', 'wide.txt'])
  const wideBase = Array.from({ length: 12 }, (_, index) => `line ${String(index + 1)}`)
  const wideEdited = [...wideBase]
  // The first block grows by two lines, so committing it shifts every later
  // `@@` header: the second block's key must not depend on those line numbers.
  wideEdited.splice(1, 1, 'line TWO', 'extra A', 'extra B')
  wideEdited[12] = 'line ELEVEN'
  await writeFile(join(dirU, 'wide.txt'), `${wideEdited.join('\n')}\n`)
  let routePlan = null
  const planCtx = {
    effect: (fn, label) => { const dispose = fn(); disposers.push([label, dispose]) },
    on: () => () => {},
    inject: () => {},
    logger: { warn: () => {} },
    get: name => (name === 'llm' ? {
      stream() {
        return (async function* generate() {
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              batches: [
                { title: 'top', message: 'feat: top block', hunks: [{ path: 'wide.txt', ids: [0] }] },
                { title: 'bottom', message: 'fix: bottom block', hunks: [{ path: 'wide.txt', ids: [1] }] },
              ],
            }),
          }
        })()
      },
    } : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm' }) } : undefined),
    webServer: { register: (registered) => { routePlan = registered; return () => {} } },
  }
  apply(planCtx, { agentCommit: 'forbid' })
  const serverPlan = createServer((req, res) => { void routePlan.handler(req, res) })
  await new Promise(resolve => serverPlan.listen(0, '127.0.0.1', resolve))
  const originPlan = `http://127.0.0.1:${String(serverPlan.address().port)}`
  const planResponse = await fetch(`${originPlan}/dsh-git-commit/api/split-plan`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: dirU, granularity: 'hunk' }),
  })
  const hunkPlan = await planResponse.json()
  assert.equal(planResponse.status, 200, JSON.stringify(hunkPlan))
  assert.equal(hunkPlan.data.batches.length, 2)
  serverPlan.close()

  const staleKey = await askU('split-commit', {
    cwd: dirU,
    batches: [{ message: 'feat: stale', hunks: [{ path: 'wide.txt', ids: [0], keys: ['000000000000'] }] }],
  })
  assert.equal(staleKey.body.data.commits.length, 0)
  assert.equal(staleKey.body.data.stopped.code, 'state-changed', 'a block that no longer matches stops before committing')

  const ranHunks = await askU('split-commit', { cwd: dirU, batches: hunkPlan.data.batches })
  console.log('split run (hunks) ->', JSON.stringify(ranHunks.body.data.commits))
  assert.equal(ranHunks.status, 200, JSON.stringify(ranHunks.body))
  assert.equal(ranHunks.body.data.commits.length, 2, 'both hunk batches committed')
  assert.equal(ranHunks.body.data.stopped, null)
  const firstCommit = runU(['show', 'HEAD~1:wide.txt'])
  assert.ok(firstCommit.includes('line TWO') && !firstCommit.includes('line ELEVEN'),
    'the first batch landed only its own block')
  const lastCommit = runU(['show', 'HEAD:wide.txt'])
  assert.ok(lastCommit.includes('line TWO') && lastCommit.includes('line ELEVEN'),
    'the second batch found its block after HEAD moved')
  assert.equal(runU(['status', '--porcelain', '--', 'wide.txt']).trim(), '', 'nothing of wide.txt is left pending')

  await rm(dirU, { recursive: true, force: true })
  serverU.close()
}
console.log('SMOKE14 OK')
