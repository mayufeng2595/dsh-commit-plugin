# dsh-commit-plugin

[中文说明](README.md)

A DeepSeek Harness bundle that adds an IDEA-style **提交 / Commit** view to the tab row above
the conversation: every uncommitted file of the Session's own repository, a per-file line-by-line
diff, checkbox selection, and a commit box that commits only what you checked. The tab is
session-scoped — each Session shows its own repository, so there is no project picker on every
open.

The tab appears only when the Session's workspace contains at least one git repository: on first
use the Host scans the workspace directory (breadth-first, bounded: depth ≤ 4, ~800 directories,
up to 60 projects, dependency and build folders skipped), caches the answer per workspace for a
minute, and hides the tab whenever a finished scan found nothing. The footer's **项目 / Project**
selector lists exactly those repositories, so every independent sub-project inside one workspace
directory is there and commits on its own.

It also exposes an optional `git_commit` agent tool. The agent's permission is deployment
configuration: `forbid`, `confirm` (default), or `allow`.

The panel is laid out like the IDE commit view: the header carries **项目 / Project**, the branch pill and the change count, with **commit history**, **panel settings** (a cog) and refresh on the right; the toolbar offers rollback, show diff, group by directory and expand/collapse, plus direct **update / push / remotes** entries, and swaps to the IDE log filters (search, branch, user, date, path) plus refresh history when history is open. The footer offers **提交 / Commit** and **提交并推送 / Commit and Push** (the push runs only after a successful commit and creates the upstream the first time there is none). Files split into **更改 / Changes** and **未进行版本管理的文件 / Unversioned Files**, and a directory whose only child is another directory collapses into one `src/client` row. The branch pill drops the IDE's branch popup: a search box, a row of commands, **本地 / 远程 / 标签** groups, and a second-level menu per row: local branches offer checkout, new branch, merge, rebase, compare, update, push, tracking, rename and delete; remote branches offer checkout, compare, merge, tracking and delete; tags offer checkout, compare, push to a remote and delete. Deleting a remote branch removes it on the remote and drops the local tracking ref; deleting a tag removes only the local tag. The remote group nests under foldable per-remote folders (e.g. `origin`), and symbolic pointers like `origin/HEAD` are not listed.

The panel in practice — the file list and the two-pane diff:

![The commit panel: file list and two-pane diff](docs/commit-diff.jpg)

## Use

1. Open any Session whose workspace is a Git repository, then open the **提交** tab. To move it to
   the right sidebar — where the start page's **提交** capsule opens it — pick 右侧边栏 under
   面板位置 on the plugin's card (侧边栏 **插件** → **已安装** → **Git 提交**). It takes effect
   immediately, with no restart and no config edit.
2. The tab reads the bound Session's working directory automatically; use the **项目** selector only
   to point this tab at another repository in the workspace.
3. Click a file row to expand its diff against `HEAD` (or open it in the external seat chosen by
   **File diff location**, item 8); untracked files show an all-added diff. The
   two panes are aligned row by row, a changed row marks the words that moved on top of the line
   tint, and the divider the two versions share draws a connector over every changed block, so
   scanning down the middle finds the edits.
4. The 当前版本 pane is editable in place: click into it and type. There is no edit mode to enter or
   leave, the diff colours, line numbers and alignment stay put, and the text is written back to
   the working tree shortly after you stop typing.
5. Check the files to commit, write a message, and press **提交选中文件** (or ⌘/Ctrl + Enter).
   Unchecked changes stay in the working tree.
6. A folder that is not a Git repository shows **没有未提交的改动** with an IDE-style **创建 Git
   仓库** button: it runs `git init -b main`, writes a starter `.gitignore` (never overwriting an
   existing file), and immediately shows the new repository's uncommitted files.
7. **回滚** discards the checked files' uncommitted changes — tracked files are restored from
   `HEAD`, staged-but-uncommitted additions are removed, and untracked files are deleted. It asks
   for confirmation first; this cannot be undone.
8. The gear popover toggles auto-refresh, whether a freshly opened project starts fully checked, and how **更新项目** pulls (merge, rebase, or fast-forward only). **Panel location** moves the panel between the tab above the conversation and the right sidebar, synced live with the plugin-page card and applied immediately. **File diff location** decides where the diff opens: **Inline** is the panel's own two-pane preview; **Sidebar** (the default) opens it as a "File Diff" tab in DSH's right sidebar; **Float** floats it into a draggable, resizable window that opens centred at about 72% of the viewport and keeps the size you drag it to. The comparison area's top-right three-way icon switch is synced with this setting and switches it in one click; in a float it sits beside the header's close (X) button, and when the panel itself is in the sidebar the diff tab shares its pane. With an external location the file list owns the whole panel and a **double click** on a file row opens the comparison there (in the working-tree list a single click only marks the row and opens nothing); in history, clicking a commit keeps its message and changed files in the panel's right column, and double-clicking a file there opens the external comparison. Enter or Space on a focused row opens it straight away. Editing and autosave work as inline, and a successful commit closes the external diff. On a DSH build without a right sidebar the external options are disabled and the diff stays inline. The setting lives in the browser and applies immediately.
9. Everything in the branch popup runs git directly and reports its output in the notice bar:
   **更新项目** pulls with the chosen method, **抓取** fetches every remote, **推送** pushes the
   current branch and creates its upstream when it has none, **签出** switches branches, and a
   checkout with uncommitted work carries that work across with a stash and restores it. While a
   remote call is in flight a progress strip sits under the diff and its cancel button stops it:
   the Host kills the git process, the panel is usable again at once, and the notice reads
   "cancelled" rather than failed.
10. **与 {ref} 比较**, reached from a branch row's submenu, opens a dialog with the commits each
    side holds on its own and the file differences between the two branches.
11. **管理远程** opens the IDE's remote table: every remote's name and URL, an add row, and a remove
    button. **确定** applies the whole table as ordered `git remote` calls (removes, renames, URL
    changes, then adds), and a new remote is fetched once. A row with no name or no URL stops the save
    before git is called. Every http(s) row carries a key button: when the remote refuses an anonymous
    read the dialog does not claim success but opens a username + access token form, and the token goes
    to git's own credential helper.
12. When a merge, rebase, cherry-pick or revert stops on conflicts, the panel says so in a banner
    under the toolbar and offers **继续** / **中止**. A conflicted file's context menu also offers
    **Accept Yours** and **Accept Theirs**: the picked side is checked out whole and staged, and the
    file leaves the conflict list as an ordinary change; when that side deleted the file, accepting
    it stages the deletion. You can still edit the conflict markers by hand and commit as before —
    an unresolved conflict is still refused. Once a merge's conflicts are settled the commit is
    written as a merge commit; if accepting yours leaves the file identical to `HEAD` there is
    nothing to tick, so finish with the banner's **继续**. Abandoning a squash merge hands the
    squashed changes back to the working tree instead of dropping them.
13. The clock icon at the right end of the header opens the **commit history**: the left column lists commits (200 by default, **load more** appends 100 at a time) with a branch graph (lanes, dots, merge/fork connectors); clicking a commit shows its message, body and changed files (its header timestamp runs to the second, while the list rows stay date-only), and clicking a file shows that commit's read-only two-pane diff (panes labelled by the parent's and the commit's short hashes, **back to the commit** returns to the file list). The history toolbar is the IDE filter row — text-or-hash search, branch, user, date (today / last 7 / 30 days) and path — each growing an **×** to clear it while it holds a value. The branch filter reuses the branch popup (search, local/remote groups, foldable remote folders) and starts **unselected** (every branch); the picked row carries a ✓ and clicking it again clears it, while the user/date dropdowns' grey placeholder is the unselected state (= all). Entering history always resets the filters. History stays reachable with a clean working tree and reloads after a successful pull or merge. The commit detail and diff follow **File diff location** (with an external seat, double-click a file row to open its diff). A **path** filter also highlights the matching run of each path in the commit detail's file list: a commit usually touched more than one file, and the highlight names the one that pulled it into this list.
14. The commit detail's header and a **right-click** on any history row both carry the three operations
    IDEA's history menu offers (in the header they are glyph buttons, named by the hover tip): **cherry-pick onto this branch** and **revert this commit** run at once
    (a conflict lands in the banner from point 12), while **reset current branch…** asks for soft /
    mixed / hard first, and hard adds a second, cannot-be-undone confirmation (it discards untracked
    files too). The right-click menu is the wider IDEA shape: **copy revision number** (the full hash),
    **new branch…**, **new tag…** (an empty message makes a lightweight tag, a filled one an annotated
    tag), **cherry-pick onto this branch**, **revert this commit**, **push all up to here**, and
    **reset current branch…**. **Push all up to here** opens the same push dialog with a **target remote** and a
    **remote branch** field: it moves that remote branch only as far as the clicked commit and leaves
    later commits local. The menu opens at
    the pointer and closes on an outside click or Esc. On a detached HEAD only copy, new branch and
    new tag remain; the detail header keeps hiding the branch-moving operations.
15. **Push** no longer pushes straight away: the toolbar button and the branch popup both open a push
    dialog listing the commits about to leave, an editable **remote branch name** (the upstream name by
    default, the local name when there is no upstream), a target-remote dropdown (only when there is
    more than one remote), and a **force push (--force-with-lease)** switch. A name you type has to be
    confirmed by the Host — press Enter or leave the field — before the action button may run; until
    then it stays disabled. When the remote already holds that name with a different history, or has
    moved ahead, the dialog warns and keeps the button off until you tick force (which turns it
    danger-red), and a name the remote does not hold yet is announced as a new branch. A first push (no upstream yet) creates the upstream on the branch name it pushed;
    when the branch already tracks another name, pushing under a new name is a one-off that leaves the
    tracking link alone.
16. The branch submenu's **merge** now asks first, with a **squash merge** option: a squash commits
    nothing during the merge — the whole branch lands staged, and the panel commits it once with the
    message you write.
17. An **amend last commit** checkbox sits above the message box: ticked, the commit replaces the last
    one instead of adding to it, and only the checked files fold in. With nothing checked it rewrites
    the last commit's message alone and leaves every unchecked change in the working tree (a clean
    working tree can still amend); an empty message keeps the previous commit's own message. Anything
    staged on the command line but not checked here still joins the amend, exactly as plain
    `git commit --amend` would. If that commit was already pushed, finish through the push dialog with
    force ticked.
18. **Right-clicking a file row** opens the IDEA-shaped file menu: **copy file name**, **copy full
    path** (the absolute path on disk, ready to paste into a terminal), **rollback**, **delete**,
    **add to .gitignore** and **file history**. Which entries appear depends on the file's state:
    a conflicted file offers **Accept Yours** / **Accept Theirs** instead of rollback or delete;
    an untracked file offers no history, since
    it has none yet; a staged new file offers **both** delete and rollback, and there **rollback**
    means unstage — the file stays on disk and drops back to untracked, unlike the toolbar's bulk
    rollback, which removes it. Rollback, delete and the `.gitignore` edit each ask for confirmation
    first. **File history** filters the log to that one path, so only commits touching the file are
    listed, and opens its diff in the newest of them. The menu closes on an outside click, Esc, or a
    project switch.
19. Next to the message box there is a **history** button (a clock icon): the dropdown lists the
    commit messages most recently used in this project, newest first, deduplicated, up to 20, and
    clicking one fills it back into the box. History is stored in the browser per project, so like
    the draft it never leaks across projects; a message is only recorded once its commit succeeds.
20. Beside the message box there is also **AI generate commit message**: it reads the diff of the
    currently checked files, hands it to the host's default model to write one Conventional Commits
    subject, and drops the answer into the box, where you can still edit it. Clicking the button
    again while it is generating aborts, leaving an existing message untouched. No usable model, a
    model error, or a timeout each show a single reason line and manual typing stays available.
21. Open a file's in-panel diff and, when the working tree has **two or more separated changes** in
    that file, a column of checkboxes floats on the diff's right, one per change (one change block).
    **Untick** a few and the commit lands only the ticked changes; the unticked ones stay in the
    working tree for a later commit, while every other checked file still commits whole. The ticking
    only works in the in-panel diff: renamed, conflicted, oversized/truncated and single-block files
    are not offered a block split; and when **amend last commit** is ticked the block rail does not
    appear (a partial commit only adds a commit, never folds into the last one). The whole process
    only reads your repository and **never touches your real index or working tree**: a temporary
    index stages just the ticked blocks, and the commit is written from it. After the commit, only
    the index entries for the paths it touched follow the new `HEAD` (otherwise their old blobs would
    keep showing as staged); every other staged entry and every working-tree file stays as it was.
22. The branch popup's **Unstash…** opens the stash list: every `stash@{n}` with its message, source
    branch and time, as many entries as there are. Each row can **Apply** (restore the change and
    keep the stash), **Pop** (restore it and drop that entry), **Drop** (throw the entry away after a
    confirmation) or **View contents** (fold a read-only patch out under the row). The newest stash
    is no longer the only reachable one; the number used to restore is the one shown in the list,
    and the list re-reads itself after every action.
23. Beside the commit box, **Split with AI** hands the checked files (or every pending change when
    none are checked) to the host's default model and groups them into at most eight commits, one
    topic per commit. The dialog shows each batch's title, message and changes for review: messages
    are editable, a whole batch can be deleted, and each unit's picker moves that file or block into
    another batch or into **Unassigned**; unassigned changes are not committed. The granularity
    toggles between **By file** and **By change block**, re-analysing on a switch, and separated
    blocks of the same file can land in different batches. Confirming is the only way anything is
    written: **Commit N batches** runs them in order, and a batch that fails stops the run and says
    how many already landed, leaving **Continue**, **Skip this batch** and **Analyse again** as the
    ways forward. When the diff exceeds the analysis budget only its head is read, and the dialog
    says so.

The history view in practice — branch graph, log filters and a commit's diff:

![Commit history: branch graph, filters and commit diff](docs/commit-history.jpg)

The panel refreshes on open, on window focus, and every four seconds while it is visible. A file
written by the agent through `write`, `edit`, `apply_patch`, or `str_replace_editor` in the current
Session is marked **本会话修改**. The commit-message draft is kept per project across panel switches
and reloads.

Updating the plugin itself depends on which half changed. `client.js` is handed to the page on every
load, so reloading the DSH window is enough. `index.js` is read once when the Host process starts, so
a new operation added there stays invisible until DSH is restarted; the panel reports it as missing
instead of guessing.

## Configuration

**Where the panel sits is a GUI setting.** The plugin's card in the 插件 panel (侧边栏 **插件** →
**已安装** → **Git 提交**) carries a **Git 提交面板** section: a 面板位置 switch between 对话顶部
标签页 and 右侧边栏 (the panel's gear popover carries the same switch above **File diff location**,
synced live), and a **恢复插件配置** button that drops the override and falls back to the
`placement` default below. The switch writes into the active profile's patch
(`~/.dsh/profiles/<profile>/cordis.patch.yml`) as a `config` block on the `git-commit` row, so it
survives restarts, and every open window follows it live with no reload and no restart.

The default 对话顶部标签页 seat puts the panel in the Session's own tab row, so switching tabs moves
between the conversation and the commit view:

![The commit panel as a tab above the conversation](docs/panel-tab.png)

The 右侧边栏 seat gives the panel its own column beside the conversation, which is also where the
start page's **提交** capsule opens it:

![The commit panel in the right sidebar](docs/panel-sidebar.png)

Everything else is deployment configuration in `cordis.patch.yml`, which this bundle inserts with
`placement: tab` and `agentCommit: confirm`:

```yaml
- id: git-commit
  name: 'dsh-commit-plugin'
  config:
    placement: tab
    agentCommit: confirm
```

Override it from the profile's own `cordis.patch.yml` with a row of the same `id`; an override
replaces the complete `config`.

| Field | Default | Meaning |
|---|---|---|
| `placement` | `tab` | Deployment default for the panel's location: `tab` adds it to the tab row above the conversation, `sidebar` puts it in DSH's right sidebar, any other value keeps `tab`. The 面板位置 picked on the plugin's card overrides this row live; `sidebar` also needs a DSH build with a right sidebar. |
| `agentCommit` | `confirm` | `forbid` registers no `git_commit` tool; `confirm` routes every agent commit through DSH's approval prompt; `allow` commits directly. |
| `gitBinary` | `git` | Executable used for every git call. |
| `maxDiffChars` | `409600` | Largest diff returned to the panel; longer text is clipped with a truncation marker. |
| `splitGranularity` | `file` | Default granularity for Split with AI: `file` groups whole files, `hunk` groups change blocks; the dialog can switch and re-analyse. |
| `splitBudgetChars` | `24000` | Diff characters one split analysis may send to the model; over that it degrades to whole → head slice → name and numstat only. |
| `initBranch` | `main` | Branch name the create-repository action starts on. |
| `initScaffold` | `true` | Write the starter `.gitignore` when creating a repository; existing files are never overwritten. |

The agent tool commits the Session's current working directory: `paths` omitted means every
uncommitted change; the message is required and blank messages are rejected. It never pushes and
never runs `git add -A` outside the selected paths.

## Behavior details

- Git runs as an argv array (no shell string), from the repository root, with
  `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and `GIT_EDITOR=true`.
- The status list is `git status --porcelain=v2 -z --untracked-files=all --branch`; per-file line
  stats come from `git diff --numstat -z` for the index and the working tree.
- A commit stages the selected paths, then runs `git commit -F - -- <paths>`. Files already staged
  but not selected stay staged; a file with both staged and unstaged changes is tagged **部分暂存**
  and committed at its full working-tree state. An unresolved conflict is refused with
  `unresolved-conflict` instead of staging the conflict markers. While a merge is still open git
  rejects a commit that names paths (`cannot do a partial commit during a merge`), so the selected
  paths are staged and the commit runs without a pathspec, letting git write the merge commit.
- Changed runs are paired by similarity rather than by position: a deleted line and an added line
  become one modification only when they are close enough, and a paired row then gets a word-level
  diff over it. Both panes are 18px per row, so a scroll offset converts straight into a row number
  and the connector in the divider lines up with the rows it marks.
- The working-tree pane is one `contenteditable` body: a block per file line, with deleted-line and
  hunk rows kept as non-editable placeholders so the two columns stay aligned. Typing autosaves to
  the working tree ~800 ms after the last keystroke; switching file or project, and committing, flush
  first. A truncated preview (over 6000 rows) stays read-only.
- Dragging either divider writes one CSS variable inside a single `requestAnimationFrame` callback
  and skips React re-rendering, so thousands of rows or diff lines follow the cursor without
  stuttering.
- The HTTP surface is `POST /dsh-git-commit/api/<status|preview|diff|commit|generate|split-plan|split-commit|discover|init|read|
  write|rollback|unstage|resolve|gitignore|config|branches|fetch|pull|push|checkout|branch|tag|merge|cherryPick|revert|reset|rebase|compare|log|show|
  tracking|stash|remotes|remote|cancel>` on DSH's own web server, JSON-only. Every request passes DSH's
  admission check first: the route registers with `auth: 'required'`, so the host's web service
  authenticates it before dispatch, and the plugin additionally calls `ctx.connection`'s
  `requestRejection` (`admit` from 0.2.3 on). On top of that the plugin keeps its own same-origin
  fence, so a host check that is missing, throws, or answers outside its documented shape is a
  refusal rather than a pass. Branch and sync routes answer with a fresh `status`, so the panel needs
  no extra round trip.
- The `remote` route probes every new or retargeted URL with `git ls-remote --heads` and answers
  `needsAuth` when git reports a blocked prompt, naming the row that needs it. A credential is
  written with `git credential approve`, and the secret exists only in git's stdin: not in a
  response, not in a log line, not in the repository configuration. Only http(s) remotes take one;
  an ssh URL is rejected as a bad request.
- `unstage` runs `git restore --staged`, which drops a file back to unstaged and leaves its contents
  on disk; with nothing staged it answers `nothing-staged`, and a conflicted file answers
  `unresolved-conflict`. `resolve` takes a `path` and a `side` (`ours` / `theirs`): it runs
  `git checkout --ours/--theirs` and then `git add`, or `git rm` when the picked side has no blob
  because it deleted the file — the answer's `removed` says which path it took, and a path that is
  not in conflict answers `not-conflicted`. `gitignore` appends one path to the repository root's `.gitignore` (creating
  the file when there is none), never repeats a path already listed there, and escapes spaces, `*`
  and the other characters gitignore reserves.
- The history view: `log` answers 200 commits by default (`limit` 1–1000, `skip` pages, one extra row
  decides whether a next page exists); an omitted `ref` means `--all` (every branch), pass `HEAD` for the current branch
  only, and every row carries both the short `hash` and the full `fullHash`; `show` answers one commit's
  subject, body, parents and changed files (a merge is compared against its first parent, a root commit
  lists its whole tree as additions); `preview` with a `rev` answers that commit's own diff, marked
  `readOnly`, and the panel never writes it back to the working tree.
  A `path` limits the log to the commits that touched it, using git's own pathspec rules (one file or
  one whole directory); that is what the history path filter and a file row's **file history** both use,
  so no second route was added for it.
- The history operations: `cherryPick` / `revert` take a `hash` or `hashes` (applied in order) plus
  `action: 'continue' | 'abort'` for an operation stopped on conflicts; `reset` takes `mode`
  (soft/mixed/hard) and `rev`, a hard reset also removes untracked files and answers with the short
  hash HEAD landed on. All three ride the cancellable sync path. `tag` takes `action: 'create'`
  (`name`, `rev`, optional `message`), `action: 'push'` (`name`, `remote`) or `action: 'delete'`
  (`name`): no message runs `git tag`, a message runs `git tag -a -m`, push runs
  `git push <remote> refs/tags/<name>`, delete removes only the local tag, and duplicate or invalid
  names are left to git to refuse. `stash` with `action: 'list'` answers `{ stashes }` (`index`,
  `ref`, `branch`, `message`, `date`), `action: 'show'` with an `index` answers that stash's patch
  text, and `apply` / `pop` / `drop` use the same `index` to pick an entry (0 when omitted) instead
  of only the top of the stack. The list splits the branch and message out of the reflog subject; a
  stash made without a message shows git's own `WIP on <branch>` line. `branch` with `action: 'delete'`, `kind: 'remote'` and `remote` runs
  `git push <remote> --delete <branch>`, deleting the remote branch and its local tracking ref;
  when the remote branch is already gone, only the stale local tracking ref is removed and the call
  still succeeds. `commit` with `amend: true` runs
  `git commit --amend`; `paths` folds in only those files, an empty `paths` stages nothing and
  rewrites the message alone, an empty message keeps the last commit's message (`--no-edit`), and
  amending a repository without commits fails with `nothing-to-amend`.
  `preview` also returns the file's change **blocks** as split by `git diff -U0` (a `blocks` list:
  each block's line span and id), but only when the working tree holds more than one selectable
  block for that file, otherwise `null`. `commit` with `hunks` (shaped `[{ path, ids }]`) does a
  block-level partial commit: on a temporary index (a `GIT_INDEX_FILE` copy seeded by `read-tree
  HEAD`) it pastes in just the ticked blocks with `git apply --cached --unidiff-zero`, adds the
  remaining whole files as usual, then commits that temporary index with no pathspec, so the real
  index and working tree are untouched while the commit is built. After it lands, only the index
  entries for the paths it committed are re-pointed at the new `HEAD`; every other staged entry is
  left alone. Block ids follow the preview's `-U0` order and the host
  re-checks them before committing: a file edited in the meantime is refused with `stale-hunks`, an
  empty `ids` with no whole file fails with `nothing-to-commit`, and `hunks` together with `amend`
  fails with `hunks-amend` (a partial commit only adds a commit, it never folds into the last one).
  `push` with `preview: true` only answers
  what the push dialog shows (branch, remotes, default target, pending commits, whether a plain push
  would be rejected) and touches nothing; the real push takes `force` (--force-with-lease) and
  `remote` (the first push to it also sets the upstream). `push` also takes `to` (any commit) and
  `branch` (the destination remote branch name): `to` moves that branch only up to the chosen commit
  and leaves later commits local, while `branch` lets a plain push land under another name; without it
  the upstream name is used (the local name when there is no upstream). A first push links the branch
  name it created; with an existing upstream, pushing to another name affects that push only and
  leaves the tracking link alone. `merge` with `squash: true` runs
  `git merge --squash`, and its `action: 'abort'` returns the squashed changes to the working tree.
- **Split with AI**: `split-plan` only reads the repository and calls the host's default model; it
  stages and commits nothing. It reads each file's diff at the requested `granularity` (`file` /
  `hunk`, default `splitGranularity`) and trims it to `splitBudgetChars` in stages (full text → head
  slice → file name and numstat), asking the model for one JSON object. The answer is validated
  against the change set that was actually sent: unknown paths, out-of-range block ids and duplicate
  assignments are dropped into `warnings`, files or blocks no batch claimed go to `unassigned`, and
  an answer that cannot be parsed degrades to one batch holding every change (the plain commit).
  The answer carries `{ granularity, model, budget, files, batches, unassigned, warnings }`, where
  `files[].blocks` (with a stable `key` per block) exists only in hunk mode. `split-commit` takes the
  batches the dialog confirmed (`message` plus `files` / `hunks: [{ path, ids, keys }]`), re-reads
  `status` before every batch and stops when a path vanished, turned conflicted, or a block no longer matches; a hunk batch first translates its keys
  into the current diff's block ids and then uses the temporary-index partial commit, so a later
  batch still finds its blocks after an earlier batch moved `HEAD`. A failure stops the run and
  answers `{ commits, stopped, remaining, status }`; landed commits are never redone. `split-commit`
  is the only write entry point — `split-plan` never commits.
- The `config` route answers the `placement` the Host currently resolves, so a client that cannot
  reach the configuration form still mounts in the right seat.
- The URL prefix and the browser-side storage keys still read `dsh-git-commit`; they predate the
  name `dsh-commit-plugin`, and renaming them would silently drop saved preferences and per-project
  commit drafts.
- Every popover and dialog (the settings popover, the branch popup and its submenu, the history
  branch filter popup, and the modal dialogs) dismisses when the mouse clicks outside it.
- Non-repository directories and a missing `git` produce empty states, not errors.

## Limitations

- Push, pull, and fetch run with whatever credentials the local git already has (a credential
  helper, an SSH agent, or the environment). https remotes can be given a username and an access
  token from **管理远程**; ssh remotes stay the local git environment's job, there is no SSH agent UI,
  and git never prompts for a password from inside the plugin — a remote that wants credentials you
  have not stored answers `needsAuth` and the panel points at **管理远程** instead of failing
  quietly.
- Agent `bash` edits are not marked **本会话修改** (only the dedicated file tools are attributed).
- **AI generate commit message** and **Split with AI** send the relevant diff to the host's default
  model; with no model or a failed call they show the reason only, and manual typing and commits keep
  working.
- The panel reflects the working tree relative to `HEAD`. Conflicts are listed and the banner offers
  to continue or abort the open operation; a conflicted file can be settled in one click with
  **Accept Yours** / **Accept Theirs**, which stages that side. There is no three-way merge view, so
  reading both sides line by line still means opening an editor. When accepting yours leaves the
  file identical to `HEAD` there is nothing to tick, so finish the merge with the banner's continue.
- `git rev-parse @u` is not used to read the upstream: Apple's git resolves a bare `@u` as a path,
  so the upstream comes from `for-each-ref` `%(upstream:short)` instead.
- The project list comes from Session working directories; with no Session at all there is nothing
  to select until one is opened.

## Publish and install

The package is `dsh-commit-plugin`: `npm login`, then `npm publish` (`publishConfig.access` is
already `public`). Only the `files` entries ship. It publishes to **npmjs**: both
`publishConfig.registry` and `./release.sh` pin `https://registry.npmjs.org/`, whatever the local
`~/.npmrc` says — a read-only mirror such as npmmirror would swallow the release and lags behind.
When publishing by hand, log in with `npm login --registry=https://registry.npmjs.org/` first.

Anyone else installs it by listing `dsh-commit-plugin` in their profile's
`~/.dsh/profiles/<profile>/package.json`, both as a dependency and in `dsh.profile.bundles`, then
installing that profile's dependencies once. For local development against a checkout, swap the
dependency value for `link:/path/to/checkout`.

The `api.dshfind.com/market/dsh-index.json` directory rebuilds itself daily from npm and only takes
packages whose `repository.url` points back at their GitHub project, so keeping the `repository`
field gets the plugin listed there; the other index, `realguan/dsh-plugin-market`, wants a pull
request adding an entry.

After a change, add a line under `## [未发布]` in `CHANGELOG.md`; at release time rename that
heading to `## [x.y.z] - YYYY-MM-DD` and match `version` in `package.json` to it, then run
`./release.sh` (check → tests → publish → tag → push). When it finds no npm session it runs
`npm login --registry <registry>` itself; `--dry-run` skips that because it publishes nothing.

## Files

- `index.js` — Host half: git surface, same-origin API, `git_commit` tool, the `Config` schema whose
  `placement` field is volatile.
- `client.js` — Browser half: the panel, its copy, and the 面板位置 section.
- `cordis.patch.yml` — bundle row.
- `locale/{en,zh}.json` — Plugin Manager title and description.
- `docs/` — the panel screenshots used by both READMEs.
- `README.md` / `README_en.md` — this documentation, in Chinese and English.
- `CHANGELOG.md` — release history, Keep a Changelog format.
- `test/{admission,smoke,client-smoke,render}.mjs` — `npm test`.

The Host half imports `@deepseek-ai/schemastery` for the `Config` schema, and the `volatile()` marker
needs at least 3.19.0, which the DSH desktop profile ships. An installed copy resolves it from that
profile's own `node_modules`; a checkout linked in from elsewhere has to resolve it too, e.g. by
symlinking the profile's `node_modules/@deepseek-ai/schemastery` to the same place locally.

`engines.dsh` is `>=0.2.0`, the version where `connection.requestRejection` first existed. Below
that the plugin still loads, and its routes rest on its own same-origin fence alone.
