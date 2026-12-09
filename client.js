/**
 * dsh-commit-plugin — browser half.
 *
 * One global sidebar panel ("改动" / "Changes"): the project's uncommitted
 * changes, a per-file unified diff, selective checkboxes, and a commit box.
 * It reads the same Session catalog the host uses, so the panel follows the
 * session shown in the main view and remembers the last project when the
 * conversation is hidden by the panel itself.
 *
 * The panel talks to the Host half at a mount-relative `dsh-git-commit/api/`
 * path, so a sub-path proxy keeps working. That prefix, like the localStorage
 * keys below, is an internal namespace: it outlives the package name so a
 * rename never costs anyone their saved preferences or commit drafts.
 */
window.__ModuleLoader__.load({
  id: 'dsh-commit-plugin',
  factory(require) {
    const React = require('react')
    const { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } = React
    const h = React.createElement

    const NS = 'gitCommit'
    const API_BASE = 'dsh-git-commit/api/'
    const POLL_MS = 4000
    const MAX_RENDERED_DIFF_LINES = 4000

    /** This plugin's seat identity, reused as the conversation view id, the
     *  right-sidebar tab type id/kind, and the sidebar tab body's slot key. */
    const VIEW_ID = 'git-commit'
    /** The external file-diff view's tab type id/kind and slot key. Registered
     *  whenever the right-sidebar services exist, whatever seat the panel takes,
     *  so the 文件比对位置 setting can send the diff there from either seat. */
    const DIFF_TAB_ID = 'git-commit-diff'
    /** The diff view's fixed resource address: one tab per session, deduplicated
     *  across docked panes and floating windows alike, while the navigation
     *  params carry which file or commit it shows. */
    const DIFF_ADDRESS = `dsh-resource://${DIFF_TAB_ID}/view`
    /** The profile entry id this plugin runs under. The Host settings service
     *  keys every configuration form by entry id, so this names both the form
     *  this half edits and the `placement` field inside it. */
    const ENTRY_ID = 'git-commit'
    /** This bundle's package name: the key the 插件 page looks its own
     *  configuration section up by (`plugins.bundle.config`). */
    const BUNDLE_PKG = 'dsh-commit-plugin'
    /** Below this panel width the file list and the diff stack instead of sharing a row. */
    const NARROW_PX = 640
    /** Reads one Session's working directory; replaced when the sessions service mounts. */
    let cwdOfSession = () => ''
    /** Scan answers per workspace root: { value: { repos, truncated } | undefined }. */
    const discoveryRecords = new Map()
    /** Listeners notified when any scan answer lands. */
    const discoveryListeners = new Set()
    /** Mounted conversation views, notified when any scan answer changes. */
    const viewWakeups = new Set()
    /** Session id -> Workspace directory, rebuilt from the Workspace registry. */
    const sessionWorkspace = new Map()
    /** Sessions service captured at registration; reads the on-screen Session. */
    let sessionsServiceRef = null
    /** Latest Workspace rows kept current by the injected service. */
    let workspaceRowsRef = []
    /** Components waiting for a Workspace roster refresh. */
    const workspaceRowsListeners = new Set()

    /**
     * Replace the cached Workspace rows and wake readers.
     * @param {Array<object>} items - Workspace rows.
     */
    function setWorkspaceRows(items) {
      workspaceRowsRef = Array.isArray(items) ? items : []
      for (const listener of [...workspaceRowsListeners]) listener()
    }

    /**
     * The Session the main view retains (the conversation on screen).
     * @returns {string | undefined} its id, or undefined while none is shown.
     */
    function activeSessionId() {
      try {
        const sessions = sessionsServiceRef
        if (sessions === null || sessions === undefined) return undefined
        const list = sessions.list?.getSnapshot?.()
        if (list === null || list === undefined) return undefined
        const ids = Array.isArray(list.ids) ? list.ids : Object.keys(list.byId ?? {})
        let best = null
        for (const id of ids) {
          const row = list.byId?.[id]
          if (row === null || row === undefined || typeof row.cwd !== 'string') continue
          let main = 0
          try {
            const info = sessions.retainInfo?.(id)
            const snapshot = info?.getSnapshot?.()
            main = typeof snapshot?.retainedBy?.mainView === 'number' ? snapshot.retainedBy.mainView : 0
          } catch {
            main = 0
          }
          if (main <= 0) continue
          if (best === null || (row.updatedAt ?? 0) > (best.updatedAt ?? 0)) best = row
        }
        return best === null ? undefined : best.id
      } catch {
        return undefined
      }
    }

    /**
     * Rebuild the Session -> Workspace map from one registry snapshot.
     * @param {Array<object>} items - Workspace rows with path and sessionIds.
     */
    function indexWorkspaces(items) {
      sessionWorkspace.clear()
      for (const item of items) {
        for (const sessionId of item.sessionIds ?? []) sessionWorkspace.set(sessionId, item.path)
      }
      setWorkspaceRows(items)
      // Mounted bodies read their scan root through this map; wake them so a
      // late membership answer re-runs discovery and project selection.
      for (const wake of [...viewWakeups]) wake()
    }

    /**
     * The workspace root a Session belongs to.
     * @param {string} sessionId - Session identity.
     * @returns {string | undefined} scan root.
     */
    function workspaceRootOfSession(sessionId) {
      return sessionWorkspace.get(sessionId)
    }

    /**
     * Ask the Host to scan one workspace and publish the answer.
     * @param {string} root - workspace directory.
     * @param {boolean} refresh - force a rescan past the Host cache.
     * @returns {Promise<void>} completion.
     */
    async function discoverWorkspace(root, refresh) {
      try {
        const result = await api('discover', { cwd: root, refresh })
        const record = discoveryRecords.get(root) ?? {}
        record.value = result
        discoveryRecords.set(root, record)
      } catch {
        // A failed scan leaves the tab hidden rather than erroring loudly.
        const record = discoveryRecords.get(root)
        if (record !== undefined && record.value === undefined) record.value = { repos: [], truncated: false }
        else if (record === undefined) discoveryRecords.set(root, { value: { repos: [], truncated: false } })
      }
      for (const listener of [...discoveryListeners]) listener()
      for (const wake of [...viewWakeups]) wake()
    }

    /**
     * Read one workspace's scan as a subscribable snapshot source. The first
     * read starts the scan; later reads share its result.
     * @param {string} root - workspace directory.
     * @returns {{ getSnapshot: () => object | undefined, subscribe: (l: () => void) => () => void }} source.
     */
    function discoverySource(root) {
      let record = discoveryRecords.get(root)
      if (record === undefined) {
        record = { value: undefined }
        discoveryRecords.set(root, record)
        void discoverWorkspace(root, false)
      }
      return {
        getSnapshot: () => record.value,
        subscribe: listener => {
          discoveryListeners.add(listener)
          return () => discoveryListeners.delete(listener)
        },
      }
    }

    /**
     * Whether the guide entry should show for the Session on screen: false
     * only while a finished scan found no repository in its workspace.
     * @returns {boolean} visibility.
     */

    /**
     * Register one mounted view body so a fresh scan result re-renders it.
     * @param {function} wake - re-render callback.
     * @returns {function} unsubscriber.
     */
    function subscribeViewWakeup(wake) {
      viewWakeups.add(wake)
      return () => viewWakeups.delete(wake)
    }

    /** Right-sidebar navigation controller, null until the services arrive
     *  (and on builds without a right sidebar at all). */
    let diffSeatController = null
    /** Components watching the controller's arrival and departure. */
    const diffSeatListeners = new Set()
    /** The entry's configuration form, null until the settings service arrives
     *  (and on builds without it); the gear popover writes 面板位置 through it. */
    let placementForm = null
    /** Components watching the form's arrival and departure. */
    const placementFormListeners = new Set()
    /** The host locale service, set once in apply; it answers which language
     *  the model should draft in. Null on a build that mounts without it. */
    let localeRef = null
    /** The host locale service, set once at mount; the AI draft asks the model
     *  in whichever language the interface is running. */
    let localeService = null

    /**
     * Publish the configuration form (or its loss) to mounted panels.
     * @param {object | null} form - the entry's settings scope.
     */
    function setPlacementForm(form) {
      placementForm = form ?? null
      for (const listener of [...placementFormListeners]) listener()
    }

    /**
     * Watch the configuration form's availability.
     * @param {function} listener - called on every change.
     * @returns {function} unsubscriber.
     */
    function subscribePlacementForm(listener) {
      placementFormListeners.add(listener)
      return () => placementFormListeners.delete(listener)
    }
    /** Mounted diff tabs watching for their content going stale. */
    const diffStaleListeners = new Set()
    /** Live seat reports from mounted diff tab bodies: tab id -> floats? */
    const diffSeatReports = new Map()
    /** Marker: this browser already seated a diff float at the comfortable size. */
    const FLOAT_SIZED_KEY = 'dsh-git-commit.float-sized.v1'

    /**
     * Publish the right-sidebar controller (or its loss) to mounted views.
     * @param {object | null} controller - the `sidebarRight` service.
     */
    function setDiffSeatController(controller) {
      diffSeatController = controller ?? null
      for (const listener of [...diffSeatListeners]) listener()
    }

    /**
     * Tell the external diff tab that a project's working tree moved on (a
     * commit landed, or the panel switched project); the tab showing that
     * project closes itself.
     * @param {string} cwd - the project whose diff is now stale.
     */
    function notifyDiffStale(cwd) {
      for (const listener of [...diffStaleListeners]) listener(cwd)
    }

    /**
     * Watch for stale-content notices.
     * @param {function} listener - receives the stale project's cwd.
     * @returns {function} unsubscriber.
     */
    function subscribeDiffStale(listener) {
      diffStaleListeners.add(listener)
      return () => diffStaleListeners.delete(listener)
    }

    /** Mounted diff tabs that can flush their pending edits on request. */
    const diffFlushHandlers = new Set()

    /**
     * Register one diff tab's pending-edit flush.
     * @param {() => Promise<void>} handler - writes typed text to disk.
     * @returns {function} unsubscriber.
     */
    function subscribeDiffFlush(handler) {
      diffFlushHandlers.add(handler)
      return () => diffFlushHandlers.delete(handler)
    }

    /**
     * Land every external diff tab's pending edits before the panel reads or
     * discards the working tree (a commit, a rollback).
     * @returns {Promise<void>} settles after every flush attempt.
     */
    async function flushExternalDiff() {
      for (const handler of [...diffFlushHandlers]) {
        try { await handler() } catch { /* best effort: the write reports its own error */ }
      }
    }

    /**
     * Watch the external diff seat's availability.
     * @param {function} listener - called on every change.
     * @returns {function} unsubscriber.
     */
    function subscribeDiffSeat(listener) {
      diffSeatListeners.add(listener)
      return () => diffSeatListeners.delete(listener)
    }

    /**
     * The 文件比对位置 options, named the same short seats as the corner
     * switcher so the popover and the switcher read alike.
     * @returns {Array<{ value: string, label: string }>} value and locale key.
     */
    function diffPlacementOptions() {
      return [
        { value: 'inline', label: 'seat.inline' },
        { value: 'sidebar', label: 'seat.sidebar' },
        { value: 'float', label: 'seat.float' },
      ]
    }

    /**
     * The 面板位置 options the gear popover offers: the sidebar seat needs the
     * right-sidebar services, exactly like the external diff seats.
     * @param {boolean} seatReady - whether the right-sidebar services exist.
     * @returns {Array<{ value: string, label: string, disabled: boolean }>} value, locale key, availability.
     */
    function panelPlacementOptions(seatReady) {
      return [
        { value: 'tab', label: 'card.placement.tab', disabled: false },
        { value: 'sidebar', label: 'card.placement.sidebar', disabled: seatReady !== true },
      ]
    }

    /**
     * The three-way 文件比对位置 switcher for the comparison area's top-right
     * corner: one icon per seat, the current one marked, each naming itself on
     * hover. A choice goes through the same prefs channel as the gear popover,
     * so the panel and every open diff tab re-seat together and the setting
     * stays in sync.
     * @param {object} view - placement, seat availability, writer, translator.
     * @param {string} view.placement - the current 文件比对位置 value.
     * @param {boolean} view.seatReady - whether the external seats exist.
     * @param {function} [view.onChange] - writes the new placement; absent hides the switcher.
     * @param {function} view.t - translate this plugin's dictionary.
     * @returns {React.ReactNode | null} the switcher, or null without a writer.
     */
    function renderSeatSwitcher({ placement, seatReady, onChange, t }) {
      if (typeof onChange !== 'function') return null
      const options = [
        { value: 'inline', icon: SeatInlineIcon, label: 'settings.diffPlacement.inline', disabled: false },
        { value: 'sidebar', icon: SeatSidebarIcon, label: 'settings.diffPlacement.sidebar', disabled: seatReady !== true },
        { value: 'float', icon: SeatFloatIcon, label: 'settings.diffPlacement.float', disabled: seatReady !== true },
      ]
      return h('div', { className: 'dshgc-seatseg', role: 'radiogroup', 'aria-label': t('settings.diffPlacement') },
        ...options.map(option => h('button', {
          key: option.value,
          type: 'button',
          role: 'radio',
          'aria-checked': placement === option.value,
          'aria-label': t(option.label),
          title: t(option.label),
          'data-tip': t(option.label),
          disabled: option.disabled,
          className: `dshgc-seatseg-btn dshgc-tip${placement === option.value ? ' dshgc-seatseg-btn-on' : ''}`,
          // In a float the switcher sits in the header's drag grip; a press on a
          // seat must not start moving the window.
          onPointerDown: event => event.stopPropagation(),
          onClick: () => { if (placement !== option.value) onChange(option.value) },
        }, option.icon())),
      )
    }

    /**
     * A comfortable rectangle for the diff float: most of the viewport,
     * centred, instead of the host's small 380×300 cascade default.
     * @returns {{x: number, y: number, width: number, height: number}} the panel rectangle.
     */
    function diffFloatRect() {
      const vw = Math.max(window.innerWidth || 0, 320)
      const vh = Math.max(window.innerHeight || 0, 240)
      const width = Math.min(Math.max(Math.round(vw * 0.72), 560), vw - 48)
      const height = Math.min(Math.max(Math.round(vh * 0.78), 420), vh - 48)
      return {
        x: Math.max(8, Math.round((vw - width) / 2)),
        y: Math.max(8, Math.round((vh - height) / 2)),
        width,
        height,
      }
    }

    /**
     * Whether this session's diff float already got the comfortable size.
     * Old builds floated the diff at the host's small default; the marker lets
     * the first open after the upgrade re-seat that window once, while every
     * later open keeps whatever size the user dragged it to. Rectangles are
     * per-session layout state, so the marker is scoped the same way.
     * @param {string} sessionId - the session whose float is being sized.
     * @returns {boolean} true once a sized float has landed (or storage is unavailable).
     */
    function floatSized(sessionId) {
      try { return window.localStorage.getItem(`${FLOAT_SIZED_KEY}.${sessionId ?? ''}`) !== null } catch { return true }
    }

    /**
     * Remember that a comfortably sized diff float has landed.
     * @param {string} sessionId - the session whose float was sized.
     */
    function markFloatSized(sessionId) {
      try { window.localStorage.setItem(`${FLOAT_SIZED_KEY}.${sessionId ?? ''}`, '1') } catch { /* storage can be unavailable */ }
    }

    /**
     * The session currently on screen, '' when none is.
     * @param {object | null} controller - the `sidebarRight` service.
     * @returns {string} the on-screen session id.
     */
    function seatSessionId(controller) {
      try { return controller?.mounted?.getSnapshot?.() ?? '' } catch { return '' }
    }

    /**
     * The on-screen session's diff tab from the controller's open-tab inventory.
     * @param {object} controller - the `sidebarRight` service.
     * @returns {object | null} the tab metadata, or null when none is open.
     */
    function findDiffTabRecord(controller) {
      try {
        const sessionId = seatSessionId(controller)
        if (sessionId === '') return null
        const tabs = controller.openTabs?.getSnapshot?.()
        if (!Array.isArray(tabs)) return null
        return tabs.find(tab => tab.kind === DIFF_TAB_ID && tab.sessionId === sessionId) ?? null
      } catch {
        return null
      }
    }

    /**
     * Open (or reveal) the external diff tab with one file's or commit's
     * parameters. The resource address deduplicates across docked panes and
     * floating windows alike. A float the user already has keeps its rectangle;
     * a new or docked tab is floated at the comfortable size, which the host
     * only accepts while floating a docked tab — so it is seated docked first
     * and the column is put back the way it was, all in one turn.
     * @param {object | null} controller - the `sidebarRight` service.
     * @param {string} address - the diff view's resource address.
     * @param {object} params - navigation payload for the diff body.
     * @param {boolean} wantFloat - settle the tab in a floating panel.
     * @returns {boolean} whether the seat took it.
     */
    function sendDiffToSeat(controller, address, params, wantFloat) {
      if (controller === null || controller === undefined) return false
      try {
        if (!wantFloat) {
          controller.openResource(address, { params, destination: 'sidebar' })
          return true
        }
        const seatable = typeof controller.isExpanded === 'function'
          && typeof controller.active === 'function'
          && typeof controller.float === 'function'
        const sessionId = seatSessionId(controller)
        const existing = seatable ? findDiffTabRecord(controller) : null
        const floats = existing === null ? undefined : diffSeatReports.get(existing.tabId)
        // A float the body positively reports keeps its rectangle — the user
        // may have dragged it to a size of their own. Only a window this build
        // has not sized yet (the old small default) is re-seated once. A missing
        // report means the tab is docked and inactive (its body unmounted), so
        // it goes through the sized dance too — revealing it straight to a float
        // would hand it the host's small default rectangle.
        if (!seatable || (existing !== null && floats === true && floatSized(sessionId))) {
          controller.openResource(address, { params, destination: 'float' })
          return true
        }
        const wasExpanded = controller.isExpanded()
        controller.openResource(address, { params, destination: 'sidebar' })
        const opened = controller.active()
        if (opened !== undefined && opened !== null) controller.float(opened.id, diffFloatRect())
        if (!wasExpanded && controller.isExpanded() && typeof controller.toggleExpanded === 'function') {
          controller.toggleExpanded()
        }
        markFloatSized(sessionId)
        return true
      } catch {
        return false
      }
    }

    /**
     * Where one click on a file row or commit row goes: an external seat
     * (sidebar tab / floating window) waits for the double click, while the
     * inline preview keeps opening on a single click. The history's commit
     * rows still select on a single click — their detail stays in the panel;
     * only the external open of a commit or file diff needs the double click.
     * @param {string} placement - the live 文件比对位置 value.
     * @param {boolean} seatReady - whether the right-sidebar services exist.
     * @returns {boolean} true when a plain click must not open the diff.
     */
    function opensDiffOnDblClick(placement, seatReady) {
      return seatReady === true && placement !== 'inline'
    }

    const zh = {
      'panel.title': '提交',
      'guide.sidebar': '查看并提交当前项目的未提交改动',
      'card.title': 'Git 提交面板',
      'card.description': '查看当前项目的未提交改动并按文件提交。',
      'card.placement': '面板位置',
      'card.placementHint': '改动立即生效，无需重启或刷新。',
      'card.placement.tab': '对话顶部标签页',
      'card.placement.sidebar': '右侧边栏',
      'card.reset': '恢复插件配置',
      'card.readOnly': '此连接为只读，无法修改插件配置。',
      'header.files': '{count} 个文件',
      'header.refresh': '刷新改动',
      'toolbar.label': '操作',
      'toolbar.refreshHistory': '刷新历史',
      'toolbar.rollback': '回滚选中的改动',
      'toolbar.showDiff': '显示所选文件的差异',
      'toolbar.group': '按目录分组',
      'toolbar.expandAll': '展开全部',
      'toolbar.collapseAll': '折叠全部',
      'toolbar.settings': '面板设置',

      'settings.title': '面板设置',
      'settings.autoRefresh': '自动刷新（4 秒）',
      'settings.selectByDefault': '打开项目时默认全选',
      'settings.update': '更新方式',
      'settings.update.merge': '合并',
      'settings.update.rebase': '变基',
      'settings.update.ffOnly': '仅快进',
      'settings.diffPlacement': '文件比对位置',
      'settings.diffPlacement.inline': '提交页面展示',
      'settings.diffPlacement.sidebar': '侧边栏展示',
      'settings.diffPlacement.float': '独立窗口展示',
      'seat.inline': '页内',
      'seat.sidebar': '侧边栏',
      'seat.float': '浮窗',
      'diff.tabTitle': '文件比对',
      'header.project': '项目',
      'header.branch': '当前分支',
      'header.changes': '当前变动',
      'header.searching': '正在查找 Git 项目…',
      'header.noRepos': '工作区内没有 Git 项目',
      'header.truncated': '（项目过多，未全部列出）',
      'empty.noProject.title': '还没有可用的项目',
      'empty.noProject.body': '当前会话没有工作目录。在会话里设置工作目录后，其项目改动会自动出现在这里。',
      'empty.gitMissing.title': '找不到可用的 git',
      'empty.gitMissing.body': '请确认已安装 git，或把插件配置文件里的 gitBinary 指向 git 可执行文件。',
      'empty.clean.title': '没有未提交的改动',
      'empty.clean.body': '工作区是干净的。Agent 修改文件后，这里会自动出现新的改动。',
      'empty.noRepo.title': '没有未提交的改动',
      'empty.noRepo.body': '当前项目还不是 Git 仓库。初始化后即可查看改动并提交。',
      'empty.noRepo.init': '创建 Git 仓库',
      'empty.noRepo.initializing': '正在初始化…',
      'empty.noRepo.done': '已创建 Git 仓库，现在可以查看并提交改动。',
      'empty.noRepo.doneFiles': '已创建 Git 仓库，并生成 {files}，现在可以查看并提交改动。',
      'error.load': '读取改动失败：{message}',
      'empty.loadError.title': '读取改动失败',
      'empty.retry': '重试',
      'error.commit': '提交失败：{message}',
      'error.rollback': '回滚失败：{message}',
      'error.unstage': '取消暂存失败：{message}',
      'error.delete': '删除失败：{message}',
      'error.ignore': '写入 .gitignore 失败：{message}',
      'rollback.title': '回滚这些改动？',
      'rollback.body': '将丢弃 {count} 个文件的未提交改动（包括已暂存内容），并删除未跟踪文件。此操作不可撤销。',
      'rollback.confirm': '回滚',
      'rollback.cancel': '取消',
      'unstage.title': '取消这些文件的暂存？',
      'unstage.body': '{count} 个文件退出暂存区，磁盘上的内容保持不变。',
      'unstage.confirm': '取消暂存',
      'delete.title': '删除这些文件？',
      'delete.body': '将从磁盘上删除 {count} 个文件，未跟踪的新文件一并消失。此操作不可撤销。',
      'delete.confirm': '删除',
      'notice.rolledBack': '已回滚 {count} 个文件的改动',
      'notice.unstaged': '已取消 {count} 个文件的暂存',
      'notice.deleted': '已删除 {count} 个文件',
      'notice.ignored': '已将 {path} 加入 .gitignore',
      'notice.ignoredKept': '{path} 已经在 .gitignore 里了',
      'file.menu': '文件操作',
      'file.copyName': '复制文件名称',
      'file.copyPath': '复制文件全路径',
      'file.rollback': '回滚',
      'file.delete': '删除',
      'file.ignore': '添加到 .gitignore',
      'file.history': '提交历史',
      'file.acceptOurs': '采用我方版本',
      'file.acceptTheirs': '采用对方版本',
      'file.copyFailed': '复制失败，请手动复制。',
      'notice.copiedName': '已复制文件名 {name}',
      'notice.copiedPath': '已复制路径 {path}',
      'notice.resolvedOurs': '已采用我方版本并暂存：{path}',
      'notice.resolvedTheirs': '已采用对方版本并暂存：{path}',
      'error.resolve': '解决冲突失败：{message}',
      'section.changes': '更改',
      'section.unversioned': '未进行版本管理的文件',
      'commit.push': '提交并推送',
      'pushing': '正在提交并推送…',
      'notice.pushFailed': '已提交 {hash}，但推送失败：{message}',
      'notice.committedPushed': '已提交 {hash} · {subject}，并已推送',
      'notice.noFiles': '先勾选要提交的文件。',
      'notice.needMessage': '请填写提交信息。',
      'notice.committed': '已提交 {hash} · {subject}',
      'notice.amended': '已修改上次提交为 {hash} · {subject}',
      'notice.copied': '已复制修订号 {hash}',
      'notice.copyFailed': '复制修订号失败，请手动选择提交哈希。',
      'list.all': '全选',
      'list.selectAll': '全选改动',
      'list.unselectAll': '取消全选',
      'list.touched': '本会话修改',
      'list.partial': '部分暂存',
      'list.partialHint': '这个文件同时有已暂存和未暂存的改动，提交时会包含全部未暂存内容。',
      'commit.placeholder': '提交信息（必填）',
      'commit.submit': '提交选中文件',
      'commit.submitting': '正在提交…',
      'commit.amend': '修改上次提交',
      'commit.amendHint': '将勾选的改动并入上一次提交（替换它，不新增提交）。不勾文件时只重写说明，工作区的改动不受影响；说明留空则沿用上次说明。若上次提交已推送，之后需要强推。',
      'commit.hint': '只提交勾选的文件；未勾选的改动会保留在工作区。⌘/Ctrl + Enter 提交。',
      'commit.count': '已选 {count} / {total}',
      'commit.history': '最近提交说明',
      'hunk.on': '提交此改动块',
      'hunk.off': '不提交此改动块（点击恢复）',
      'notice.noBlocks': '这个文件的改动块全部取消勾选了：要么勾回一块，要么取消勾选该文件。',
      'commit.generate': 'AI 生成提交说明',
      'commit.generating': '生成中…',
      'commit.stopGenerate': '停止生成（再点一次）',
      'notice.generated': '已填入生成的提交说明',
      'error.generate': '生成失败：{message}',
      'commit.split': 'AI 拆分提交',
      'split.title': 'AI 拆分提交',
      'split.loading': '正在分析待提交的改动…',
      'split.cancelled': '已取消拆分分析',
      'split.failed': '拆分提交失败：{message}',
      'split.error': '拆分分析失败：{message}',
      'split.retry': '重试',
      'split.granularity': '拆分粒度',
      'split.granularity.file': '按文件',
      'split.granularity.hunk': '按改动块',
      'split.reanalyze': '重新分析',
      'split.cancel': '取消',
      'split.close': '关闭',
      'split.addBatch': '新增批次',
      'split.removeBatch': '删除整批',
      'split.batch': '批次 {index}',
      'split.titlePlaceholder': '批次名称',
      'split.messagePlaceholder': '提交说明（必填）',
      'split.unitCount': '{count} 项',
      'split.emptyBatch': '这一批还没有改动；空批次不会被提交。',
      'split.unassigned': '未分配',
      'split.unassignedShort': '不提交',
      'split.unassignedHint': '这些改动不属于任何批次，不会被提交；用右侧下拉把它们加入某个批次。',
      'split.moveTo': '移到',
      'split.blocks': '改动块 {ids}',
      'split.openDiff': '在文件比对位置查看这个文件',
      'split.model': '模型：{model}',
      'split.warnings': '分析提示（{count}）',
      'split.run': '确认并提交 {count} 批',
      'split.running': '正在依次提交 {total} 个批次…',
      'split.done': '已提交 {count} 个批次',
      'split.stopped': '第 {index} 批失败：{message}',
      'split.stoppedNotice': '拆分提交停在中途：{message}',
      'split.stoppedHint': '前 {done} 批已经落库。可以继续剩余批次、跳过失败的一批，或重新分析。',
      'split.resume': '继续剩余批次',
      'split.skipped': '已跳过失败的批次',
      'split.skip': '跳过这一批',
      'split.needMessage': '每个要提交的批次都需要提交说明',
      'split.noBatches': '没有包含改动的批次',
      'split.maxBatches': '最多 8 个批次',
      'commit.historyEmpty': '这个项目还没有提交记录。',
      'preview.hint': '在左侧点击一个文件，这里会显示它的变更内容。',
      'list.dblHint': '双击文件行，在外部打开比对。',
      'commitfile.dblHint': '双击文件名，在外部打开该文件的比对。',
      'preview.old': '旧版本',
      'preview.new': '当前版本',
      'preview.workingTree': '工作区',
      'preview.untrackedFile': '工作区 · 新文件',
      'preview.noBase': '尚无提交（空）',
      'preview.deleted': '文件已删除',
      'edit.saving': '保存中…',
      'edit.area': '编辑当前版本内容',
      'edit.saved': '已保存到工作区',
      'error.write': '无法保存文件：{message}',
      'preview.resize': '拖动调整两侧宽度',
      'list.resize': '拖动调整列表宽度',
      'diff.binary': '二进制文件，无法预览文本 diff。',
      'diff.tooLarge': '文件太大，无法在侧栏预览。',
      'diff.truncated': 'diff 已截断',
      'status.modified': '已修改',
      'status.added': '新增',
      'status.deleted': '已删除',
      'status.renamed': '重命名',
      'status.untracked': '未跟踪',
      'status.conflict': '冲突',
      'branch.detached': '游离 HEAD',
      'branch.ahead': '领先 {count}',
      'branch.behind': '落后 {count}',
      'toolbar.update': '更新项目（拉取）',
      'toolbar.push': '推送到远端',
      'toolbar.remotes': '管理远程仓库',
      'branch.button': '分支与操作',
      'branch.menu': '分支和操作',
      'branch.search': '搜索分支和操作',
      'branch.loading': '正在读取分支…',
      'branch.empty': '没有匹配的分支',
      'branch.local': '本地',
      'branch.remote': '远程',
      'branch.tags': '标签',
      'branch.current': '当前',
      'branch.gone': '远端已删除',
      'branch.new': '新建分支…',
      'branch.newFrom': '从 {ref} 新建分支…',
      'branch.checkoutRev': '签出标记或修订…',
      'branch.checkout': '签出',
      'branch.checkoutSmart': '智能签出（带走未提交改动）',
      'branch.update': '更新',
      'branch.push': '推送',
      'branch.merge': '将 {ref} 合并到 {current}',
      'branch.rebase': '将 {current} 变基到 {ref}',
      'branch.compare': '与 {ref} 比较',
      'branch.rename': '重命名…',
      'branch.delete': '删除',
      'branch.deleteRemote': '删除远程分支',
      'branch.deleteRemoteGone': '远程分支 {ref} 已不存在，已清理本地跟踪引用。',
      'branch.deleteTag': '删除标记',
      'branch.pushTag': '推送标记…',
      'branch.tracking': '跟踪的分支',
      'branch.trackingSet': '设为 {current} 的跟踪分支',
      'sync.update': '更新项目',
      'sync.fetch': '抓取（Fetch）',
      'sync.push': '推送（Push）',
      'sync.remotes': '管理远程…',
      'sync.stash': '暂存未提交改动',
      'sync.stashPop': '恢复暂存…',
      'op.done': '{label}：已完成',
      'op.failed': '{label}失败：{message}',
      'op.running': '正在{label}…',
      'op.runningPlain': '操作进行中…',
      'op.cancelled': '{label}：已取消',
      'op.stale': '当前运行的 Host 还没有这个操作，需要重启 DSH 让插件的 Host 端重新加载。',
      'verb.update': '更新项目',
      'verb.fetch': '抓取',
      'verb.push': '推送',
      'verb.checkout': '签出',
      'verb.merge': '合并',
      'verb.rebase': '变基',
      'verb.branch': '新建分支',
      'verb.rename': '重命名',
      'verb.delete': '删除分支',
      'verb.tracking': '设置跟踪分支',
      'verb.stash': '暂存',
      'verb.stashPop': '恢复暂存',
      'op.close': '关闭',
      'op.cancel': '取消',
      'op.confirm': '确定',
      'stash.title': '暂存列表',
      'stash.loading': '正在读取暂存…',
      'stash.empty': '还没有暂存。暂存未提交改动后会出现在这里。',
      'stash.apply': '应用',
      'stash.pop': '弹出',
      'stash.drop': '删除',
      'stash.view': '查看内容',
      'stash.hide': '收起内容',
      'stash.diffLoading': '正在读取这条暂存的内容…',
      'stash.diffEmpty': '这条暂存没有可显示的改动。',
      'stash.truncated': '内容过长，只显示了一部分。',
      'verb.stashApply': '应用暂存',
      'verb.stashDrop': '删除暂存',
      'notice.stashApplied': '已应用 {ref}，这条暂存仍然保留',
      'notice.stashPopped': '已弹出 {ref}',
      'notice.stashDropped': '已删除 {ref}',
      'error.stash': '暂存操作失败：{message}',
      'confirm.stashDrop': '删除暂存 {ref}？',
      'confirm.stashDropBody': '这条暂存会被永久丢弃，无法恢复。',
      'prompt.newBranch': '新建分支',
      'prompt.branchName': '分支名称',
      'prompt.branchFrom': '从 {ref} 创建',
      'prompt.rename': '重命名分支 {ref}',
      'prompt.checkoutRev': '签出标记或修订',
      'prompt.revName': '标记、分支或修订号',
      'prompt.newTag': '新建标记',
      'prompt.pushTag': '推送标记 {ref}',
      'prompt.tagName': '标记名称',
      'prompt.tagMessage': '说明（留空则创建轻量标记）',
      'prompt.tagAt': '标记提交 {ref}',
      'prompt.tracking': '选择跟踪的远程分支',
      'prompt.none': '不跟踪',
      'confirm.deleteBody': '未合并的提交会被保留一段时间，但分支本身将消失。',
      'confirm.deleteUnmerged': '{ref} 还没有合并进当前分支，确认强制删除？',
      'confirm.deleteRemote': '删除远程分支 {remote}/{branch}？',
      'confirm.deleteRemoteBody': '这会直接删除远程仓库上的分支，其他人也会看到，无法撤销。',
      'confirm.deleteTag': '删除标记 {ref}？',
      'confirm.deleteTagBody': '只删除本地标记；远程仓库上的同名标记不受影响。',
      'state.merge': '合并尚未完成，存在需要解决的冲突。',
      'state.rebase': '变基尚未完成，存在需要解决的冲突。',
      'state.cherry-pick': '拣选尚未完成。',
      'state.revert': '还原尚未完成。',
      'state.bisect': '正在二分查找。',
      'state.continue': '继续',
      'state.abort': '中止',
      'history.cherryPick': '拣选到此分支',
      'history.revert': '还原此提交',
      'history.reset': '重置当前分支…',
      'history.commitMenu': '提交操作',
      'history.copyRevision': '复制修订号',
      'history.newTag': '新建标记…',
      'history.pushUpTo': '推送此前所有提交',
      'history.resetSoft': '软重置（保留暂存）',
      'history.resetMixed': '混合重置（保留改动）',
      'history.resetHard': '硬重置（丢弃改动）',
      'reset.title': '重置到 {ref}？',
      'reset.mode': '重置方式',
      'reset.soft': '软（soft）——改动留在暂存区',
      'reset.mixed': '混合（mixed）——改动留在工作区',
      'reset.hard': '硬（hard）——丢弃所有改动并删除未跟踪文件',
      'reset.bodySoft': '将 {branch} 移到 {ref}，之后的提交改动全部进入暂存区。',
      'reset.bodyMixed': '将 {branch} 移到 {ref}，之后的提交改动留在工作区。',
      'reset.bodyHard': '将 {branch} 移到 {ref}，之后的提交改动与未跟踪文件全部丢弃。此操作不可撤销。',
      'verb.cherryPick': '拣选',
      'verb.revert': '还原',
      'verb.reset': '重置',
      'verb.tag': '新建标记',
      'pushDialog.title': '推送到 {remote}',
      'pushDialog.titleUpTo': '将提交 {hash} 推送到 {remote}',
      'pushDialog.titleUpToPending': '将提交 {hash} 推送到远程',
      'pushDialog.loading': '正在准备推送…',
      'pushDialog.upTo': '{hash} → {remote} : {branch}',
      'pushDialog.targetBranch': '远程分支',
      'pushDialog.branchPending': '按回车或移开焦点确认这个分支名后，才能推送。',
      'pushDialog.createsBranch': '远端还没有 {branch}，推送会新建这个分支。',
      'pushDialog.unsupported': '当前 Host 不支持只推送到指定提交。请完全退出并重新打开 DSH，再试一次。',
      'pushDialog.commits': '将要推送的提交（{count}）',
      'pushDialog.none': '没有需要推送的提交，远端已是最新。',
      'pushDialog.remote': '目标远程',
      'pushDialog.force': '强制推送（--force-with-lease）',
      'pushDialog.forceHint': '仅当远端拒绝普通推送时使用：以 --force-with-lease 覆盖远端分支，别人新推的提交不会被覆盖掉。',
      'pushDialog.rejected': '远端的 {branch} 已领先本地，普通推送会被拒绝。可先拉取，或勾选强制推送。',
      'pushDialog.firstRejected': '远端已存在同名分支且历史不同，首次推送会被拒绝。可勾选强制推送覆盖它。',
      'pushDialog.go': '推送',
      'merge.squash': '压缩合并（squash）',
      'merge.squashHint': '把所选分支的全部改动压成一次提交的内容，不立即提交；在面板里写好说明后提交。',
      'compare.title': '{ref} 与 {base}',
      'compare.ahead': '{ref} 独有 {count} 个提交',
      'compare.behind': '{base} 独有 {count} 个提交',
      'compare.same': '两个分支指向同一个提交。',
      'compare.files': '文件差异',
      'compare.noFiles': '没有文件差异。',
      'compare.loading': '正在比较…',
      'header.history': '显示提交历史',
      'history.title': '提交历史',
      'history.fileTitle': '提交历史：{name}',
      'history.count': '{count} 个提交',
      'history.loading': '正在读取历史…',
      'history.empty': '这个仓库还没有提交。',
      'history.fileEmpty': '这个文件还没有提交记录。',
      'history.loadMore': '加载更多',
      'history.loadingMore': '正在加载…',
      'history.hint': '在左侧选择一个提交，这里会显示它的说明和改动。',
      'history.detailLoading': '正在读取提交…',
      'history.files': '改动的文件',
      'history.noFiles': '这个提交没有文件改动。',
      'history.back': '返回提交详情',
      'history.version': '提交版本',
      'history.root': '初始提交（空）',
      'history.search': '文本或哈希',
      'history.branch': '分支',
      'history.branchAll': '当前分支',
      'history.branchHint': '未选择分支时列出所有分支的提交；再点已选中的行或选择框旁的 × 可取消选择',
      'history.user': '用户',
      'history.date': '日期',
      'history.clear': '清空',
      'history.dateToday': '今天',
      'history.date7': '最近 7 天',
      'history.date30': '最近 30 天',
      'history.path': '路径',
      'remote.title': 'Git 远程',
      'remote.name': '名称',
      'remote.newName': '新远程名称',
      'remote.url': 'URL',
      'remote.add': '添加远程',
      'remote.remove': '删除该远程',
      'remote.none': '这个仓库还没有远程。',
      'remote.saving': '正在保存…',
      'remote.done': '远程已更新',
      'remote.incomplete': '请填写完整的远程名称和 URL。',
      'remote.renameTo': '重命名为',
      'remote.credential': '{name} 的凭据',
      'remote.credentialHint': '这个远程需要账号验证。填入用户名和访问令牌后，git 会把它存进系统的凭据助手（macOS 上是钥匙串），之后的 fetch 和 push 就不再追问。GitHub 一类站点不接受登录密码，请生成 access token。',
      'remote.credentialField': '用户名',
      'remote.credentialSecret': '密码或访问令牌',
      'remote.credentialIncomplete': '用户名和令牌都要填写。',
      'remote.credentialDone': '凭据已保存，远程可以访问了',
      'remote.credentialFailed': '凭据已保存，但 {name} 仍然拒绝访问，请检查用户名和令牌。',
      'remote.authNeeded': '{name} 已保存，但它需要账号验证才能访问。',
      'remote.auth': '这个远程需要账号验证。请在「管理远程」里为该远程填写用户名和访问令牌；git 在本插件里不会弹终端提问。原始信息：{message}',
    }

    const en = {
      'panel.title': 'Commit',
      'guide.sidebar': 'Review and commit the uncommitted changes of this project',
      'card.title': 'Git commit panel',
      'card.description': 'Review this project\'s uncommitted changes and commit them file by file.',
      'card.placement': 'Panel location',
      'card.placementHint': 'Takes effect immediately; no restart or reload needed.',
      'card.placement.tab': 'Tab above the conversation',
      'card.placement.sidebar': 'Right sidebar',
      'card.reset': 'Follow plugin config',
      'card.readOnly': 'This connection is read-only, so the plugin cannot be configured here.',
      'header.files': '{count} files',
      'header.refresh': 'Refresh changes',
      'toolbar.label': 'Actions',
      'toolbar.refreshHistory': 'Refresh history',
      'toolbar.rollback': 'Rollback selected changes',
      'toolbar.showDiff': 'Show diff for the selected file',
      'toolbar.group': 'Group by directory',
      'toolbar.expandAll': 'Expand all',
      'toolbar.collapseAll': 'Collapse all',
      'toolbar.settings': 'Panel settings',

      'settings.title': 'Panel settings',
      'settings.autoRefresh': 'Auto refresh (4s)',
      'settings.selectByDefault': 'Select all files when a project opens',
      'settings.update': 'Update method',
      'settings.update.merge': 'Merge',
      'settings.update.rebase': 'Rebase',
      'settings.update.ffOnly': 'Fast-forward only',
      'settings.diffPlacement': 'File diff location',
      'settings.diffPlacement.inline': 'In the commit page',
      'settings.diffPlacement.sidebar': 'In the sidebar',
      'settings.diffPlacement.float': 'In a floating window',
      'seat.inline': 'Inline',
      'seat.sidebar': 'Sidebar',
      'seat.float': 'Float',
      'diff.tabTitle': 'File Diff',
      'header.project': 'Project',
      'header.branch': 'Branch',
      'header.changes': 'Changes',
      'header.searching': 'Searching for Git projects…',
      'header.noRepos': 'No Git repository in this workspace',
      'header.truncated': '(too many projects to list all)',
      'empty.noProject.title': 'No project yet',
      'empty.noProject.body': 'This Session has no working directory yet. Set one in the Session and its changes appear here automatically.',
      'empty.gitMissing.title': 'git is not available',
      'empty.gitMissing.body': 'Install git, or point gitBinary in the plugin\'s config row at the executable.',
      'empty.clean.title': 'No uncommitted changes',
      'empty.clean.body': 'The working tree is clean. New Agent edits appear here automatically.',
      'empty.noRepo.title': 'No uncommitted changes',
      'empty.noRepo.body': 'This project is not a Git repository yet. Initialize one to review and commit changes.',
      'empty.noRepo.init': 'Create Git repository',
      'empty.noRepo.initializing': 'Initializing…',
      'empty.noRepo.done': 'Repository created. Changes can be reviewed and committed now.',
      'empty.noRepo.doneFiles': 'Repository created with {files}; changes can be reviewed and committed now.',
      'error.load': 'Could not read changes: {message}',
      'empty.loadError.title': 'Could not read changes',
      'empty.retry': 'Retry',
      'error.commit': 'Commit failed: {message}',
      'error.rollback': 'Rollback failed: {message}',
      'error.unstage': 'Unstage failed: {message}',
      'error.delete': 'Delete failed: {message}',
      'error.ignore': 'Could not write .gitignore: {message}',
      'rollback.title': 'Discard these changes?',
      'rollback.body': 'This drops the uncommitted changes of {count} file(s), including staged content, and deletes untracked files. This cannot be undone.',
      'rollback.confirm': 'Rollback',
      'rollback.cancel': 'Cancel',
      'unstage.title': 'Take these files out of the index?',
      'unstage.body': '{count} file(s) leave the index; what is on disk stays as it is.',
      'unstage.confirm': 'Unstage',
      'delete.title': 'Delete these files?',
      'delete.body': 'This removes {count} file(s) from disk, untracked files included. This cannot be undone.',
      'delete.confirm': 'Delete',
      'notice.rolledBack': 'Rolled back {count} file(s)',
      'notice.unstaged': 'Unstaged {count} file(s)',
      'notice.deleted': 'Deleted {count} file(s)',
      'notice.ignored': 'Added {path} to .gitignore',
      'notice.ignoredKept': '{path} is already in .gitignore',
      'file.menu': 'File actions',
      'file.copyName': 'Copy File Name',
      'file.copyPath': 'Copy File Path',
      'file.rollback': 'Rollback',
      'file.delete': 'Delete',
      'file.ignore': 'Add to .gitignore',
      'file.history': 'Show History',
      'file.acceptOurs': 'Accept Yours',
      'file.acceptTheirs': 'Accept Theirs',
      'file.copyFailed': 'Could not copy; copy it by hand.',
      'notice.copiedName': 'File name copied: {name}',
      'notice.copiedPath': 'File path copied: {path}',
      'notice.resolvedOurs': 'Kept your version and staged {path}',
      'notice.resolvedTheirs': 'Took their version and staged {path}',
      'error.resolve': 'Could not resolve the conflict: {message}',
      'section.changes': 'Changes',
      'section.unversioned': 'Unversioned Files',
      'commit.push': 'Commit and Push',
      'pushing': 'Committing and pushing…',
      'notice.pushFailed': 'Committed {hash}, but the push failed: {message}',
      'notice.committedPushed': 'Committed {hash} · {subject} and pushed',
      'notice.noFiles': 'Select at least one file first.',
      'notice.needMessage': 'Write a commit message first.',
      'notice.committed': 'Committed {hash} · {subject}',
      'notice.amended': 'Last commit amended to {hash} · {subject}',
      'notice.copied': 'Revision number copied: {hash}',
      'notice.copyFailed': 'Could not copy the revision number; select the hash by hand.',
      'list.all': 'All',
      'list.selectAll': 'Select all changes',
      'list.unselectAll': 'Clear selection',
      'list.touched': 'Changed in this Session',
      'list.partial': 'partly staged',
      'list.partialHint': 'This file has both staged and unstaged changes; committing includes all unstaged content.',
      'commit.placeholder': 'Commit message (required)',
      'commit.submit': 'Commit selected',
      'commit.submitting': 'Committing…',
      'commit.amend': 'Amend last commit',
      'commit.amendHint': 'Fold the checked changes into the last commit (replaces it, no new commit). With nothing checked only the message is rewritten and the working tree is left alone; leave the box empty to keep the old message. If that commit was already pushed, force-push afterwards.',
      'commit.hint': 'Only checked files are committed; unchecked changes stay in the working tree. ⌘/Ctrl + Enter commits.',
      'commit.count': '{count} of {total} selected',
      'commit.history': 'Recent commit messages',
      'hunk.on': 'Commit this change block',
      'hunk.off': 'Leave this change block out (click to include it)',
      'notice.noBlocks': 'Every change block in this file is unticked: tick one back, or uncheck the file.',
      'commit.generate': 'Generate a message with AI',
      'commit.generating': 'Generating…',
      'commit.stopGenerate': 'Stop generating (click again)',
      'notice.generated': 'Generated commit message filled in',
      'error.generate': 'Generation failed: {message}',
      'commit.split': 'Split with AI',
      'split.title': 'Split with AI',
      'split.loading': 'Analysing the pending changes…',
      'split.cancelled': 'Split analysis cancelled',
      'split.failed': 'Split commit failed: {message}',
      'split.error': 'Split analysis failed: {message}',
      'split.retry': 'Retry',
      'split.granularity': 'Granularity',
      'split.granularity.file': 'By file',
      'split.granularity.hunk': 'By change block',
      'split.reanalyze': 'Analyse again',
      'split.cancel': 'Cancel',
      'split.close': 'Close',
      'split.addBatch': 'Add a batch',
      'split.removeBatch': 'Delete batch',
      'split.batch': 'Batch {index}',
      'split.titlePlaceholder': 'Batch name',
      'split.messagePlaceholder': 'Commit message (required)',
      'split.unitCount': '{count} item(s)',
      'split.emptyBatch': 'This batch has no changes yet; an empty batch is not committed.',
      'split.unassigned': 'Unassigned',
      'split.unassignedShort': 'Leave out',
      'split.unassignedHint': 'These changes belong to no batch and will not be committed; use the picker to add them to one.',
      'split.moveTo': 'Move to',
      'split.blocks': 'Blocks {ids}',
      'split.openDiff': 'Show this file at the configured diff seat',
      'split.model': 'Model: {model}',
      'split.warnings': 'Analysis notes ({count})',
      'split.run': 'Commit {count} batch(es)',
      'split.running': 'Committing {total} batch(es) in order…',
      'split.done': 'Committed {count} batch(es)',
      'split.stopped': 'Batch {index} failed: {message}',
      'split.stoppedNotice': 'The split stopped part-way: {message}',
      'split.stoppedHint': 'The first {done} batch(es) landed. Continue the rest, skip the failed batch, or analyse again.',
      'split.resume': 'Continue remaining batches',
      'split.skipped': 'Skipped the failed batch',
      'split.skip': 'Skip this batch',
      'split.needMessage': 'Every batch that should be committed needs a message',
      'split.noBatches': 'There is no batch with changes',
      'split.maxBatches': 'At most 8 batches',
      'commit.historyEmpty': 'This project has no saved commit message yet.',
      'preview.hint': 'Select a file on the left to see its change here.',
      'list.dblHint': 'Double-click a file row to open its diff externally.',
      'commitfile.dblHint': 'Double-click a file to open its diff externally.',
      'preview.old': 'Previous version',
      'preview.new': 'Current version',
      'preview.workingTree': 'Working tree',
      'preview.untrackedFile': 'Working tree · new file',
      'preview.noBase': 'No commit yet (empty)',
      'preview.deleted': 'File deleted',
      'edit.saving': 'Saving…',
      'edit.area': 'Edit the current version',
      'edit.saved': 'Saved to the working tree',
      'error.write': 'Could not save the file: {message}',
      'preview.resize': 'Drag to resize the two versions',
      'list.resize': 'Drag to resize the file list',
      'diff.binary': 'Binary file; no text diff to show.',
      'diff.tooLarge': 'File is too large to preview here.',
      'diff.truncated': 'Diff truncated',
      'status.modified': 'Modified',
      'status.added': 'Added',
      'status.deleted': 'Deleted',
      'status.renamed': 'Renamed',
      'status.untracked': 'Untracked',
      'status.conflict': 'Conflict',
      'branch.detached': 'detached HEAD',
      'branch.ahead': '{count} ahead',
      'branch.behind': '{count} behind',
      'toolbar.update': 'Update project (pull)',
      'toolbar.push': 'Push to the remote',
      'toolbar.remotes': 'Manage remotes',
      'branch.button': 'Branches and operations',
      'branch.menu': 'Branches and operations',
      'branch.search': 'Search branches and operations',
      'branch.loading': 'Reading branches…',
      'branch.empty': 'No branch matches',
      'branch.local': 'Local',
      'branch.remote': 'Remote',
      'branch.tags': 'Tags',
      'branch.current': 'current',
      'branch.gone': 'gone on the remote',
      'branch.new': 'New Branch…',
      'branch.newFrom': 'New Branch from {ref}…',
      'branch.checkoutRev': 'Checkout Tag or Revision…',
      'branch.checkout': 'Checkout',
      'branch.checkoutSmart': 'Smart Checkout (carry the uncommitted work)',
      'branch.update': 'Update',
      'branch.push': 'Push',
      'branch.merge': 'Merge {ref} into {current}',
      'branch.rebase': 'Rebase {current} onto {ref}',
      'branch.compare': 'Compare with {ref}',
      'branch.rename': 'Rename…',
      'branch.delete': 'Delete',
      'branch.deleteRemote': 'Delete remote branch',
      'branch.deleteRemoteGone': 'The remote branch {ref} was already gone; its stale local tracking ref was removed.',
      'branch.deleteTag': 'Delete tag',
      'branch.pushTag': 'Push tag…',
      'branch.tracking': 'Tracking Branch',
      'branch.trackingSet': 'Track as {current}',
      'sync.update': 'Update Project',
      'sync.fetch': 'Fetch',
      'sync.push': 'Push',
      'sync.remotes': 'Remotes…',
      'sync.stash': 'Stash the uncommitted changes',
      'sync.stashPop': 'Unstash…',
      'op.done': '{label}: done',
      'op.failed': '{label} failed: {message}',
      'op.running': '{label}…',
      'op.runningPlain': 'Working…',
      'op.cancelled': '{label}: cancelled',
      'op.stale': 'The running Host does not have this operation yet; restart DSH so the plugin host reloads.',
      'verb.update': 'Update',
      'verb.fetch': 'Fetch',
      'verb.push': 'Push',
      'verb.checkout': 'Checkout',
      'verb.merge': 'Merge',
      'verb.rebase': 'Rebase',
      'verb.branch': 'New Branch',
      'verb.rename': 'Rename',
      'verb.delete': 'Delete Branch',
      'verb.tracking': 'Tracking Branch',
      'verb.stash': 'Stash',
      'verb.stashPop': 'Unstash',
      'op.close': 'Close',
      'op.cancel': 'Cancel',
      'op.confirm': 'OK',
      'stash.title': 'Stashes',
      'stash.loading': 'Reading the stashes…',
      'stash.empty': 'Nothing is stashed yet. Stashing the uncommitted changes puts an entry here.',
      'stash.apply': 'Apply',
      'stash.pop': 'Pop',
      'stash.drop': 'Drop',
      'stash.view': 'View contents',
      'stash.hide': 'Hide contents',
      'stash.diffLoading': 'Reading this stash…',
      'stash.diffEmpty': 'This stash has no changes to show.',
      'stash.truncated': 'The contents were too long; only a part is shown.',
      'verb.stashApply': 'Apply stash',
      'verb.stashDrop': 'Drop stash',
      'notice.stashApplied': 'Applied {ref}; the stash is kept',
      'notice.stashPopped': 'Popped {ref}',
      'notice.stashDropped': 'Dropped {ref}',
      'error.stash': 'The stash operation failed: {message}',
      'confirm.stashDrop': 'Drop the stash {ref}?',
      'confirm.stashDropBody': 'This stash is thrown away for good; it cannot be restored.',
      'prompt.newBranch': 'New Branch',
      'prompt.branchName': 'Branch name',
      'prompt.branchFrom': 'created from {ref}',
      'prompt.rename': 'Rename branch {ref}',
      'prompt.checkoutRev': 'Checkout Tag or Revision',
      'prompt.revName': 'Tag, branch or revision',
      'prompt.newTag': 'New Tag',
      'prompt.pushTag': 'Push Tag {ref}',
      'prompt.tagName': 'Tag name',
      'prompt.tagMessage': 'Message (empty makes a lightweight tag)',
      'prompt.tagAt': 'tag commit {ref}',
      'prompt.tracking': 'Pick the remote branch to track',
      'prompt.none': 'no tracking',
      'confirm.deleteBody': 'Unmerged commits stay recoverable for a while, but the branch itself is gone.',
      'confirm.deleteUnmerged': '{ref} is not merged into the current branch. Force the delete?',
      'confirm.deleteRemote': 'Delete remote branch {remote}/{branch}?',
      'confirm.deleteRemoteBody': 'This removes the branch from the remote repository for everyone; it cannot be undone.',
      'confirm.deleteTag': 'Delete tag {ref}?',
      'confirm.deleteTagBody': 'Only the local tag goes away; a tag of the same name on a remote is untouched.',
      'state.merge': 'A merge is still open, with conflicts to resolve.',
      'state.rebase': 'A rebase is still open, with conflicts to resolve.',
      'state.cherry-pick': 'A cherry-pick is still open.',
      'state.revert': 'A revert is still open.',
      'state.bisect': 'A bisect is in progress.',
      'state.continue': 'Continue',
      'state.abort': 'Abort',
      'history.cherryPick': 'Cherry-pick onto this branch',
      'history.revert': 'Revert this commit',
      'history.reset': 'Reset current branch to this commit…',
      'history.commitMenu': 'Commit actions',
      'history.copyRevision': 'Copy revision number',
      'history.newTag': 'New tag…',
      'history.pushUpTo': 'Push all up to here',
      'history.resetSoft': 'Soft reset (keep staged)',
      'history.resetMixed': 'Mixed reset (keep changes)',
      'history.resetHard': 'Hard reset (discard changes)',
      'reset.title': 'Reset to {ref}?',
      'reset.mode': 'Reset mode',
      'reset.soft': 'Soft — later commits become staged changes',
      'reset.mixed': 'Mixed — later commits stay in the working tree',
      'reset.hard': 'Hard — discard all changes and delete untracked files',
      'reset.bodySoft': 'Move {branch} to {ref}; the dropped commits land in the index.',
      'reset.bodyMixed': 'Move {branch} to {ref}; the dropped commits stay in the working tree.',
      'reset.bodyHard': 'Move {branch} to {ref}; the dropped commits and untracked files are discarded. This cannot be undone.',
      'verb.cherryPick': 'cherry-pick',
      'verb.revert': 'revert',
      'verb.reset': 'reset',
      'verb.tag': 'create tag',
      'pushDialog.title': 'Push to {remote}',
      'pushDialog.titleUpTo': 'Push commit {hash} to {remote}',
      'pushDialog.titleUpToPending': 'Push commit {hash} to a remote',
      'pushDialog.loading': 'Preparing the push…',
      'pushDialog.upTo': '{hash} → {remote} : {branch}',
      'pushDialog.targetBranch': 'Remote branch',
      'pushDialog.branchPending': 'Press Enter or leave the field to confirm this branch name before pushing.',
      'pushDialog.createsBranch': 'The remote has no {branch} yet; pushing creates that branch.',
      'pushDialog.unsupported': 'This Host cannot push up to a commit. Quit and reopen DSH, then retry.',
      'pushDialog.commits': 'Commits to push ({count})',
      'pushDialog.none': 'Nothing to push; the remote is up to date.',
      'pushDialog.remote': 'Target remote',
      'pushDialog.force': 'Force push (--force-with-lease)',
      'pushDialog.forceHint': 'Only when a plain push is refused: overwrites the remote branch with --force-with-lease, so commits others pushed just now are not lost.',
      'pushDialog.rejected': 'The remote {branch} has moved ahead; a plain push would be rejected. Pull first, or tick force push.',
      'pushDialog.firstRejected': 'A different branch of this name already exists on the remote; the first push would be rejected. Tick force push to overwrite it.',
      'pushDialog.go': 'Push',
      'merge.squash': 'Squash merge',
      'merge.squashHint': 'Fold the whole branch into one pending change without committing; write the message in the panel and commit there.',
      'compare.title': '{ref} against {base}',
      'compare.ahead': '{ref} holds {count} commit(s) of its own',
      'compare.behind': '{base} holds {count} commit(s) of its own',
      'compare.same': 'Both branches point at the same commit.',
      'compare.files': 'File differences',
      'compare.noFiles': 'No file differences.',
      'compare.loading': 'Comparing…',
      'header.history': 'Show commit history',
      'history.title': 'Commit history',
      'history.fileTitle': 'History: {name}',
      'history.count': '{count} commit(s)',
      'history.loading': 'Loading history…',
      'history.empty': 'This repository has no commits yet.',
      'history.fileEmpty': 'No commit has touched this file yet.',
      'history.loadMore': 'Load more',
      'history.loadingMore': 'Loading…',
      'history.hint': 'Select a commit on the left to see its message and changes here.',
      'history.detailLoading': 'Loading commit…',
      'history.files': 'Changed files',
      'history.noFiles': 'This commit changes no files.',
      'history.back': 'Back to the commit',
      'history.version': 'Commit version',
      'history.root': 'Root commit (empty)',
      'history.search': 'Text or hash',
      'history.branch': 'Branch',
      'history.branchAll': 'Current branch',
      'history.branchHint': 'With no branch picked, commits from every branch are listed; click the picked row again or the × beside the box to clear it',
      'history.user': 'User',
      'history.date': 'Date',
      'history.clear': 'Clear',
      'history.dateToday': 'Today',
      'history.date7': 'Last 7 days',
      'history.date30': 'Last 30 days',
      'history.path': 'Path',
      'remote.title': 'Git Remotes',
      'remote.name': 'Name',
      'remote.newName': 'new remote name',
      'remote.url': 'URL',
      'remote.add': 'Add remote',
      'remote.remove': 'Remove this remote',
      'remote.none': 'This repository has no remote yet.',
      'remote.saving': 'Saving…',
      'remote.done': 'Remotes updated',
      'remote.incomplete': 'Give the remote both a name and a URL.',
      'remote.renameTo': 'rename to',
      'remote.credential': 'Credentials for {name}',
      'remote.credentialHint': 'This remote asks for authentication. A username plus an access token is handed to git\'s own credential helper (the Keychain on macOS), so later fetches and pushes stay quiet. Sites like GitHub no longer accept an account password; create an access token.',
      'remote.credentialField': 'Username',
      'remote.credentialSecret': 'Password or access token',
      'remote.credentialIncomplete': 'Both the username and the token are needed.',
      'remote.credentialDone': 'Credentials stored; the remote answers',
      'remote.credentialFailed': 'Credentials stored, but {name} still refuses them. Check the username and the token.',
      'remote.authNeeded': '{name} was saved, but it needs authentication before it can be reached.',
      'remote.auth': 'This remote needs authentication. Open 管理远程 and give it a username and an access token; git never prompts from a terminal inside this plugin. Git said: {message}',
    }

    const PREFS_KEY = 'dsh-git-commit.prefs.v1'

    /**
     * The short verb each popup action reports under. The menu rows carry full
     * sentences ("Merge main into feature/mp"), which read badly in a notice.
     */
    const OP_VERB = {
      update: 'verb.update',
      fetch: 'verb.fetch',
      push: 'verb.push',
      checkout: 'verb.checkout',
      checkoutRev: 'verb.checkout',
      merge: 'verb.merge',
      rebase: 'verb.rebase',
      trackAs: 'verb.tracking',
      tracking: 'verb.tracking',
      rename: 'verb.rename',
      delete: 'verb.delete',
      deleteRemote: 'branch.deleteRemote',
      deleteTag: 'branch.deleteTag',
      pushTag: 'verb.push',
      newBranch: 'verb.branch',
      newFrom: 'verb.branch',
      stash: 'verb.stash',
      stashPop: 'verb.stashPop',
      cherryPick: 'verb.cherryPick',
      revert: 'verb.revert',
      reset: 'verb.reset',
    }

    /**
     * What each file confirmation asks the Host to do. The three share one
     * dialog because they share one shape: a list of paths, and no way back
     * once the answer arrives.
     */
    const ROLLBACK_ACTIONS = {
      rollback: { method: 'rollback', notice: 'notice.rolledBack', error: 'error.rollback' },
      // A staged new file rolls back by leaving the index, not by vanishing.
      unstage: { method: 'unstage', notice: 'notice.unstaged', error: 'error.unstage' },
      // The Host's discard already deletes untracked and staged-new paths.
      delete: { method: 'rollback', notice: 'notice.deleted', error: 'error.delete' },
    }

    /** How each notice kind reads in the band under the diff. */
    const NOTICE_KIND = {
      ok: { className: 'dshgc-notice-ok', role: 'status' },
      info: { className: 'dshgc-notice-info', role: 'status' },
      error: { className: 'dshgc-notice-error', role: 'alert' },
    }

    /**
     * Read the panel preferences.
     * @returns {{ autoRefresh: boolean, selectByDefault: boolean, updateStrategy: string, diffPlacement: string }} current prefs.
     */
    function readPrefs() {
      const fallback = { autoRefresh: true, selectByDefault: true, updateStrategy: 'merge', diffPlacement: 'sidebar' }
      try {
        const raw = window.localStorage.getItem(PREFS_KEY)
        if (raw === null || raw === '') return fallback
        const parsed = JSON.parse(raw)
        return {
          autoRefresh: typeof parsed.autoRefresh === 'boolean' ? parsed.autoRefresh : fallback.autoRefresh,
          selectByDefault: typeof parsed.selectByDefault === 'boolean' ? parsed.selectByDefault : fallback.selectByDefault,
          updateStrategy: ['merge', 'rebase', 'ff-only'].includes(parsed.updateStrategy)
            ? parsed.updateStrategy
            : fallback.updateStrategy,
          diffPlacement: ['inline', 'sidebar', 'float'].includes(parsed.diffPlacement)
            ? parsed.diffPlacement
            : fallback.diffPlacement,
        }
      } catch {
        return fallback
      }
    }

    /** Views watching preference writes, so an external diff tab re-seats itself. */
    const prefsListeners = new Set()

    /**
     * Watch every preference write made in this window.
     * @param {function} listener - receives the new prefs.
     * @returns {function} unsubscriber.
     */
    function subscribePrefs(listener) {
      prefsListeners.add(listener)
      return () => prefsListeners.delete(listener)
    }

    /**
     * Persist the panel preferences and tell the mounted views.
     * @param {object} prefs - new value.
     */
    function writePrefs(prefs) {
      try { window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)) } catch { /* storage can be unavailable */ }
      for (const listener of [...prefsListeners]) listener(prefs)
    }

    /** Sidebar/tab glyph: one commit node between two history stems. */
    function PanelIcon({ size }) {
      const edge = typeof size === 'number' && size > 0 ? size : 18
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': 'true',
        style: { display: 'block' },
      },
        h('path', { d: 'M18 3v8.6', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round' }),
        h('path', { d: 'M18 24.4V33', stroke: 'currentColor', strokeWidth: 2.4, strokeLinecap: 'round' }),
        h('circle', { cx: 18, cy: 18, r: 6.6, stroke: 'currentColor', strokeWidth: 2.4 }),
        h('circle', { cx: 18, cy: 18, r: 2.3, fill: 'currentColor' }),
      )
    }

    /**
     * Last path segment of a directory.
     * @param {string} path - absolute path.
     * @returns {string} display name.
     */
    function baseName(path) {
      const parts = path.split(/[\\/]/).filter(Boolean)
      return parts.length === 0 ? path : parts[parts.length - 1]
    }

    /**
     * Call one Host API method.
     * @param {string} method - status, diff, or commit.
     * @param {object} payload - JSON body.
     * @param {AbortSignal} [signal] - set to hang up on a call that will not answer.
     * @returns {Promise<object>} response data.
     */
    async function api(method, payload, signal) {
      const response = await fetch(API_BASE + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
        signal,
      })
      const text = await response.text()
      let body = null
      try { body = JSON.parse(text) } catch { body = null }
      if (!response.ok || body === null || body.ok !== true) {
        const message = body?.error?.message
        const error = new Error(typeof message === 'string' && message !== '' ? message : (text.slice(0, 300) || `HTTP ${response.status}`))
        // Keep the code: `not-found` means the running Host predates this panel.
        if (typeof body?.error?.code === 'string') error.code = body.error.code
        throw error
      }
      return body.data
    }

    /**
     * Whether git's own words say a remote is waiting for someone to authenticate.
     * @param {unknown} message - the text git produced.
     * @returns {boolean} true when credentials are what is missing.
     */
    function authBlocked(message) {
      return /terminal prompts disabled|could not read (?:Username|Password)|Authentication failed|incorrect username or password|invalid credentials/i
        .test(String(message))
    }

    /**
     * The text one thrown error becomes in the panel. A `not-found` from the
     * Host means the running Host is older than this panel, which only a
     * restart of DSH fixes, so it gets said plainly rather than as a bare
     * `unknown method "pull"`.
     * @param {function} t - translate.
     * @param {unknown} error - thrown value.
     * @returns {string} the message to show.
     */
    function errorText(t, error) {
      if (error instanceof Error && error.code === 'not-found') return t('op.stale')
      const message = error instanceof Error ? error.message : String(error)
      // git is never allowed to ask for a password here, so name the fix instead.
      return authBlocked(message) ? t('remote.auth', { message }) : message
    }

    /**
     * Read a project's saved commit-message draft.
     * @param {string} cwd - project directory.
     * @returns {string} saved text or an empty string.
     */
    function readDraft(cwd) {
      try {
        const value = window.localStorage.getItem('dsh-git-commit.draft.' + cwd)
        return typeof value === 'string' ? value : ''
      } catch {
        return ''
      }
    }

    /**
     * Persist or clear one project's draft.
     * @param {string} cwd - project directory.
     * @param {string} text - current message.
     */
    function writeDraft(cwd, text) {
      try {
        const key = 'dsh-git-commit.draft.' + cwd
        if (text === '') window.localStorage.removeItem(key)
        else window.localStorage.setItem(key, text)
      } catch {
        /* storage can be unavailable */
      }
    }

    /**
     * The language the panel is drawing in, for the AI draft's prompt.
     * @returns {'zh' | 'en'} the active locale, English when unknown.
     */
    function currentLanguage() {
      try {
        const active = localeRef?.getLocale?.()?.active ?? localeRef?.getSnapshot?.()?.active
        return active === 'zh' ? 'zh' : 'en'
      } catch {
        return 'en'
      }
    }

    /** Prefix of the per-project commit-message history. */
    const MSG_HISTORY_KEY = 'dsh-git-commit.msg-history.v1.'
    /** How many messages one project keeps. */
    const MSG_HISTORY_LIMIT = 20

    /**
     * The messages this project committed recently, newest first. Stored per
     * project like the draft, so switching projects never shows the wrong list.
     * @param {string} cwd - project directory.
     * @returns {Array<string>} saved messages; empty when there are none.
     */
    function readMessageHistory(cwd) {
      try {
        const raw = window.localStorage.getItem(MSG_HISTORY_KEY + cwd)
        if (typeof raw !== 'string' || raw === '') return []
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed
          .filter(item => typeof item === 'string' && item.trim() !== '')
          .slice(0, MSG_HISTORY_LIMIT)
      } catch {
        return []
      }
    }

    /**
     * Remember one committed message: newest first, duplicates dropped, the
     * list capped. An empty message (an amend that kept the old one) stores
     * nothing.
     * @param {string} cwd - project directory.
     * @param {string} text - the message that went into the commit.
     */
    function pushMessageHistory(cwd, text) {
      const trimmed = String(text ?? '').trim()
      if (cwd === '' || trimmed === '') return
      const rest = readMessageHistory(cwd).filter(item => item.trim() !== trimmed)
      try {
        window.localStorage.setItem(
          MSG_HISTORY_KEY + cwd,
          JSON.stringify([trimmed, ...rest].slice(0, MSG_HISTORY_LIMIT)),
        )
      } catch {
        /* storage can be unavailable */
      }
    }

    /**
     * Translate one file status kind.
     * @param {string} kind - host kind.
     * @param {function} t - translate function.
     * @returns {string} localized label.
     */
    function statusLabel(kind, t) {
      if (kind === 'added') return t('status.added')
      if (kind === 'deleted') return t('status.deleted')
      if (kind === 'renamed') return t('status.renamed')
      if (kind === 'untracked') return t('status.untracked')
      if (kind === 'conflict') return t('status.conflict')
      return t('status.modified')
    }

    /**
     * Split files into the tracked-changes and unversioned sections.
     * @param {Array<object>} files - status entries.
     * @returns {{ changes: Array<object>, unversioned: Array<object> }} the two groups.
     */
    function splitFiles(files) {
      const changes = []
      const unversioned = []
      for (const file of files) {
        if (file.kind === 'untracked') unversioned.push(file)
        else changes.push(file)
      }
      return { changes, unversioned }
    }

    /**
     * The last part of one repository-relative path.
     * @param {string} path - slash-separated path.
     * @returns {string} the file name.
     */
    function fileBaseName(path) {
      const parts = String(path ?? '').split('/')
      return parts[parts.length - 1] ?? ''
    }

    /**
     * Split a path around the first case-insensitive occurrence of the history
     * file filter. A filtered log lists every file the commit touched, so the
     * matched run is what explains why the commit is there at all.
     * @param {string} path - repository-relative path.
     * @param {string} filter - the path filter in force, not the box draft.
     * @returns {Array<{text: string, hit: boolean}>} one segment per part.
     */
    function pathMatchParts(path, filter) {
      const text = String(path ?? '')
      const needle = String(filter ?? '').trim()
      if (needle === '') return [{ text, hit: false }]
      const index = text.toLowerCase().indexOf(needle.toLowerCase())
      if (index < 0) return [{ text, hit: false }]
      const parts = []
      if (index > 0) parts.push({ text: text.slice(0, index), hit: false })
      parts.push({ text: text.slice(index, index + needle.length), hit: true })
      if (index + needle.length < text.length) {
        parts.push({ text: text.slice(index + needle.length), hit: false })
      }
      return parts
    }

    /**
     * The path a file has on disk: the repository root the Host reported plus
     * the repository-relative path, written with the separator that root
     * already uses so it pastes straight into a terminal.
     * @param {string} root - absolute repository root.
     * @param {string} path - repository-relative path with forward slashes.
     * @returns {string} the absolute path.
     */
    function absolutePath(root, path) {
      const base = String(root ?? '').replace(/[\\/]+$/, '')
      const parts = String(path ?? '').split('/').filter(part => part !== '' && part !== '.')
      if (base === '') return parts.join('/')
      const separator = base.includes('\\') ? '\\' : '/'
      return [base, ...parts].join(separator)
    }

    /**
     * Which entries one file row's context menu holds. IDEA's rule: an action
     * only appears when the file's own status can answer for it, so an
     * untracked file is deleted or ignored but never rolled back, and a
     * conflicted file offers the two sides git can settle it with.
     * @param {object} file - status entry.
     * @param {function} t - translate this plugin's dictionary.
     * @returns {Array<Array<{ id: string, label: string, danger: boolean }>>} menu groups.
     */
    function fileMenuGroups(file, t) {
      const groups = [[
        { id: 'copyName', label: t('file.copyName'), danger: false },
        { id: 'copyPath', label: t('file.copyPath'), danger: false },
      ]]
      const changes = []
      if (file.kind === 'untracked') {
        changes.push({ id: 'delete', label: t('file.delete'), danger: true })
        changes.push({ id: 'ignore', label: t('file.ignore'), danger: false })
      } else if (file.kind === 'conflict') {
        // git alone can settle a conflict; the panel offers both sides and
        // stages whichever one the user picks.
        changes.push({ id: 'acceptOurs', label: t('file.acceptOurs'), danger: false })
        changes.push({ id: 'acceptTheirs', label: t('file.acceptTheirs'), danger: false })
      } else {
        // A staged new file has nothing to discard but its own staging.
        changes.push({ id: 'rollback', label: t('file.rollback'), danger: true })
        if (file.kind === 'added') changes.push({ id: 'delete', label: t('file.delete'), danger: true })
      }
      if (changes.length > 0) groups.push(changes)
      // A file git has never seen has no history to read.
      if (file.kind !== 'untracked') {
        groups.push([{ id: 'history', label: t('file.history'), danger: false }])
      }
      return groups
    }

    /**
     * Where a menu opened at the pointer belongs, folded back inside the body
     * it lives in so a click near an edge still shows every entry.
     * @param {{ x: number, y: number }} point - where the menu was asked for.
     * @param {{ left: number, top: number, right: number, bottom: number }} bodyBox - the body it lives in.
     * @param {{ left: number, top: number }} rootBox - the panel it is positioned against.
     * @param {{ width: number, height: number }} size - the menu's own size.
     * @returns {{ left: number, top: number }} the point in panel coordinates.
     */
    function menuPlacement(point, bodyBox, rootBox, size) {
      const minLeft = bodyBox.left - rootBox.left + 8
      const minTop = bodyBox.top - rootBox.top + 8
      const maxLeft = Math.max(minLeft, bodyBox.right - rootBox.left - size.width - 8)
      const maxTop = Math.max(minTop, bodyBox.bottom - rootBox.top - size.height - 8)
      return {
        left: Math.max(minLeft, Math.min(point.x, maxLeft)),
        top: Math.max(minTop, Math.min(point.y, maxTop)),
      }
    }

    /**
     * Put a menu that opened at the pointer where it still fits, and hand its
     * first entry the focus so Escape works without a click.
     * @param {{ x: number, y: number } | null} point - where the menu was asked for.
     * @param {{ current: object | null }} menuRef - the menu box.
     * @param {{ current: object | null }} rootRef - the panel it is measured against.
     * @returns {void}
     */
    function placePointerMenu(point, menuRef, rootRef) {
      const menu = menuRef.current
      const body = menu === null || menu === undefined ? null : menu.parentElement
      const root = rootRef.current
      if (point === null || menu === null || body === null || root === null) return
      const placed = menuPlacement(
        point,
        body.getBoundingClientRect(),
        root.getBoundingClientRect(),
        { width: menu.offsetWidth, height: menu.offsetHeight },
      )
      menu.style.left = `${Math.round(placed.left)}px`
      menu.style.top = `${Math.round(placed.top)}px`
      const first = menu.querySelector('button:not([disabled])') ?? menu
      first.focus({ preventScroll: true })
    }

    /**
     * Build a sorted directory tree over one section's files. A directory whose
     * only child is another directory collapses into one "src/client" row.
     * @param {Array<object>} files - section entries.
     * @param {Set<string>} collapsedDirs - collapsed directory keys.
     * @returns {Array<{ depth: number, kind: string, label: string, key: string, files?: Array<object>, file?: object }>} rows.
     */
    function buildTree(files, collapsedDirs) {
      const root = { dirs: new Map(), files: [] }
      for (const file of files) {
        const parts = file.path.split('/')
        let node = root
        const walked = []
        for (let index = 0; index < parts.length - 1; index += 1) {
          const name = parts[index]
          walked.push(name)
          const key = walked.join('/')
          if (!node.dirs.has(name)) node.dirs.set(name, { dirs: new Map(), files: [], key, label: name })
          node = node.dirs.get(name)
        }
        node.files.push({ ...file, name: parts[parts.length - 1] })
      }
      const collect = node => {
        const out = [...node.files]
        for (const child of node.dirs.values()) out.push(...collect(child))
        return out
      }
      const chainOf = node => {
        let current = node
        const names = [node.label]
        while (current.files.length === 0 && current.dirs.size === 1) {
          current = [...current.dirs.values()][0]
          names.push(current.label)
        }
        return { label: names.join('/'), end: current }
      }
      const rows = []
      const walk = (node, depth) => {
        const dirNames = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b))
        for (const name of dirNames) {
          const child = node.dirs.get(name)
          const chain = chainOf(child)
          rows.push({ depth, kind: 'dir', label: chain.label, key: child.key, files: collect(chain.end) })
          if (!collapsedDirs.has(child.key)) walk(chain.end, depth + 1)
        }
        for (const file of node.files.sort((a, b) => a.name.localeCompare(b.name))) {
          rows.push({ depth, kind: 'file', label: file.name, key: file.path, file })
        }
      }
      walk(root, 0)
      return rows
    }

    /**
     * Status glyph shown before a path.
     * @param {object} file - file entry.
     * @returns {string} one-letter code.
     */
    function statusCode(file) {
      if (file.kind === 'untracked') return 'U'
      if (file.kind === 'conflict') return '!'
      if (file.kind === 'added') return 'A'
      if (file.kind === 'deleted') return 'D'
      if (file.kind === 'renamed') return 'R'
      return 'M'
    }

    /**
     * Read the Workspace roster without breaking the hook rules: a component
     * hook when the slot kit supplies one, otherwise the cached roster the
     * injected service keeps current.
     * @param {object} props - view props.
     * @returns {Array<object>} Workspace rows with `path` and `sessionIds`.
     */
    function workspaceItemsOf(props) {
      if (typeof props.useWorkspaces === 'function') return props.useWorkspaces(state => state.items)
      return workspaceItemsCache()
    }

    /**
     * Subscribe to the module-level Workspace rows.
     * @returns {Array<object>} current rows.
     */
    function workspaceItemsCache() {
      const [rows, setRows] = useState(() => workspaceRowsRef.slice())
      useEffect(() => {
        const listener = () => setRows(workspaceRowsRef.slice())
        workspaceRowsListeners.add(listener)
        listener()
        return () => workspaceRowsListeners.delete(listener)
      }, [])
      return rows
    }

    /**
     * One hover tooltip for the whole panel, drawn inside the panel's own box.
     *
     * A pure-CSS tip hung under its own button, so anything near a panel edge
     * came out clipped by `overflow:hidden`, and a long hint never fit at all.
     * This layer reads `data-tip` off whatever the pointer is over and places a
     * single node under it, clamped to the panel and flipped above when there is
     * no room below.
     * @param {{ current: object | null }} rootRef - the panel root the tip lives in.
     * @returns {{ tipHandlers: object, tipNode: React.ReactNode }} root props and the node.
     */
    function useTipLayer(rootRef) {
      const [tip, setTip] = useState(null)
      const tipRef = useRef(null)
      const shownRef = useRef(null)
      /**
       * Aim the tip at one element, or hide it when the target says nothing.
       * @param {object | null} node - the `[data-tip]` element under the pointer.
       */
      const aim = useCallback(node => {
        if (node === shownRef.current) return
        shownRef.current = node
        const root = rootRef.current
        if (node === null || root === null) { setTip(null); return }
        const box = node.getBoundingClientRect()
        const limit = root.getBoundingClientRect()
        setTip({
          text: node.dataset.tip,
          x: box.left + box.width / 2 - limit.left,
          above: box.top - limit.top,
          below: box.bottom - limit.top + 6,
        })
      }, [rootRef])
      const tipHandlers = useMemo(() => ({
        onPointerOver: event => aim(event.target?.closest?.('[data-tip]') ?? null),
        onPointerLeave: () => aim(null),
        onPointerDown: () => aim(null),
        onFocus: event => aim(event.target?.closest?.('[data-tip]') ?? null),
        onBlur: () => aim(null),
      }), [aim])
      // Scrolling would leave the tip hanging over content it no longer names.
      useEffect(() => {
        const root = rootRef.current
        if (root === null) return
        const hide = () => aim(null)
        root.addEventListener('scroll', hide, true)
        return () => root.removeEventListener('scroll', hide, true)
      }, [aim, rootRef])
      // The node's own size is only known once painted, so the clamp runs here.
      useLayoutEffect(() => {
        const node = tipRef.current
        const root = rootRef.current
        if (node === null || root === null || tip === null) return
        const room = root.clientWidth - 12
        const left = Math.max(6, Math.min(tip.x - node.offsetWidth / 2, Math.max(6, room - node.offsetWidth)))
        const fits = tip.below + node.offsetHeight <= root.clientHeight - 6
        node.style.left = `${Math.round(left)}px`
        node.style.top = `${Math.round(fits ? tip.below : Math.max(6, tip.above - node.offsetHeight - 6))}px`
      }, [tip, rootRef])
      const tipNode = tip === null ? null : h('div', {
        ref: tipRef,
        className: 'dshgc-tip-layer',
        style: { left: `${Math.round(tip.x)}px`, top: `${Math.round(tip.below)}px` },
        role: 'tooltip',
      }, tip.text)
      return { tipHandlers, tipNode }
    }

    /**
     * The global Changes panel.
     * @param {object} props - slot runtime props plus the injected translate seat.
     * @returns {React.ReactNode} panel.
     */
    function GitCommitPanel(props) {
      return h(ViewBoundary, null, h(GitCommitView, props))
    }

    /**
     * Small error boundary so a render failure shows a message instead of a
     * blank view slot (the host otherwise swaps in nothing).
     */
    class ViewBoundary extends Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error) {
        console.error('dsh-git-commit: view crashed', error)
      }

      render() {
        if (this.state.error !== null) {
          return h('div', { className: 'dshgc-root' },
            h('style', null, CSS),
            h('div', { className: 'dshgc-banner dshgc-banner-error' },
              'dsh-git-commit crash: ' + (this.state.error?.message ?? String(this.state.error))),
          )
        }
        return this.props.children
      }
    }

    /**
     * The Session this view belongs to. The view slot passes its scope target
     * as `owner`, whose `sessionId` is the bound Session; `props.sessionId`
     * exists on scopes that hand the standard kit to the component.
     * @param {object} props - view props.
     * @returns {string} Session id, or an empty string while unknown.
     */
    function resolveSessionId(props) {
      const candidates = [
        props.sessionId,
        props.handles?.sessionId,
        props.owner?.sessionId,
        props.owner?.id,
        props.inject?.sessionId,
        props.viewSessionId,
      ]
      for (const value of candidates) {
        if (typeof value === 'string' && value !== '') return value
      }
      const fallback = activeSessionId()
      return typeof fallback === 'string' ? fallback : ''
    }

    /**
     * One horizontal drag. The pointer paints straight onto the element once per
     * frame and only the final position reaches React: a list holding thousands
     * of rows cannot afford a re-render per mousemove, which is what made the
     * divider stutter. The page locks its cursor and stops selecting text until
     * the pointer is up.
     * @param {number} startX - where the press landed, so a click keeps the width.
     * @param {(clientX: number) => void} onMove - paint one pointer position.
     * @param {(clientX: number) => void} onStop - commit where the drag ended.
     * @param {{ current: boolean }} draggingRef - flag the poll waits out.
     */
    function dragHorizontally(startX, onMove, onStop, draggingRef) {
      let lastX = startX
      let pending = 0
      const paint = () => { pending = 0; onMove(lastX) }
      /** @param {MouseEvent} moveEvent - the pointer moving. */
      const move = (moveEvent) => {
        lastX = moveEvent.clientX
        // Several events can land in one frame; the screen only repaints once.
        if (pending === 0) pending = window.requestAnimationFrame(paint)
      }
      const stop = () => {
        if (pending !== 0) { window.cancelAnimationFrame(pending); onMove(lastX) }
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', stop)
        draggingRef.current = false
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        onStop(lastX)
      }
      draggingRef.current = true
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', stop)
    }

    /**
     * The diff pane's whole working machinery — the always-editable working-tree
     * body, its debounced autosave, the gutter, the mirrored vertical scroll and
     * the draggable splitter — in one hook, so the inline preview column and the
     * external diff tab run the exact same code.
     * @param {object} options - view context.
     * @param {string} options.cwd - project directory the writes go to.
     * @param {function} options.t - translate this plugin's dictionary.
     * @param {object | null} options.preview - the preview state being shown.
     * @param {{ current: boolean }} options.draggingRef - shared drag flag.
     * @param {(text: string) => void} options.onWriteError - surface a failed write.
     * @returns {object} the refs, state and handlers `renderPreview` consumes.
     */
    function useDiffEditor({ cwd, t, preview, draggingRef, onWriteError }) {
      /** Working-tree pane autosave badge: idle | saving | saved. */
      const [saveState, setSaveState] = useState('idle')
      /** Width share of the left diff pane, 0.2 – 0.8. */
      const [splitRatio, setSplitRatio] = useState(0.5)
      const diffBoxRef = useRef(null)
      const leftPaneRef = useRef(null)
      const rightPaneRef = useRef(null)
      /** The always-editable working-tree body and its line-number gutter. */
      const editBodyRef = useRef(null)
      const editGutterRef = useRef(null)
      const editTimerRef = useRef(0)
      /** Last text written to disk, so a no-op save is skipped. */
      const lastSavedRef = useRef('')
      const previewRef = useRef(null)
      previewRef.current = preview
      const syncingScrollRef = useRef(false)

      /**
       * Current working-tree text as typed in the editable body. Placeholder
       * islands (deleted lines, hunk headers) are not file lines and are
       * skipped; a block holding soft newlines counts as that many lines.
       * @returns {string | null} the file text, or null with no body mounted.
       */
      const bodyText = () => {
        const body = editBodyRef.current
        if (body === null) return null
        const parts = []
        for (const child of body.children) {
          if (child.getAttribute('contenteditable') === 'false') continue
          parts.push(...child.textContent.split('\n'))
        }
        return parts.join('\n')
      }

      /** Repaint the gutter numbers from the body's current blocks. */
      const syncGutter = useCallback(() => {
        const body = editBodyRef.current
        const gutter = editGutterRef.current
        if (body === null || gutter === null) return
        const cells = []
        let number = 0
        for (const child of body.children) {
          if (child.getAttribute('contenteditable') === 'false') {
            cells.push('')
            continue
          }
          const pieces = child.textContent.split('\n').length
          for (let k = 0; k < pieces; k += 1) {
            number += 1
            cells.push(String(number))
          }
        }
        gutter.innerHTML = cells.map(cell => `<div class="dshgc-gutter-cell">${cell}</div>`).join('')
      }, [])

      /**
       * Write the typed pane text back to the working tree when it changed.
       * @returns {Promise<void>} settles after the write attempt.
       */
      const flushSave = useCallback(async () => {
        const shown = previewRef.current
        if (shown === null || shown.loading === true || shown.error !== undefined) return
        // A historical preview describes a commit, not the working tree.
        if (shown.readOnly === true) return
        if (shown.truncated === true || shown.kind === 'binary' || shown.kind === 'tooLarge') return
        if (!hasWorkingTreeContent(Array.isArray(shown.rows) ? shown.rows : [])) return
        const content = bodyText()
        if (content === null || content === lastSavedRef.current) return
        setSaveState('saving')
        try {
          await api('write', { cwd, path: shown.path, content })
          lastSavedRef.current = content
          setSaveState('saved')
          window.setTimeout(() => setSaveState(previous => (previous === 'saved' ? 'idle' : previous)), 1600)
        } catch (error) {
          setSaveState('idle')
          onWriteError(t('error.write', { message: error instanceof Error ? error.message : String(error) }))
        }
      }, [cwd, t, onWriteError])
      const flushSaveRef = useRef(flushSave)
      flushSaveRef.current = flushSave

      /** Typing renumbers the gutter at once and schedules the debounced write. */
      const onEditInput = useCallback(() => {
        // Word marks describe the text as it was diffed, so the line being
        // typed on loses them rather than going on showing a stale range.
        const block = editedBlock()
        if (block !== null) block.querySelectorAll('.dshgc-word').forEach(node => node.removeAttribute('class'))
        syncGutter()
        window.clearTimeout(editTimerRef.current)
        editTimerRef.current = window.setTimeout(() => { void flushSave() }, 800)
      }, [flushSave, syncGutter])

      /**
       * Drag the divider between the two versions. The panes always fill the
       * pane width, so only their ratio changes — never a page-level scroll.
       * @param {React.MouseEvent} event - mousedown on the splitter.
       */
      const startSplitDrag = useCallback((event) => {
        const box = diffBoxRef.current
        if (box === null) return
        event.preventDefault()
        const rect = box.getBoundingClientRect()
        const share = clientX => Math.min(0.8, Math.max(0.2, (clientX - rect.left) / rect.width))
        dragHorizontally(
          event.clientX,
          clientX => { box.style.setProperty('--dshgc-left-share', `${(share(clientX) * 100).toFixed(2)}%`) },
          clientX => { setSplitRatio(share(clientX)) },
          draggingRef,
        )
      }, [draggingRef])

      /**
       * Mirror vertical scrolling between the two versions so the rows stay
       * side by side; horizontal scrolling stays independent.
       * @param {string} side - which pane moved.
       * @param {React.UIEvent} event - scroll event.
       */
      const syncPaneScroll = useCallback((side, event) => {
        // The connector column lives outside the scroll containers, so it
        // follows the panes through a variable the drag and the rails share.
        const box = diffBoxRef.current
        if (box !== null) box.style.setProperty('--dshgc-scroll-y', `${event.currentTarget.scrollTop}px`)
        if (syncingScrollRef.current) return
        const source = event.currentTarget
        const other = side === 'left' ? rightPaneRef.current : leftPaneRef.current
        if (other === null) return
        syncingScrollRef.current = true
        other.scrollTop = source.scrollTop
        window.requestAnimationFrame(() => { syncingScrollRef.current = false })
      }, [])

      // A file opens on its first change: both versions are scrolled by the
      // same amount, so the columns start on the same line.
      useEffect(() => {
        if (preview === null || preview.loading === true || preview.error !== undefined) return
        const rows = Array.isArray(preview.rows) ? preview.rows : []
        const firstChange = rows.findIndex(row => row.type === 'add' || row.type === 'del' || row.type === 'mod')
        const target = firstChange > 0 ? firstChange : 0
        window.requestAnimationFrame(() => {
          for (const pane of [leftPaneRef.current, rightPaneRef.current]) {
            if (pane === null || pane === undefined) continue
            pane.scrollTop = Math.max(0, target * 18 - pane.clientHeight / 2 + 18)
          }
        })
      }, [preview])

      // The gutter numbers come from the body's blocks, so every freshly
      // painted preview needs one gutter pass once its DOM exists.
      useEffect(() => {
        const id = window.requestAnimationFrame(() => { syncGutter() })
        return () => { window.cancelAnimationFrame(id) }
      }, [preview, cwd, syncGutter])

      // Leaving the view must not lose typed text: flush on the way out.
      useEffect(() => () => {
        window.clearTimeout(editTimerRef.current)
        void flushSaveRef.current()
      }, [])

      return {
        saveState, setSaveState, splitRatio, diffBoxRef, leftPaneRef, rightPaneRef,
        editBodyRef, editGutterRef, editTimerRef, lastSavedRef,
        flushSave, onEditInput, startSplitDrag, syncPaneScroll,
      }
    }

    function GitCommitView(props) {
      const { t } = props
      const sessionId = resolveSessionId(props)
      const sessionCwd = sessionId === '' ? '' : cwdOfSession(sessionId)
      // Workspace membership straight from the Client Workspace registry. The
      // list snapshot carries `path`; it is the only authoritative mapping from
      // a Session to the folder the user opened as a workspace. The standard
      // hook is used when the slot kit provides it, else the service.
      const workspaceItems = workspaceItemsOf(props)
      const tabWorkspaceRoot = useMemo(() => {
        const items = Array.isArray(workspaceItems) ? workspaceItems : []
        for (const item of items) {
          const inList = Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId)
          if (!inList) continue
          const path = typeof item.path === 'string' ? item.path : item.directory
          if (typeof path === 'string' && path !== '') return path
        }
        return undefined
      }, [workspaceItems, sessionId])
      const scanRoot = tabWorkspaceRoot ?? (sessionId === '' ? undefined : workspaceRootOfSession(sessionId))
      const [, bumpDiscovery] = useState(0)
      useEffect(() => subscribeViewWakeup(() => {
        // Wake-ups double as retries: a root whose first scan failed or came
        // back empty gets refreshed once the catalog is known to exist. The
        // tab's own workspace root is rescanned too, because membership can
        // disagree with the Session row while the registry catches up.
        for (const root of new Set([scanRoot, tabWorkspaceRoot, sessionCwd].filter(root => typeof root === 'string' && root !== ''))) {
          if (discoveryRecords.get(root)?.value !== undefined) continue
          void discoverWorkspace(root, false)
        }
        bumpDiscovery(tick => tick + 1)
      }), [scanRoot, tabWorkspaceRoot])
      const discoveryRecord = scanRoot === undefined ? undefined : discoverySource(scanRoot)
      const sessionRecord = sessionCwd === '' || sessionCwd === scanRoot ? undefined : discoverySource(sessionCwd)
      useEffect(() => {
        if (discoveryRecord === undefined) return undefined
        return discoveryRecord.subscribe(() => bumpDiscovery(tick => tick + 1))
      }, [discoveryRecord])
      useEffect(() => {
        if (sessionRecord === undefined) return undefined
        return sessionRecord.subscribe(() => bumpDiscovery(tick => tick + 1))
      }, [sessionRecord])
      const discovered = discoveryRecord?.getSnapshot()
      const sessionDiscovered = sessionRecord?.getSnapshot()
      const projectOptions = useMemo(() => {
        // The workspace folder and the Session's own folder are always
        // candidates; discovery adds every nested repository beneath them.
        const options = []
        const add = (path, name) => {
          const value = typeof path === 'string' ? path.replace(/\/+$/, '') : ''
          if (value === '' || options.some(option => option.path === value)) return
          options.push({ path: value, name: name ?? value.split('/').filter(Boolean).pop() ?? value })
        }
        add(tabWorkspaceRoot ?? workspaceRootOfSession(sessionId))
        add(sessionCwd)
        for (const repo of [...(sessionDiscovered?.repos ?? []), ...(discovered?.repos ?? [])]) add(repo.path, repo.name)
        return options
      }, [discovered, sessionDiscovered, sessionId, sessionCwd, tabWorkspaceRoot])
      const [cwd, setCwd] = useState('')
      const mountedSessionRef = useRef(sessionId)
      if (mountedSessionRef.current !== sessionId) {
        mountedSessionRef.current = sessionId
        manualPickRef.current = false
      }
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(false)
      const [loadError, setLoadError] = useState('')
      const [selected, setSelected] = useState(() => new Set())
      const [selectedPath, setSelectedPath] = useState('')
      /** Width of the file list in px, or null while the CSS default holds. */
      const [listWidth, setListWidth] = useState(null)
      /** The panel root, measured so the layout can react to its own seat. */
      const rootRef = useRef(null)
      // One tooltip for the whole panel: the buttons keep `data-tip`, this layer
      // draws it where it cannot be clipped by the panel's own overflow.
      const { tipHandlers, tipNode } = useTipLayer(rootRef)
      /** The branch pill and its popup together, for the outside-click close. */
      const branchWrapRef = useRef(null)
      /** The header settings wrap, for the outside-click close. */
      const settingsWrapRef = useRef(null)
      /** The branch list, the row the submenu belongs to, and the submenu itself. */
      const branchPopRef = useRef(null)
      const branchRowRef = useRef(null)
      const branchSubRef = useRef(null)
      /** True while the seat is too narrow for the side-by-side split. */
      const [narrow, setNarrow] = useState(false)
      const splitRef = useRef(null)
      /** True while a divider is under the pointer, so the poll can wait out the drag. */
      const draggingRef = useRef(false)
      const flushSaveRef = useRef(null)
      const [preview, setPreview] = useState(null)
      const [message, setMessage] = useState('')
      // Amending rewrites the last commit; its checkbox lives by the message.
      const [amend, setAmend] = useState(false)
      /** The recent-messages dropdown beside the commit box. */
      const [msgHistoryOpen, setMsgHistoryOpen] = useState(false)
      /** Its rows, read from storage at open time. */
      const [msgHistory, setMsgHistory] = useState([])
      const msgHistoryWrapRef = useRef(null)
      const [busy, setBusy] = useState(false)
      // The AI draft runs on its own flag: it must not lock the commit box,
      // and a second click while it runs stands the call down.
      const [generating, setGenerating] = useState(false)
      const generateAbortRef = useRef(null)
      // The AI split dialog keeps its own draft: batches, editable messages,
      // moved units. `phase` is loading/ready/running/stopped/error.
      const [splitDialog, setSplitDialog] = useState(null)
      const splitAbortRef = useRef(null)
      // Blocks the user ticked OFF for the previewed file, by file path. The
      // default is every block in, so an untouched panel commits whole files.
      const [excludedHunks, setExcludedHunks] = useState(() => new Map())
      const excludedHunksRef = useRef(excludedHunks)
      excludedHunksRef.current = excludedHunks
      const [notice, setNotice] = useState(null)
      // The diff pane's editing, scroll sync and splitter live in one hook so
      // the external diff tab runs the exact same machinery as the inline one.
      const showDiffError = useCallback(text => setNotice({ kind: 'error', text }), [])
      const {
        saveState, setSaveState, splitRatio, diffBoxRef, leftPaneRef, rightPaneRef,
        editBodyRef, editGutterRef, editTimerRef, lastSavedRef,
        flushSave, onEditInput, startSplitDrag, syncPaneScroll,
      } = useDiffEditor({ cwd, t, preview, draggingRef, onWriteError: showDiffError })
      flushSaveRef.current = flushSave
      const [draftCwd, setDraftCwd] = useState('')
      const [prefs, setPrefs] = useState(readPrefs)
      const prefsRef = useRef(prefs)
      prefsRef.current = prefs
      // Every write — this panel's controls or a diff tab's seat switcher —
      // lands through writePrefs; the subscription keeps this state in step.
      useEffect(() => subscribePrefs(next => setPrefs(next)), [])
      /** Which seat this panel instance is mounted into (the wrapper says so). */
      const seat = props.seat === 'sidebar' ? 'sidebar' : 'tab'
      /** Whether the right-sidebar services exist to host an external diff. */
      const [diffSeatReady, setDiffSeatReady] = useState(diffSeatController !== null)
      useEffect(() => subscribeDiffSeat(() => setDiffSeatReady(diffSeatController !== null)), [])
      /** The settings form behind 面板位置, live once the settings service arrives. */
      const [placementFormReady, setPlacementFormReady] = useState(placementForm !== null)
      useEffect(() => subscribePlacementForm(() => setPlacementFormReady(placementForm !== null)), [])
      // The callbacks re-key on the form's arrival so the store subscription
      // is established (or dropped) the moment the service appears or goes.
      const subscribePlacement = useCallback(listener => (
        placementForm === null ? () => {} : placementForm.subscribe(listener)
      ), [placementFormReady])
      const readPlacementForm = useCallback(() => (
        placementForm === null ? null : placementForm.getSnapshot()
      ), [placementFormReady])
      const placementSnapshot = useSyncExternalStore(subscribePlacement, readPlacementForm, readPlacementForm)
      /** Placement a popover write is crossing the wire, or '' once none is. */
      const [placementPending, setPlacementPending] = useState('')
      /** Whether the popover can offer 面板位置, and what its select shows. */
      const placementReady = placementSnapshot !== null && placementSnapshot.status === 'ready'
      const placementShown = placementPending !== ''
        ? placementPending
        : placementSnapshot?.value?.placement === 'sidebar' ? 'sidebar' : 'tab'
      const placementDisabled = placementSnapshot?.writable === false || placementPending !== ''
      /** The diff lives outside the panel: the inline preview column stands down. */
      const externalDiff = prefs.diffPlacement !== 'inline' && diffSeatReady
      const externalDiffRef = useRef(externalDiff)
      externalDiffRef.current = externalDiff
      const [groupByDir, setGroupByDir] = useState(true)
      const [collapsedDirs, setCollapsedDirs] = useState(() => new Set())
      /** Group keys ('changes' | 'unversioned') the user folded away. */
      const [collapsedSections, setCollapsedSections] = useState(() => new Set())
      const [settingsOpen, setSettingsOpen] = useState(false)
      const [rollbackTarget, setRollbackTarget] = useState(null)
      /** Whether the IDEA-style branch popup is open. */
      const [branchOpen, setBranchOpen] = useState(false)
      /** The host's `branches` answer, or null while it has never loaded. */
      const [branchData, setBranchData] = useState(null)
      const [branchLoading, setBranchLoading] = useState(false)
      const [branchQuery, setBranchQuery] = useState('')
      /** The one branch row whose action list is unfolded, `kind:name`. */
      const [branchExpanded, setBranchExpanded] = useState('')
      /** Remote names whose branch folder is folded in the branch popup. */
      const [collapsedRemotes, setCollapsedRemotes] = useState(() => new Set())
      /** The open popup dialog: prompt, confirm, compare, or remotes. */
      const [dialog, setDialog] = useState(null)
      /** The dialog as it stands now, for callbacks that re-read it after a field edit. */
      const dialogRef = useRef(null)
      dialogRef.current = dialog
      /** Guards against an older push preview overwriting a newer one. */
      const pushPreviewTokenRef = useRef(0)
      /** Whether the body shows the commit history instead of the working tree. */
      const [historyOpen, setHistoryOpen] = useState(false)
      const historyOpenRef = useRef(false)
      /** The commit list: { loading, loadingMore, error, commits, hasMore }, or null. */
      const [history, setHistory] = useState(null)
      /** The selected commit's short hash, and its detail payload. */
      const [historyHash, setHistoryHash] = useState('')
      const [commitDetail, setCommitDetail] = useState(null)
      /** The history row's context menu: commit hash plus the viewport point it opened at. */
      const [commitMenu, setCommitMenu] = useState(null)
      const commitMenuRef = useRef(null)
      /** The file row's context menu: the entry it belongs to and the point it opened at. */
      const [fileMenu, setFileMenu] = useState(null)
      const fileMenuRef = useRef(null)
      /** The file the history view is filtered to, '' for the whole log. */
      const [fileHistoryPath, setFileHistoryPath] = useState('')
      const historyTokenRef = useRef(0)
      const detailTokenRef = useRef(0)
      /** IDEA-style log filters sent to the host: ref / author / date preset / path. */
      const [historyFilters, setHistoryFilters] = useState({ ref: '', author: '', since: '', path: '' })
      const historyFiltersRef = useRef(historyFilters)
      historyFiltersRef.current = historyFilters
      /** Whether the history branch filter's popup is open. */
      const [histBranchOpen, setHistBranchOpen] = useState(false)
      const [histBranchQuery, setHistBranchQuery] = useState('')
      /** The filter pill and its popup together, for the outside-click close. */
      const histBranchWrapRef = useRef(null)
      /** Client-side text-or-hash search over the loaded commits. */
      const [historyQuery, setHistoryQuery] = useState('')
      /** Path filter draft, applied on Enter/blur so typing is not a git call each key. */
      const [historyPathDraft, setHistoryPathDraft] = useState('')
      /** Every author on the current ref, for the user filter's options. */
      const [historyAuthors, setHistoryAuthors] = useState([])
      /** One sync/branch operation running; the panel is busy while it lasts. */
      const [opBusy, setOpBusy] = useState(false)
      /** What the running operation is called, for the progress band. */
      const [opLabel, setOpLabel] = useState('')
      /** The in-flight sync/branch call, so the progress band can hang up on it. */
      const opAbortRef = useRef(null)
      const autoSelectRef = useRef(true)
      /** Set while the panel should preview the first changed file by itself. */
      const autoPreviewRef = useRef(true)
      /** Latest preview opener, for callers defined earlier in the component. */
      const openPreviewRef = useRef(null)
      const manualPickRef = useRef(false)
      const allCheckRef = useRef(null)
      const busyRef = useRef(false)
      const requestRef = useRef(0)
      const diffTokenRef = useRef(0)
      const textareaRef = useRef(null)

      // A Session switch changes what the panel is about; a split draft read
      // from the previous one must not survive it.
      useEffect(() => {
        splitAbortRef.current?.abort()
        splitAbortRef.current = null
        setSplitDialog(null)
      }, [sessionId])

      // The right-sidebar seat is far narrower than the conversation band, so
      // the split follows the panel's own width, not the viewport's.
      useEffect(() => {
        const el = rootRef.current
        if (el === null || typeof ResizeObserver !== 'function') return undefined
        const measure = () => setNarrow(el.clientWidth < NARROW_PX)
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(el)
        return () => observer.disconnect()
      }, [])

      const switchProject = useCallback((next) => {
        if (next === '' || next === cwd) return
        // Text typed into the previous project's pane belongs on disk first.
        window.clearTimeout(editTimerRef.current)
        void flushSaveRef.current?.()
        // The external diff belongs to the previous project too.
        notifyDiffStale(cwd)
        // Drop every value derived from the previous directory before its
        // status can be mistaken for this one.
        requestRef.current += 1
        diffTokenRef.current += 1
        historyTokenRef.current += 1
        detailTokenRef.current += 1
        autoSelectRef.current = readPrefs().selectByDefault
        autoPreviewRef.current = true
        setLoading(true)
        setData(null)
        setLoadError('')
        setSelected(new Set())
        setSelectedPath('')
        setPreview(null)
        setNotice(null)
        // The history belongs to the previous repository; start closed.
        historyOpenRef.current = false
        setHistoryOpen(false)
        setHistory(null)
        setHistoryHash('')
        setCommitDetail(null)
        setCommitMenu(null)
        setFileMenu(null)
        setHistoryQuery('')
        setHistoryPathDraft('')
        setFileHistoryPath('')
        historyFiltersRef.current = { ref: '', author: '', since: '', path: '' }
        setHistoryFilters(historyFiltersRef.current)
        setHistoryAuthors([])
        // A split draft belongs to the repository it was read from; carrying it
        // into another project could commit the wrong paths.
        splitAbortRef.current?.abort()
        splitAbortRef.current = null
        setSplitDialog(null)
        setCwd(next)
      }, [cwd])

      // The bound Session's own repository wins; otherwise the first project
      // found under its workspace. A manual pick inside this tab holds until
      // the Session changes.
      useEffect(() => {
        const options = projectOptions
        if (options.length === 0) return
        // A Session opened at the workspace root picks the first discovered
        // repository; one opened inside a sub-project picks that sub-project.
        const discoveredPaths = new Set([
          ...(sessionDiscovered?.repos ?? []).map(repo => repo.path),
          ...(discovered?.repos ?? []).map(repo => repo.path),
        ])
        const preferred = discoveredPaths.has(sessionCwd)
          ? sessionCwd
          : (sessionDiscovered?.repos?.[0]?.path ?? discovered?.repos?.[0]?.path ?? options[0].path)
        if (manualPickRef.current === true) {
          // A manual pick that is no longer valid falls back to the preferred
          // project so the body is never empty.
          if (!options.some(option => option.path === cwd)) switchProject(preferred)
          return
        }
        if (preferred === cwd) return
        switchProject(preferred)
      }, [projectOptions, discovered, sessionDiscovered, sessionCwd, cwd, switchProject])

      // The draft belongs to the project, not to the mounted panel.
      useEffect(() => {
        setMessage(cwd === '' ? '' : readDraft(cwd))
        setDraftCwd(cwd)
      }, [cwd])

      useEffect(() => {
        if (cwd === '' || draftCwd !== cwd) return
        writeDraft(cwd, message)
      }, [cwd, message, draftCwd])

      const refresh = useCallback(async (options = {}) => {
        if (cwd === '') { setData(null); setLoading(false); setLoadError(''); return }
        const generation = requestRef.current + 1
        requestRef.current = generation
        if (options.silent !== true) setLoading(true)
        try {
          const next = await api('status', { cwd, sessionId })
          if (requestRef.current !== generation) return
          setData({ ...next, cwd })
          setLoadError('')
          const files = Array.isArray(next.files) ? next.files : []
          // The IDE opens the first change by itself; so does this panel.
          // The history view owns the right pane, so it is left alone. An
          // external diff waits for an explicit double click instead of
          // popping a sidebar or window open on every project.
          if (autoPreviewRef.current && files.length > 0 && historyOpenRef.current !== true && externalDiffRef.current !== true) {
            autoPreviewRef.current = false
            void openPreviewRef.current?.(files[0])
          }
          if (autoSelectRef.current) {
            // Select every file once when the project opens, then stop:
            // files that appear later must not be committed unseen.
            autoSelectRef.current = false
            setSelected(new Set(files.map(file => file.path)))
          } else {
            setSelected(previous => {
              const keep = new Set()
              for (const file of files) if (previous.has(file.path)) keep.add(file.path)
              return keep
            })
          }
        } catch (error) {
          if (requestRef.current !== generation) return
          setLoadError(error instanceof Error ? error.message : String(error))
        } finally {
          if (requestRef.current === generation && options.silent !== true) setLoading(false)
        }
      }, [cwd])

      useEffect(() => { void refresh() }, [refresh])

      useEffect(() => {
        if (cwd === '' || prefs.autoRefresh !== true) return undefined
        const timer = window.setInterval(() => {
          if (document.visibilityState !== 'visible' || busyRef.current) return
          // A refresh mid-drag would rebuild the whole list under the pointer.
          if (draggingRef.current) return
          if (requestRef.current === 0) return
          void refresh({ silent: true })
        }, POLL_MS)
        const onFocus = () => { if (!busyRef.current && !draggingRef.current) void refresh({ silent: true }) }
        window.addEventListener('focus', onFocus)
        return () => {
          window.clearInterval(timer)
          window.removeEventListener('focus', onFocus)
        }
      }, [cwd, refresh, prefs.autoRefresh])

      const view = data !== null && data.cwd === cwd ? data : null
      const files = Array.isArray(view?.files) ? view.files : []
      const selectedFiles = files.filter(file => selected.has(file.path))
      const allSelected = files.length > 0 && selectedFiles.length === files.length
      const partiallySelected = selectedFiles.length > 0 && !allSelected
      const canCommit = !busy && !opBusy && !loading && view !== null
        && (amend === true || (selectedFiles.length > 0 && message.trim() !== ''))
      // The commit box only appears when there is something to fold into a
      // commit — or, while amending, into the last one.
      const showCommitBox = files.length > 0 || amend === true

      useEffect(() => {
        if (allCheckRef.current !== null) {
          allCheckRef.current.indeterminate = partiallySelected
        }
      }, [partiallySelected])

      /**
       * Hand one diff to the external seat, remembering the tab so a commit or
       * project switch can close the stale view again.
       * @param {object} params - navigation payload for the diff tab.
       * @returns {boolean} whether the seat took it.
       */
      const routeDiff = useCallback((params) => {
        return sendDiffToSeat(diffSeatController, DIFF_ADDRESS, params, prefs.diffPlacement === 'float')
      }, [prefs.diffPlacement])

      /**
       * Show one file's change on the right: a two-column diff for a tracked
       * file, or the whole content for an untracked one. The working-tree side
       * arrives ready to type in; its text is read back for the autosave, so
       * the file content is fetched alongside the diff. With 文件比对位置 set
       * to an external seat, the diff opens there instead and the inline
       * column stays empty.
       * @param {object} file - status entry.
       */
      const clearHunkExclusions = useCallback((path) => {
        setExcludedHunks(current => (current.has(path) ? new Map() : current))
      }, [])

      /**
       * Tick one change block of the open preview in or out of the commit.
       * @param {string} path - the file the block belongs to.
       * @param {number} id - block id from the Host's `-U0` hunk list.
       */
      const toggleHunkBlock = useCallback((path, id) => {
        setExcludedHunks(current => {
          const next = new Map(current)
          const off = new Set(next.get(path) ?? [])
          if (off.has(id)) off.delete(id)
          else off.add(id)
          if (off.size === 0) next.delete(path)
          else next.set(path, off)
          return next
        })
      }, [])

      const openPreview = useCallback(async (file) => {
        const token = diffTokenRef.current + 1
        diffTokenRef.current = token
        // Anything typed into the previous file's pane belongs on disk first.
        await flushSave()
        if (diffTokenRef.current !== token) return
        setSelectedPath(file.path)
        window.clearTimeout(editTimerRef.current)
        setSaveState('idle')
        if (externalDiff) {
          setPreview(null)
          routeDiff({ mode: 'file', cwd, path: file.path, origPath: file.origPath ?? null })
          return
        }
        setPreview({ loading: true, path: file.path })
        clearHunkExclusions(file.path)
        try {
          const [result, read] = await Promise.all([
            api('preview', { cwd, path: file.path, origPath: file.origPath }),
            api('read', { cwd, path: file.path }).catch(() => null),
          ])
          if (diffTokenRef.current !== token) return
          const rows = Array.isArray(result.rows) ? result.rows : []
          let lastNo = 0
          for (const row of rows) {
            if (typeof row.newNo === 'number' && row.newNo > lastNo) lastNo = row.newNo
          }
          const content = read !== null && typeof read.content === 'string' ? read.content : null
          lastSavedRef.current = content ?? ''
          // git drops trailing blank context lines; the file still has them.
          const extra = content === null ? 0 : Math.max(0, content.split('\n').length - lastNo)
          setPreview({ ...result, loading: false, extraLines: extra })
        } catch (error) {
          if (diffTokenRef.current !== token) return
          setPreview({ path: file.path, error: error instanceof Error ? error.message : String(error), rows: [] })
        }
      }, [cwd, flushSave, externalDiff, routeDiff, setSaveState])
      openPreviewRef.current = openPreview

      /**
       * What a plain click on a file row does once the diff lives in an
       * external seat: mark the row and leave the window closed until a
       * double click asks for it.
       * @param {object} file - status entry.
       */
      const clickFileRow = useCallback((file) => {
        // Drop any stale inline preview; the seat is the only diff now.
        setPreview(null)
        setSelectedPath(file.path)
      }, [])

      /**
       * Load one page of the commit history. Skip 0 replaces the list; a later
       * skip appends the next page under it.
       * @param {number} [skip] - how many commits the list already holds.
       * @returns {Promise<Array<object>>} the commits this page answered with.
       */
      const loadHistory = useCallback(async (skip = 0) => {
        if (cwd === '') return []
        const token = historyTokenRef.current + 1
        historyTokenRef.current = token
        const filters = historyFiltersRef.current
        setHistory(previous => (skip === 0
          ? { loading: true, loadingMore: false, error: '', commits: [], hasMore: false }
          : { loading: false, loadingMore: true, error: '', commits: previous?.commits ?? [], hasMore: previous?.hasMore === true }))
        try {
          const page = await api('log', {
            cwd,
            skip,
            // First screen 200 commits; every "load more" appends 100.
            limit: skip === 0 ? 200 : 100,
            ref: filters.ref === '' ? undefined : filters.ref,
            author: filters.author === '' ? undefined : filters.author,
            since: sinceForPreset(filters.since),
            path: filters.path === '' ? undefined : filters.path,
          })
          if (historyTokenRef.current !== token) return
          const commits = Array.isArray(page.commits) ? page.commits : []
          if (Array.isArray(page.authors)) setHistoryAuthors(page.authors)
          setHistory(previous => ({
            loading: false,
            loadingMore: false,
            error: '',
            commits: skip === 0 ? commits : [...(previous?.commits ?? []), ...commits],
            hasMore: page.hasMore === true,
          }))
          return commits
        } catch (error) {
          if (historyTokenRef.current !== token) return []
          setHistory(previous => ({
            loading: false,
            loadingMore: false,
            error: errorText(t, error),
            commits: previous?.commits ?? [],
            hasMore: previous?.hasMore === true,
          }))
          return []
        }
      }, [cwd, t])

      /**
       * Show one file's change inside the selected commit, read-only.
       * @param {string} hash - the commit's short hash.
       * @param {object} file - name-status entry from the commit detail.
       */
      const openCommitFile = useCallback(async (hash, file) => {
        const token = diffTokenRef.current + 1
        diffTokenRef.current = token
        setSelectedPath(file.path)
        if (externalDiff) {
          setPreview(null)
          routeDiff({ mode: 'commit-file', cwd, path: file.path, origPath: file.origPath ?? null, rev: hash })
          return
        }
        setPreview({ loading: true, path: file.path })
        try {
          const result = await api('preview', { cwd, path: file.path, origPath: file.origPath, rev: hash })
          if (diffTokenRef.current !== token) return
          setPreview({ ...result, loading: false, extraLines: 0 })
        } catch (error) {
          if (diffTokenRef.current !== token) return
          setPreview({ path: file.path, error: errorText(t, error), rows: [] })
        }
      }, [cwd, t, externalDiff, routeDiff])

      /**
       * Select one commit and read its message and changed files. The detail
       * always stays in the panel's own column, whatever 文件比对位置 says;
       * only a clicked file's diff leaves for the external seat. Inside one
       * file's own history the click lands on that file's comparison instead,
       * because that is the only question the list is answering.
       * @param {string} hash - the commit's short hash.
       */
      const openCommit = useCallback(async (hash, filePath = null) => {
        const token = detailTokenRef.current + 1
        detailTokenRef.current = token
        diffTokenRef.current += 1
        setHistoryHash(hash)
        setPreview(null)
        setSelectedPath('')
        setCommitDetail({ loading: true, hash })
        try {
          const answer = await api('show', { cwd, hash })
          if (detailTokenRef.current !== token) return
          setCommitDetail({ loading: false, hash, data: answer })
          const target = filePath ?? fileHistoryPath
          if (target === '') return
          // A commit the path filter still lists can hold the file under the
          // name it had before a rename; anything else falls back to the path
          // the menu named.
          const touched = (Array.isArray(answer.files) ? answer.files : [])
            .find(entry => entry.path === target || entry.origPath === target)
          void openCommitFile(hash, touched ?? { path: target, origPath: null })
        } catch (error) {
          if (detailTokenRef.current !== token) return
          setCommitDetail({ loading: false, hash, error: errorText(t, error) })
        }
      }, [cwd, t, fileHistoryPath, openCommitFile])

      /** Leave the file diff and return to the commit's own detail. */
      const closeCommitFile = useCallback(() => {
        diffTokenRef.current += 1
        setPreview(null)
        setSelectedPath('')
      }, [])

      // Moving 文件比对位置 keeps the current selection: the inline column
      // reloads it, or the external tab receives it. The external tab re-seats
      // (or closes) itself through its own prefs subscription.
      const diffPlacementPrevRef = useRef(prefs.diffPlacement)
      useEffect(() => {
        const previous = diffPlacementPrevRef.current
        diffPlacementPrevRef.current = prefs.diffPlacement
        if (previous === prefs.diffPlacement) return
        window.clearTimeout(editTimerRef.current)
        void flushSave()
        if (prefs.diffPlacement === 'inline') {
          if (selectedPath !== '') {
            if (historyOpen) {
              const entry = (commitDetail?.data?.files ?? []).find(file => file.path === selectedPath)
              void openCommitFile(historyHash, entry ?? { path: selectedPath, origPath: null })
            } else {
              const file = files.find(entry => entry.path === selectedPath)
              if (file !== undefined) void openPreview(file)
            }
          } else if (historyOpen && historyHash !== '') {
            void openCommit(historyHash)
          }
          return
        }
        setPreview(null)
        if (!externalDiff) return
        if (selectedPath !== '') {
          if (historyOpen) {
            const entry = (commitDetail?.data?.files ?? []).find(file => file.path === selectedPath)
            routeDiff({ mode: 'commit-file', cwd, path: selectedPath, origPath: entry?.origPath ?? null, rev: historyHash })
          } else {
            const file = files.find(entry => entry.path === selectedPath)
            routeDiff({ mode: 'file', cwd, path: selectedPath, origPath: file?.origPath ?? null })
          }
        } else if (historyOpen && historyHash !== '') {
          // The commit detail stays in the panel's own column in every seat.
          void openCommit(historyHash)
        }
      }, [prefs.diffPlacement, externalDiff, flushSave, selectedPath, historyOpen, historyHash, commitDetail, files, cwd, openPreview, openCommit, openCommitFile, routeDiff])

      /** Flip between the working-tree view and the commit history. */
      const toggleHistory = useCallback(() => {
        const next = historyOpenRef.current !== true
        historyOpenRef.current = next
        // Anything typed into the working-tree pane belongs on disk first.
        window.clearTimeout(editTimerRef.current)
        void flushSaveRef.current?.()
        diffTokenRef.current += 1
        setPreview(null)
        setSelectedPath('')
        setHistoryOpen(next)
        setCommitMenu(null)
        setFileHistoryPath('')
        setHistBranchOpen(false)
        setHistBranchQuery('')
        if (next) {
          setHistoryHash('')
          setCommitDetail(null)
          // Entering history starts unselected: every branch's commits, not
          // the current branch pre-picked.
          historyFiltersRef.current = { ...historyFiltersRef.current, ref: '' }
          setHistoryFilters(historyFiltersRef.current)
          void loadHistory(0)
          // The branch filter needs the branch table; reuse the popup's cache.
          if (branchData === null) {
            void api('branches', { cwd }).then(data => setBranchData(data)).catch(() => {})
          }
        }
      }, [branchData, cwd, loadHistory])

      /**
       * Open the history view on one file: IDEA's list of the commits that
       * touched this path, where picking one compares this file's two
       * versions. The path filter is the one the toolbar already shows, so
       * its × is the way back to the whole log.
       * @param {object} file - status entry.
       * @returns {Promise<void>} settles once the list and its newest diff are on screen.
       */
      const openFileHistory = useCallback(async (file) => {
        window.clearTimeout(editTimerRef.current)
        await flushSave()
        diffTokenRef.current += 1
        historyOpenRef.current = true
        setHistoryOpen(true)
        setPreview(null)
        setSelectedPath('')
        setCommitMenu(null)
        setFileMenu(null)
        setHistBranchOpen(false)
        setHistBranchQuery('')
        setHistoryHash('')
        setCommitDetail(null)
        setFileHistoryPath(file.path)
        // IDEA reads one file's history on the current branch, not on every
        // branch the repository happens to hold.
        historyFiltersRef.current = { ref: 'HEAD', author: '', since: '', path: file.path }
        setHistoryFilters(historyFiltersRef.current)
        setHistoryPathDraft(file.path)
        const commits = await loadHistory(0)
        // The newest revision is the one IDEA opens first, so the comparison
        // is on screen before the first click.
        const newest = Array.isArray(commits) && commits.length > 0 ? commits[0] : null
        if (newest !== null) void openCommit(newest.hash, file.path)
        // The branch filter needs the branch table; reuse the popup's cache.
        if (branchData === null) {
          void api('branches', { cwd }).then(data => setBranchData(data)).catch(() => {})
        }
      }, [branchData, cwd, flushSave, loadHistory, openCommit])

      /**
       * Change one host-side log filter and reload the first page. The selected
       * commit and its detail belong to the old result set, so they are dropped.
       * @param {string} key - ref | author | since | path.
       * @param {string} value - the new filter value.
       */
      const setHistoryFilter = useCallback((key, value) => {
        const next = { ...historyFiltersRef.current, [key]: value }
        historyFiltersRef.current = next
        // The file-history gesture owns the path filter, so editing that
        // filter by hand — or clearing it — moves the view with it.
        if (key === 'path') setFileHistoryPath(value)
        setHistoryFilters(next)
        setHistoryHash('')
        setCommitDetail(null)
        diffTokenRef.current += 1
        setPreview(null)
        setSelectedPath('')
        void loadHistory(0)
      }, [loadHistory])

      /**
       * Drag the divider between the file list and the diff. The list follows the
       * pointer in pixels; the diff keeps whatever width is left over.
       * @param {React.MouseEvent} event - mousedown on the splitter.
       */
      const startListDrag = useCallback((event) => {
        const box = splitRef.current
        if (box === null) return
        event.preventDefault()
        const rect = box.getBoundingClientRect()
        // The diff still has to be readable, so the list cannot eat the panel.
        const widest = Math.max(200, rect.width - 300)
        const widthAt = clientX => Math.min(widest, Math.max(200, clientX - rect.left))
        dragHorizontally(
          event.clientX,
          clientX => { box.style.setProperty('--dshgc-list-width', `${widthAt(clientX)}px`) },
          clientX => { setListWidth(widthAt(clientX)) },
          draggingRef,
        )
      }, [])

      const toggleSelected = useCallback((path) => {
        autoSelectRef.current = false
        setSelected(previous => {
          const next = new Set(previous)
          if (next.has(path)) next.delete(path)
          else next.add(path)
          return next
        })
      }, [])

      /**
       * Check or clear every file of one section.
       * @param {Array<object>} entries - section files.
       * @param {boolean} selectAll - whether to select or clear them.
       */
      /**
       * Fold or unfold one group, the way a tree node collapses.
       * @param {string} key - group key.
       */
      const toggleSectionCollapse = useCallback((key) => {
        setCollapsedSections(previous => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      const toggleSection = useCallback((entries, selectAll) => {
        autoSelectRef.current = false
        setSelected(previous => {
          const next = new Set(previous)
          for (const file of entries) {
            if (selectAll) next.add(file.path)
            else next.delete(file.path)
          }
          return next
        })
      }, [])

      const toggleAll = useCallback(() => {
        const nextAll = !allSelected
        autoSelectRef.current = false
        setSelected(nextAll ? new Set(files.map(file => file.path)) : new Set())
      }, [allSelected, files])

      const chooseProject = useCallback((event) => {
        const next = event.target.value
        if (next === '' || next === cwd) return
        manualPickRef.current = true
        switchProject(next)
      }, [cwd, switchProject])

      const submit = useCallback(async (withPush) => {
        if (busy || view === null) return
        // An amend may name no files and keep the old message; anything else
        // needs both a selection and a message.
        if (!amend && selectedFiles.length === 0) {
          setNotice({ kind: 'error', text: t('notice.noFiles') })
          return
        }
        const trimmed = message.trim()
        if (trimmed === '' && !amend) {
          setNotice({ kind: 'error', text: t('notice.needMessage') })
          textareaRef.current?.focus()
          return
        }
        // Text typed into the pane but not yet autosaved must be on disk
        // before the commit reads the working tree — including edits pending
        // in an external diff tab.
        await flushSave()
        if (externalDiffRef.current) await flushExternalDiff()
        busyRef.current = true
        requestRef.current += 1
        setBusy(true)
        setNotice(null)
        try {
          // Ticked means "all blocks"; one open preview can cut blocks out of
          // its own file, and the host rebuilds each patch from git's own view.
          // Amending folds whole files into the last commit; a block cut needs
          // its own new commit, so the rail is off and no hunks go out.
          const hunks = amend ? [] : hunksPayloadOf(preview, excludedHunks, selectedFiles)
          if (hunks.length === 1 && hunks[0].ids.length === 0) {
            setNotice({ kind: 'error', text: t('notice.noBlocks') })
            return
          }
          const result = await api('commit', {
            cwd,
            sessionId,
            message: trimmed,
            paths: selectedFiles.map(file => file.path),
            push: withPush === true,
            amend,
            ...(hunks.length > 0 ? { hunks } : {}),
          })
          setMessage('')
          writeDraft(cwd, '')
          setExcludedHunks(new Map())
          // The message just landed in history, newest first, and the panel
          // re-reads the list when the dropdown next opens.
          if (trimmed !== '') pushMessageHistory(cwd, trimmed)
          setAmend(false)
          setSelectedPath('')
          setPreview(null)
          // The committed file's external diff no longer describes the tree.
          if (externalDiffRef.current) notifyDiffStale(cwd)
          const doneText = amend
            ? t('notice.amended', { hash: result.commit.hash, subject: result.commit.subject })
            : t('notice.committed', { hash: result.commit.hash, subject: result.commit.subject })
          setNotice(result.push === null || result.push === undefined
            ? { kind: 'ok', text: doneText }
            : result.push.ok === true
              ? { kind: 'ok', text: t('notice.committedPushed', { hash: result.commit.hash, subject: result.commit.subject }) }
              : { kind: 'error', text: t('notice.pushFailed', { hash: result.commit.hash, message: result.push.error }) })
          autoSelectRef.current = false
          setSelected(new Set())
          if (result.status !== null && result.status !== undefined) {
            setData({ ...result.status, cwd })
          } else {
            await refresh({ silent: true })
          }
        } catch (error) {
          setNotice({ kind: 'error', text: t('error.commit', { message: error instanceof Error ? error.message : String(error) }) })
        } finally {
          busyRef.current = false
          setBusy(false)
        }
      }, [amend, busy, cwd, excludedHunks, flushSave, message, preview, refresh, selectedFiles, t, view])

      /**
       * Ask the model to describe the selected files and drop the answer into
       * the message box. Pressing the button again while it is still writing
       * hangs the call up and leaves whatever is there untouched.
       */
      const generateMessage = useCallback(async () => {
        if (generating) {
          generateAbortRef.current?.abort()
          return
        }
        if (busy || selectedFiles.length === 0) {
          setNotice({ kind: 'error', text: t('notice.noFiles') })
          return
        }
        // The model reads the diff from disk, so unsaved edits must land first.
        await flushSave()
        const controller = new AbortController()
        generateAbortRef.current = controller
        setGenerating(true)
        setNotice(null)
        try {
          const data = await api('generate', {
            cwd,
            paths: selectedFiles.map(file => file.path),
            language: currentLanguage(),
          }, controller.signal)
          setMessage(data.message)
          writeDraft(cwd, data.message)
          textareaRef.current?.focus()
          setNotice({ kind: 'ok', text: t('notice.generated') })
        } catch (error) {
          if (error?.name === 'AbortError') {
            setNotice({ kind: 'info', text: t('op.cancelled', { label: t('commit.generate') }) })
          } else {
            setNotice({ kind: 'error', text: t('error.generate', { message: errorText(t, error) }) })
          }
        } finally {
          generateAbortRef.current = null
          setGenerating(false)
        }
      }, [busy, cwd, flushSave, generating, selectedFiles, t])

      /**
       * Ask the Host to analyse the pending changes and open the batch dialog.
       * Without a granularity the Host's configured default decides; switching
       * the dialog's granularity calls this again with an explicit value.
       * @param {'file' | 'hunk'} [granularity] - requested split granularity.
       * @returns {Promise<void>} settles when the plan or its failure is in state.
       */
      const openSplit = useCallback(async (granularity) => {
        if (busy || files.length === 0) {
          setNotice({ kind: 'error', text: t('notice.noFiles') })
          return
        }
        // The model reads diffs from disk, so unsaved edits must land first.
        await flushSave()
        if (externalDiffRef.current) await flushExternalDiff()
        splitAbortRef.current?.abort()
        const controller = new AbortController()
        splitAbortRef.current = controller
        setSplitDialog({
          phase: 'loading',
          granularity: typeof granularity === 'string' ? granularity : null,
          files: [],
          batches: [],
          unassigned: { files: [], hunks: [] },
          warnings: [],
          model: '',
          error: '',
          sent: null,
          stopIndex: -1,
          doneCount: 0,
        })
        setNotice(null)
        try {
          const data = await api('split-plan', splitPlanRequestOf(
            cwd,
            selectedFiles.map(file => file.path),
            typeof granularity === 'string' ? granularity : null,
            currentLanguage(),
          ), controller.signal)
          if (splitAbortRef.current !== controller) return
          setSplitDialog(splitDraftOf(data))
        } catch (error) {
          if (splitAbortRef.current !== controller) return
          if (error?.name === 'AbortError') {
            setSplitDialog(null)
            setNotice({ kind: 'info', text: t('split.cancelled') })
            return
          }
          setSplitDialog({
            phase: 'error',
            granularity: typeof granularity === 'string' ? granularity : null,
            files: [],
            batches: [],
            unassigned: { files: [], hunks: [] },
            warnings: [],
            model: '',
            error: t('split.error', { message: errorText(t, error) }),
            sent: null,
            stopIndex: -1,
            doneCount: 0,
          })
        } finally {
          if (splitAbortRef.current === controller) splitAbortRef.current = null
        }
      }, [busy, cwd, files.length, flushSave, selectedFiles, t])

      /** Close the split dialog, hanging up an analysis that is still running. */
      const closeSplitDialog = useCallback(() => {
        if (splitAbortRef.current !== null) {
          splitAbortRef.current.abort()
          splitAbortRef.current = null
        }
        setSplitDialog(previous => (previous === null || previous.phase === 'running' ? previous : null))
      }, [])

      /**
       * Edit one field of a split batch.
       * @param {number} id - batch id.
       * @param {string} field - title, message or reason.
       * @param {string} value - the new text.
       */
      const editSplitBatch = useCallback((id, field, value) => {
        setSplitDialog(previous => (previous === null
          ? previous
          : {
            ...previous,
            batches: previous.batches.map(batch => (batch.id === id ? { ...batch, [field]: value } : batch)),
            error: '',
          }))
      }, [])

      /**
       * Move one unit into another batch, or out of every batch.
       * @param {object} unit - the file or block unit.
       * @param {number} targetId - batch id, or -1 for the unassigned list.
       */
      const moveSplitUnit = useCallback((unit, targetId) => {
        setSplitDialog(previous => (previous === null ? previous : splitMoveUnit(previous, unit, targetId)))
      }, [])

      /** Delete one split batch, returning its units to the unassigned list. */
      const removeSplitBatch = useCallback((id) => {
        setSplitDialog(previous => (previous === null ? previous : splitRemoveBatch(previous, id)))
      }, [])

      /** Append an empty split batch. */
      const addSplitBatch = useCallback(() => {
        setSplitDialog(previous => (previous === null ? previous : splitAddBatch(previous)))
      }, [])

      /**
       * Send confirmed batches to the serial executor and fold its progress back
       * into the dialog. A stopped run keeps the dialog open so the user can
       * continue the rest, skip the failed batch, or analyse again.
       * @param {Array<object>} payload - batches in commit order.
       * @param {{ doneCount?: number }} [previous] - progress from an earlier attempt.
       * @returns {Promise<void>} settles when the run or its failure is in state.
       */
      const runSplitBatches = useCallback(async (payload, previous = null) => {
        if (!Array.isArray(payload) || payload.length === 0) return
        setSplitDialog(current => (current === null ? current : {
          ...current,
          phase: 'running',
          error: '',
          sent: payload,
          stopIndex: -1,
          progress: { total: payload.length },
        }))
        try {
          const data = await api('split-commit', { cwd, sessionId, batches: payload })
          if (data.status !== null && data.status !== undefined) setData({ ...data.status, cwd })
          // Batches that landed stay in the project's message history even if a
          // later batch stops the run.
          data.commits.forEach((commit, index) => {
            pushMessageHistory(cwd, payload[index]?.message ?? commit.subject)
          })
          if (data.stopped !== null && data.stopped !== undefined) {
            setSplitDialog(current => (current === null ? current : {
              ...current,
              phase: 'stopped',
              error: data.stopped.message,
              stopIndex: data.stopped.index,
              doneCount: (previous?.doneCount ?? 0) + data.commits.length,
              progress: { done: data.commits.length, total: payload.length },
            }))
            setNotice({ kind: 'error', text: t('split.stoppedNotice', { message: data.stopped.message }) })
            return
          }
          // The Host normally returns a fresh status; an older one may not, and
          // the panel must not keep showing the files this run just committed.
          if (data.status === null || data.status === undefined) await refresh({ silent: true })
          setSplitDialog(null)
          setMessage('')
          writeDraft(cwd, '')
          setExcludedHunks(new Map())
          setSelected(new Set())
          setSelectedPath('')
          setPreview(null)
          if (externalDiffRef.current) notifyDiffStale(cwd)
          autoSelectRef.current = false
          setNotice({ kind: 'ok', text: t('split.done', { count: (previous?.doneCount ?? 0) + data.commits.length }) })
        } catch (error) {
          setSplitDialog(current => (current === null ? current : {
            ...current,
            phase: 'ready',
            error: t('split.failed', { message: errorText(t, error) }),
          }))
          setNotice({ kind: 'error', text: t('split.failed', { message: errorText(t, error) }) })
          // A failed request may still have landed earlier batches.
          await refresh({ silent: true })
        }
      }, [cwd, refresh, sessionId, t])

      /** Commit the batch draft as it stands. */
      const runSplit = useCallback(() => {
        const built = splitPayloadOf(splitDialog)
        if (built.ok !== true) {
          setSplitDialog(current => (current === null ? current : {
            ...current,
            error: t(built.reason === 'message' ? 'split.needMessage' : 'split.noBatches'),
          }))
          return
        }
        void runSplitBatches(built.batches)
      }, [runSplitBatches, splitDialog, t])

      /** Continue from the batch that stopped, without skipping it. */
      const resumeSplit = useCallback(() => {
        if (splitDialog === null) return
        const sent = Array.isArray(splitDialog.sent) ? splitDialog.sent : []
        const rest = sent.slice(Math.max(0, splitDialog.stopIndex ?? 0))
        if (rest.length === 0) {
          setSplitDialog(null)
          return
        }
        void runSplitBatches(rest, splitDialog)
      }, [runSplitBatches, splitDialog])

      /** Skip the batch that stopped and continue with the ones after it. */
      const skipSplit = useCallback(() => {
        if (splitDialog === null) return
        const sent = Array.isArray(splitDialog.sent) ? splitDialog.sent : []
        const rest = sent.slice((splitDialog.stopIndex ?? 0) + 1)
        if (rest.length === 0) {
          setSplitDialog(null)
          setNotice({ kind: 'info', text: t('split.skipped') })
          return
        }
        void runSplitBatches(rest, splitDialog)
      }, [runSplitBatches, splitDialog, t])

      const initRepository = useCallback(async () => {
        if (busy || cwd === '') return
        busyRef.current = true
        requestRef.current += 1
        setBusy(true)
        setNotice(null)
        try {
          const next = await api('init', { cwd, sessionId })
          setData({ ...next, cwd })
          setLoadError('')
          setSelected(new Set())
          const created = Array.isArray(next.created) ? next.created : []
          setNotice({
            kind: 'ok',
            text: created.length > 0 ? t('empty.noRepo.doneFiles', { files: created.join(', ') }) : t('empty.noRepo.done'),
          })
          // The scan answer for this workspace is stale now.
          for (const root of new Set([scanRoot, sessionCwd].filter(root => typeof root === 'string' && root !== ''))) {
            void discoverWorkspace(root, true)
          }
        } catch (error) {
          setNotice({ kind: 'error', text: t('error.commit', { message: error instanceof Error ? error.message : String(error) }) })
        } finally {
          busyRef.current = false
          setBusy(false)
        }
      }, [busy, cwd, scanRoot, sessionCwd, sessionId, t])

      const runRollback = useCallback(async () => {
        const paths = Array.isArray(rollbackTarget?.paths) ? rollbackTarget.paths : []
        const action = ROLLBACK_ACTIONS[rollbackTarget?.action] ?? ROLLBACK_ACTIONS.rollback
        setRollbackTarget(null)
        if (paths.length === 0 || busy) return
        // Pending edits must land before the discard, or the debounced write
        // would resurrect them afterwards — inline and external alike.
        window.clearTimeout(editTimerRef.current)
        await flushSave()
        if (externalDiffRef.current) await flushExternalDiff()
        busyRef.current = true
        requestRef.current += 1
        setBusy(true)
        setNotice(null)
        try {
          const result = await api(action.method, { cwd, sessionId, paths })
          setSelected(previous => {
            const next = new Set(previous)
            for (const path of paths) next.delete(path)
            return next
          })
          setSelectedPath('')
          setPreview(null)
          if (externalDiffRef.current) notifyDiffStale(cwd)
          if (result.status !== null && result.status !== undefined) setData({ ...result.status, cwd })
          const done = Array.isArray(result.rolledBack)
            ? result.rolledBack
            : (Array.isArray(result.unstaged) ? result.unstaged : paths)
          setNotice({ kind: 'ok', text: t(action.notice, { count: done.length }) })
        } catch (error) {
          setNotice({ kind: 'error', text: t(action.error, { message: error instanceof Error ? error.message : String(error) }) })
        } finally {
          busyRef.current = false
          setBusy(false)
        }
      }, [busy, cwd, flushSave, rollbackTarget, t])

      /**
       * Read the branch table the popup shows.
       * @returns {Promise<void>} settles when the answer is in state.
       */
      const loadBranches = useCallback(async () => {
        if (cwd === '') return
        setBranchLoading(true)
        try {
          setBranchData(await api('branches', { cwd }))
        } catch (error) {
          setNotice({ kind: 'error', text: errorText(t, error) })
        } finally {
          setBranchLoading(false)
        }
      }, [cwd, t])

      const openBranchPopup = useCallback(() => {
        const next = !branchOpen
        setBranchOpen(next)
        setBranchExpanded('')
        if (next) {
          setBranchQuery('')
          void loadBranches()
        }
      }, [branchOpen, loadBranches])

      /** The × every history filter carries once it holds a value. */
      const filterClear = onClear => h('button', {
        type: 'button',
        className: 'dshgc-filter-clear',
        title: t('history.clear'),
        'aria-label': t('history.clear'),
        onClick: onClear,
      }, h(CloseIcon))

      /** The history filter's pill opens the same branch popup in pick mode. */
      const openHistBranchPopup = useCallback(() => {
        const next = !histBranchOpen
        setHistBranchOpen(next)
        if (next) {
          setHistBranchQuery('')
          if (branchData === null) void loadBranches()
        }
      }, [histBranchOpen, branchData, loadBranches])

      // Every popup dismisses on a press outside it, the way an IDE menu does.
      // The listener lives on the document the panel is actually rendered into
      // (the plugin's own `window` may not see presses elsewhere in the shell),
      // and a window blur covers presses that land in another frame or app.
      useEffect(() => {
        if (!settingsOpen && !branchOpen && !histBranchOpen && dialog === null
          && rollbackTarget === null && commitMenu === null && fileMenu === null
          && !msgHistoryOpen) return undefined
        // The shell and the panel can live in different documents (frames), so
        // a press in the sidebar or a sibling pane never reaches this frame's
        // own document. Walk up to the top and listen on every ancestor too.
        const docs = []
        let frame = window
        while (frame) {
          try {
            if (frame.document && !docs.includes(frame.document)) docs.push(frame.document)
          } catch { /* cross-origin ancestor: cannot listen there */ }
          let next = null
          try { next = frame.parent === frame ? null : frame.parent } catch { next = null }
          frame = next
        }
        /**
         * @param {PointerEvent} event - the press.
         */
        const onPointerDown = (event) => {
          if (settingsOpen) {
            const box = settingsWrapRef.current
            if (box === null || !box.contains(event.target)) setSettingsOpen(false)
          }
          if (branchOpen) {
            const box = branchWrapRef.current
            if (box === null || !box.contains(event.target)) {
              setBranchOpen(false)
              setBranchExpanded('')
            }
          }
          if (histBranchOpen) {
            const box = histBranchWrapRef.current
            if (box === null || !box.contains(event.target)) setHistBranchOpen(false)
          }
          if (commitMenu !== null) {
            const box = commitMenuRef.current
            if (box === null || !box.contains(event.target)) setCommitMenu(null)
          }
          if (fileMenu !== null) {
            const box = fileMenuRef.current
            if (box === null || !box.contains(event.target)) setFileMenu(null)
          }
          if (msgHistoryOpen) {
            const box = msgHistoryWrapRef.current
            if (box === null || !box.contains(event.target)) setMsgHistoryOpen(false)
          }
          // Modal masks only span the panel; a press beyond it dismisses too.
          const root = rootRef.current
          if (root === null || !root.contains(event.target)) {
            setDialog(null)
            setRollbackTarget(null)
          }
        }
        const onBlur = () => {
          setSettingsOpen(false)
          setBranchOpen(false)
          setBranchExpanded('')
          setHistBranchOpen(false)
          setCommitMenu(null)
          setFileMenu(null)
          setMsgHistoryOpen(false)
          setDialog(null)
          setRollbackTarget(null)
        }
        for (const doc of docs) doc.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('blur', onBlur)
        return () => {
          for (const doc of docs) doc.removeEventListener('pointerdown', onPointerDown, true)
          window.removeEventListener('blur', onBlur)
        }
      }, [settingsOpen, branchOpen, histBranchOpen, dialog, rollbackTarget, commitMenu, fileMenu, msgHistoryOpen])

      // The branch table belongs to one project, so a switch drops the old answer.
      useEffect(() => {
        setBranchData(null)
        setBranchOpen(false)
        setBranchExpanded('')
        setHistBranchOpen(false)
        setDialog(null)
      }, [cwd])

      // The popup hangs under the pill, yet never past the panel's own edge.
      useEffect(() => {
        const box = branchWrapRef.current
        const root = rootRef.current
        if (!branchOpen || box === null || root === null) return
        const pillLeft = box.getBoundingClientRect().left - root.getBoundingClientRect().left
        const anchor = Math.max(14, pillLeft)
        // Reserve room beside the list for the second-level menu (~240px) so it
        // can hang to the right instead of covering the branch tree.
        const width = Math.max(260, Math.min(460, root.clientWidth - anchor - 254))
        const clamped = Math.max(14, Math.min(pillLeft, root.clientWidth - width - 14))
        box.style.setProperty('--dshgc-pop-left', `${Math.round(clamped)}px`)
        box.style.setProperty('--dshgc-pop-width', `${Math.round(width)}px`)
      }, [branchOpen, narrow])

      // The filter's popup hangs under the toolbar pill, inside the panel's edge.
      useEffect(() => {
        const box = histBranchWrapRef.current
        const root = rootRef.current
        if (!histBranchOpen || box === null || root === null) return
        const rootBox = root.getBoundingClientRect()
        const pillBox = box.getBoundingClientRect()
        const width = Math.max(200, Math.min(320, root.clientWidth - 28))
        const left = Math.max(14, Math.min(pillBox.left - rootBox.left, root.clientWidth - width - 14))
        box.style.setProperty('--dshgc-pop-left', `${Math.round(left)}px`)
        box.style.setProperty('--dshgc-pop-width', `${Math.round(width)}px`)
        box.style.setProperty('--dshgc-pop-top', `${Math.round(pillBox.bottom - rootBox.top + 4)}px`)
      }, [histBranchOpen, narrow])

      // The second-level menu hangs beside the row it came from, IDEA's shape.
      // It lives outside the list so the list's own scroll cannot clip it.
      const positionSubmenu = useCallback(() => {
        const wrap = branchWrapRef.current
        const root = rootRef.current
        const pop = branchPopRef.current
        const row = branchRowRef.current
        const sub = branchSubRef.current
        if (wrap === null || root === null || pop === null || row === null || sub === null) return
        const place = submenuPlacement(
          root.getBoundingClientRect(),
          pop.getBoundingClientRect(),
          row.getBoundingClientRect(),
          { width: sub.offsetWidth, height: sub.offsetHeight },
        )
        wrap.style.setProperty('--dshgc-sub-left', `${place.left}px`)
        wrap.style.setProperty('--dshgc-sub-top', `${place.top}px`)
      }, [])

      useLayoutEffect(() => {
        if (branchOpen && branchExpanded !== '') positionSubmenu()
      }, [positionSubmenu, branchOpen, branchExpanded, branchData, branchQuery, narrow])

      // Scrolling the list moves the row, so the menu has to follow it.
      useEffect(() => {
        const pop = branchPopRef.current
        if (!branchOpen || branchExpanded === '' || pop === null) return undefined
        const onScroll = () => { positionSubmenu() }
        pop.addEventListener('scroll', onScroll)
        return () => { pop.removeEventListener('scroll', onScroll) }
      }, [positionSubmenu, branchOpen, branchExpanded])

      // The commit menu opens at the pointer, then folds back inside the body;
      // its first entry takes focus so Escape works without a click.
      useLayoutEffect(() => {
        placePointerMenu(commitMenu, commitMenuRef, rootRef)
      }, [commitMenu])

      // The file menu is the same gesture on the working-tree list.
      useLayoutEffect(() => {
        placePointerMenu(fileMenu, fileMenuRef, rootRef)
      }, [fileMenu])

      // A scrolling list would leave either menu floating over another row.
      useEffect(() => {
        if (commitMenu === null && fileMenu === null) return undefined
        const onScroll = (event) => {
          if (commitMenu !== null && commitMenuRef.current?.contains(event.target)) return
          if (fileMenu !== null && fileMenuRef.current?.contains(event.target)) return
          if (commitMenu !== null) setCommitMenu(null)
          if (fileMenu !== null) setFileMenu(null)
        }
        window.addEventListener('scroll', onScroll, true)
        return () => window.removeEventListener('scroll', onScroll, true)
      }, [commitMenu, fileMenu])

      /**
       * Run one branch or sync operation and fold the answer back into the panel.
       *
       * A merge or rebase can stop half-done with conflicts, so even a failure
       * re-reads the status: the banner has to say what is still open.
       * @param {string} method - the host route.
       * @param {object} payload - the body beyond cwd and session.
       * @param {string} label - what to call the operation in the notice.
       * @param {boolean} [close] - whether to hide the popup afterwards.
       * @returns {Promise<object | null>} the payload, or null when it failed.
       */
      const runOp = useCallback(async (method, payload, label, close) => {
        if (opBusy || cwd === '') return null
        // git can sit on its own connect timeout for a minute and a half, so the
        // call carries a controller the progress band can hang up on.
        const controller = new AbortController()
        opAbortRef.current = controller
        setOpBusy(true)
        setOpLabel(label)
        setNotice(null)
        try {
          const result = await api(method, { cwd, sessionId, ...payload }, controller.signal)
          if (result.status !== null && result.status !== undefined) setData({ ...result.status, cwd })
          setBranchData(null)
          // A sync or branch operation rewrites what the history view shows.
          if (historyOpenRef.current) {
            setHistoryHash('')
            setCommitDetail(null)
            void loadHistory(0)
          }
          if (close === true) {
            setBranchOpen(false)
            setBranchExpanded('')
          }
          // A reset moves HEAD; say where it landed instead of a bare label.
          setNotice(method === 'reset' && result.head !== undefined && result.head !== null
            ? { kind: 'ok', text: t('op.done', { label }) + ` → ${result.head}` }
            : { kind: 'ok', text: t('op.done', { label }) })
          return result
        } catch (error) {
          setBranchData(null)
          // Cancelling is the user's own decision, not a git failure.
          if (error?.name === 'AbortError') {
            setNotice({ kind: 'info', text: t('op.cancelled', { label }) })
            await refresh({ silent: true })
            return null
          }
          const detail = errorText(t, error)
          setNotice({ kind: 'error', text: t('op.failed', { label, message: detail }) })
          await refresh({ silent: true })
          return null
        } finally {
          opAbortRef.current = null
          setOpBusy(false)
          setOpLabel('')
        }
      }, [cwd, loadHistory, opBusy, refresh, sessionId, t])

      /**
       * Stop the operation the progress band is showing. The Host kills git, and
       * the abort frees the panel either way, so an older Host with no `cancel`
       * route still leaves the button useful.
       * @returns {void}
       */
      const cancelOp = useCallback(() => {
        const controller = opAbortRef.current
        if (controller === null) return
        opAbortRef.current = null
        void api('cancel', { cwd, sessionId }).catch(() => {})
        controller.abort()
      }, [cwd, sessionId])

      /**
       * Open the compare dialog and fill it in.
       * @param {object} branch - the branch row that asked.
       * @returns {Promise<void>} settles when the table is in state.
       */
      const openCompare = useCallback(async (branch) => {
        const base = branchData?.current ?? ''
        setDialog({
          kind: 'compare',
          title: t('compare.title', { ref: branch.name, base: base === '' ? 'HEAD' : base }),
          loading: true,
          error: '',
          data: null,
        })
        try {
          const data = await api('compare', { cwd, ref: branch.name })
          setDialog(previous => (previous === null || previous.kind !== 'compare' ? previous : { ...previous, loading: false, data }))
        } catch (error) {
          setDialog(previous => (previous === null || previous.kind !== 'compare'
            ? previous
            : { ...previous, loading: false, error: errorText(t, error) }))
        }
      }, [branchData, cwd, t])

      /**
       * Open the push dialog: what would go, where, and whether a plain push
       * would be refused. The Host answers all of that without pushing.
       * @param {string} [to] - push only up to this commit; empty pushes the tip.
       * @returns {Promise<void>} settles when the preview is in state.
       */
      const openPushDialog = useCallback(async (to = '') => {
        const scoped = typeof to === 'string' ? to.trim() : ''
        const short = scoped === '' ? '' : scoped.slice(0, 7)
        const titleFor = remoteName => (scoped === ''
          ? t('pushDialog.title', { remote: remoteName })
          : remoteName === '…'
            ? t('pushDialog.titleUpToPending', { hash: short })
            : t('pushDialog.titleUpTo', { remote: remoteName, hash: short }))
        setDialog({ kind: 'push', title: titleFor('…'), loading: true, error: '', data: null, remote: '', targetBranch: '', force: false, to: scoped })
        try {
          const data = await api('push', { cwd, sessionId, preview: true, ...(scoped === '' ? {} : { to: scoped }) })
          // An older Host ignores `to` and would push the whole branch; do not
          // let a clicked "up to here" turn into a full push silently.
          if (scoped !== '' && (typeof data?.to !== 'string' || data.to === '')) {
            setDialog(previous => (previous === null || previous.kind !== 'push'
              ? previous
              : { ...previous, loading: false, data: null, error: t('pushDialog.unsupported') }))
            return
          }
          setDialog(previous => (previous === null || previous.kind !== 'push'
            ? previous
            : {
              ...previous,
              loading: false,
              data,
              remote: data.remote ?? '',
              targetBranch: data.remoteBranch ?? previous.targetBranch ?? '',
              title: titleFor(data.remote ?? ''),
            }))
        } catch (error) {
          setDialog(previous => (previous === null || previous.kind !== 'push'
            ? previous
            : { ...previous, loading: false, error: errorText(t, error) }))
        }
      }, [cwd, sessionId, t])

      /**
       * Re-read the scoped push preview after the destination remote or branch
       * changes. The selected commit stays the same; only its target moves.
       * @param {{ remote?: string, targetBranch?: string }} [patch] - edited fields.
       * @returns {Promise<void>} settles when the fresh preview is in state.
       */
      const refreshPushPreview = useCallback(async (patch = {}) => {
        const current = dialogRef.current
        if (current === null || current.kind !== 'push') return
        const remote = typeof patch.remote === 'string' ? patch.remote : (current.remote ?? '')
        const branch = typeof patch.targetBranch === 'string'
          ? patch.targetBranch
          : (current.targetBranch ?? current.data?.remoteBranch ?? '')
        const token = pushPreviewTokenRef.current + 1
        pushPreviewTokenRef.current = token
        setDialog(previous => (previous === null || previous.kind !== 'push'
          ? previous
          : { ...previous, ...patch, loading: true, error: '' }))
        try {
          const scoped = typeof current.to === 'string' && current.to !== ''
          const data = await api('push', {
            cwd,
            sessionId,
            preview: true,
            ...(scoped ? { to: current.to } : {}),
            ...(remote === '' ? {} : { remote }),
            ...(branch === '' ? {} : { branch }),
          })
          if (pushPreviewTokenRef.current !== token) return
          setDialog(previous => (previous === null || previous.kind !== 'push'
            ? previous
            : {
              ...previous,
              ...patch,
              loading: false,
              data,
              remote: data.remote ?? remote,
              targetBranch: data.remoteBranch ?? branch,
              title: scoped
                ? t('pushDialog.titleUpTo', {
                  remote: data.remote ?? remote,
                  hash: String(data.to ?? current.to).slice(0, 7),
                })
                : t('pushDialog.title', { remote: data.remote ?? remote }),
            }))
        } catch (error) {
          if (pushPreviewTokenRef.current !== token) return
          setDialog(previous => (previous === null || previous.kind !== 'push'
            ? previous
            : { ...previous, ...patch, loading: false, error: errorText(t, error) }))
        }
      }, [cwd, sessionId, t])

      /**
       * Push from the dialog, with the chosen remote and force switch.
       * @param {object} draft - the dialog being submitted.
       * @returns {Promise<void>} settles when git has answered.
       */
      const submitPush = useCallback(async (draft) => {
        // A scoped push without a scoped preview would push the whole branch.
        if (typeof draft.to === 'string' && draft.to !== ''
          && (draft.data === null || draft.data === undefined)) return
        if (String(draft.error ?? '') !== '') return
        // A name typed but not answered by the Host would push somewhere the
        // dialog never checked.
        if (String(draft.targetBranch ?? '').trim()
          !== String(draft.data?.remoteBranch ?? draft.data?.branch ?? '').trim()) return
        // A destination the Host reports as refused needs the force switch.
        if (draft.data?.rejected === true && draft.force !== true) return
        const payload = { force: draft.force === true, remote: draft.remote ?? '' }
        const targetBranch = String(draft.targetBranch ?? draft.data?.remoteBranch ?? '').trim()
        if (targetBranch !== '') payload.branch = targetBranch
        if (typeof draft.to === 'string' && draft.to !== '') payload.to = draft.to
        const done = await runOp('push', payload, t('sync.push'), false)
        if (done !== null) setDialog(null)
      }, [runOp, t])

      /**
       * Start one history action on a commit: cherry-pick and revert run at
       * once (a conflict lands in the banner's continue/abort), reset opens
       * the mode picker whose hard choice needs a second confirmation.
       * @param {string} id - 'cherryPick' | 'revert' | 'reset'.
       * @param {object} commit - the history row.
       * @returns {void}
       */
      const runHistoryAction = useCallback((id, commit) => {
        if (id === 'cherryPick') {
          void runOp('cherryPick', { hash: commit.hash }, t('verb.cherryPick'), false)
          return
        }
        if (id === 'revert') {
          void runOp('revert', { hash: commit.hash }, t('verb.revert'), false)
          return
        }
        if (id === 'reset') {
          const branch = data?.repo?.branch ?? 'HEAD'
          setDialog({
            kind: 'prompt',
            title: t('reset.title', { ref: commit.hash }),
            verb: t('verb.reset'),
            label: t('reset.mode'),
            value: 'mixed',
            select: ['soft', 'mixed', 'hard'],
            // The dropdown shows the row's own text for each mode.
            selectLabels: [t('reset.soft'), t('reset.mixed'), t('reset.hard')],
            method: 'reset',
            field: 'mode',
            extra: { rev: commit.hash, branch },
          })
        }
      }, [data, runOp, t])

      /**
       * Open the history row's context menu at the pointer, IDEA's gesture for
       * the commit actions the detail header and the menu share.
       * @param {object} commit - the right-clicked history row.
       * @param {MouseEvent} event - the contextmenu event carrying the point.
       */
      const openCommitMenu = useCallback((commit, event) => {
        event.preventDefault()
        // The row the menu belongs to is also the one the detail shows; an
        // already-selected commit keeps the file diff the user was reading.
        if (commit.hash !== historyHash) void openCommit(commit.hash)
        const root = rootRef.current
        const box = root === null ? null : root.getBoundingClientRect()
        setCommitMenu({
          hash: commit.hash,
          fullHash: commit.fullHash ?? commit.hash,
          x: event.clientX - (box === null ? 0 : box.left),
          y: event.clientY - (box === null ? 0 : box.top),
        })
      }, [historyHash, openCommit])

      /**
       * Open the recent-messages dropdown beside the commit box. The list is
       * read at open time so a commit made elsewhere in the panel shows up
       * without a remount.
       */
      const toggleMsgHistory = useCallback(() => {
        setMsgHistoryOpen(previous => {
          const next = !previous
          if (next) setMsgHistory(readMessageHistory(cwd))
          return next
        })
      }, [cwd])

      /**
       * Put one remembered message into the commit box and dismiss the list.
       * @param {string} text - the saved message.
       */
      const pickMessage = useCallback((text) => {
        setMsgHistoryOpen(false)
        setMessage(text)
        textareaRef.current?.focus()
      }, [])

      /**
       * Put one piece of text on the clipboard, falling back to the old
       * selection command when the clipboard API is unavailable in the panel's
       * frame. The caller names both notices so each gesture can say what it
       * copied.
       * @param {string} text - what to copy.
       * @param {string} copiedText - the notice once it lands.
       * @param {string} failedText - the notice when it does not.
       * @returns {Promise<void>} settles after the notice is set.
       */
      const copyText = useCallback(async (text, copiedText, failedText) => {
        const value = String(text ?? '')
        if (value === '') return
        let copied = false
        try {
          if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
            await navigator.clipboard.writeText(value)
            copied = true
          }
        } catch {
          copied = false
        }
        if (!copied) {
          try {
            const area = document.createElement('textarea')
            area.value = value
            area.style.position = 'fixed'
            area.style.top = '0'
            area.style.left = '0'
            area.style.opacity = '0'
            area.setAttribute('readonly', '')
            document.body.appendChild(area)
            area.select()
            area.setSelectionRange(0, area.value.length)
            copied = document.execCommand('copy')
            document.body.removeChild(area)
          } catch {
            copied = false
          }
        }
        setNotice(copied ? { kind: 'ok', text: copiedText } : { kind: 'error', text: failedText })
      }, [])

      /**
       * Copy one full revision number.
       * @param {string} hash - the revision number to copy.
       * @returns {Promise<void>} settles after the notice is set.
       */
      const copyRevision = useCallback(async (hash) => {
        const text = String(hash ?? '')
        await copyText(text, t('notice.copied', { hash: text }), t('notice.copyFailed'))
      }, [copyText, t])

      /**
       * Open the file row's context menu at the pointer. The row keeps its own
       * status because the entries it offers depend on it.
       * @param {object} file - the right-clicked status entry.
       * @param {MouseEvent} event - the contextmenu event carrying the point.
       * @returns {void}
       */
      const openFileMenu = useCallback((file, event) => {
        event.preventDefault()
        const root = rootRef.current
        const box = root === null ? null : root.getBoundingClientRect()
        setFileMenu({
          file,
          x: event.clientX - (box === null ? 0 : box.left),
          y: event.clientY - (box === null ? 0 : box.top),
        })
      }, [])

      /**
       * Take one side of a conflicted file. The Host checks that side out and
       * stages it, so the path leaves the conflict list ready to commit.
       * @param {object} file - the status entry that asked.
       * @param {'ours' | 'theirs'} side - the version to keep.
       * @returns {Promise<void>} settles after the notice is set.
       */
      const resolveConflict = useCallback(async (file, side) => {
        if (busyRef.current) return
        busyRef.current = true
        requestRef.current += 1
        setBusy(true)
        setNotice(null)
        try {
          const result = await api('resolve', { cwd, sessionId, path: file.path, side })
          if (result.status !== null && result.status !== undefined) setData({ ...result.status, cwd })
          if (selectedPath === file.path) {
            window.clearTimeout(editTimerRef.current)
            diffTokenRef.current += 1
            setSelectedPath('')
            setPreview(null)
          }
          setNotice({
            kind: 'ok',
            text: t(side === 'ours' ? 'notice.resolvedOurs' : 'notice.resolvedTheirs', { path: file.path }),
          })
        } catch (error) {
          setNotice({ kind: 'error', text: t('error.resolve', { message: error instanceof Error ? error.message : String(error) }) })
        } finally {
          busyRef.current = false
          setBusy(false)
        }
      }, [cwd, selectedPath, sessionId, t])

      /**
       * Write one path into the repository's own `.gitignore`, creating that
       * file when the project has none. The Host answers with a fresh status,
       * so the ignored file leaves the list without another round trip.
       * @param {string} path - repository-relative path.
       * @returns {Promise<void>} settles after the notice is set.
       */
      const runGitignore = useCallback(async (path) => {
        if (path === '' || busyRef.current) return
        busyRef.current = true
        requestRef.current += 1
        setBusy(true)
        setNotice(null)
        try {
          const result = await api('gitignore', { cwd, sessionId, path })
          setSelected(previous => {
            if (!previous.has(path)) return previous
            const next = new Set(previous)
            next.delete(path)
            return next
          })
          if (selectedPath === path) {
            window.clearTimeout(editTimerRef.current)
            diffTokenRef.current += 1
            setSelectedPath('')
            setPreview(null)
          }
          if (result.status !== null && result.status !== undefined) setData({ ...result.status, cwd })
          setNotice({
            kind: 'ok',
            text: t(result.added === true ? 'notice.ignored' : 'notice.ignoredKept', { path }),
          })
        } catch (error) {
          setNotice({ kind: 'error', text: t('error.ignore', { message: error instanceof Error ? error.message : String(error) }) })
        } finally {
          busyRef.current = false
          setBusy(false)
        }
      }, [busy, cwd, selectedPath, sessionId, t])

      /**
       * Run one entry of the file menu, then take the menu away. The
       * destructive entries stop at a confirmation that says what it costs.
       * @param {string} id - copyName | copyPath | rollback | delete | ignore |
       *   acceptOurs | acceptTheirs | history.
       * @returns {void}
       */
      const runFileMenuAction = useCallback((id) => {
        if (fileMenu === null) return
        const file = fileMenu.file
        setFileMenu(null)
        if (id === 'copyName') {
          const name = fileBaseName(file.path)
          void copyText(name, t('notice.copiedName', { name }), t('file.copyFailed'))
          return
        }
        if (id === 'copyPath') {
          const full = absolutePath(data?.repo?.root, file.path)
          void copyText(full, t('notice.copiedPath', { path: full }), t('file.copyFailed'))
          return
        }
        if (id === 'rollback') {
          setRollbackTarget({ paths: [file.path], action: file.kind === 'added' ? 'unstage' : 'rollback' })
          return
        }
        if (id === 'delete') {
          setRollbackTarget({ paths: [file.path], action: 'delete' })
          return
        }
        if (id === 'ignore') {
          void runGitignore(file.path)
          return
        }
        if (id === 'acceptOurs' || id === 'acceptTheirs') {
          void resolveConflict(file, id === 'acceptOurs' ? 'ours' : 'theirs')
          return
        }
        if (id === 'history') void openFileHistory(file)
      }, [copyText, data, fileMenu, openFileHistory, resolveConflict, runGitignore, t])

      /**
       * Run one entry of the commit menu, then take the menu away.
       * @param {string} id - copyRevision | newBranch | newTag | cherryPick |
       *   revert | pushUpTo | reset.
       */
      const runCommitMenuAction = useCallback((id) => {
        if (commitMenu === null) return
        const hash = commitMenu.fullHash ?? commitMenu.hash
        const short = hash.slice(0, 7)
        setCommitMenu(null)
        if (id === 'copyRevision') {
          void copyRevision(hash)
          return
        }
        if (id === 'newBranch') {
          setDialog({
            kind: 'prompt',
            title: t('prompt.newBranch'),
            verb: t('verb.branch'),
            label: t('prompt.branchName'),
            placeholder: t('prompt.branchName'),
            hint: t('prompt.branchFrom', { ref: short }),
            value: '',
            method: 'branch',
            field: 'name',
            extra: { action: 'create', checkout: true, start: hash },
          })
          return
        }
        if (id === 'newTag') {
          setDialog({
            kind: 'tag',
            title: t('prompt.newTag'),
            label: t('prompt.tagName'),
            placeholder: t('prompt.tagName'),
            hint: t('prompt.tagAt', { ref: short }),
            value: '',
            message: '',
            extra: { action: 'create', rev: hash },
          })
          return
        }
        if (id === 'pushUpTo') {
          void openPushDialog(hash)
          return
        }
        runHistoryAction(id, { hash: commitMenu.hash })
      }, [commitMenu, copyRevision, openPushDialog, runHistoryAction, t])

      /**
       * Open the remote manager with the table read from the host.
       * @returns {Promise<void>} settles when the rows are in state.
       */
      const openRemotes = useCallback(async () => {
        setDialog({ kind: 'remotes', title: t('remote.title'), loading: true, error: '', rows: [], original: [] })
        try {
          const answer = await api('remotes', { cwd })
          const original = Array.isArray(answer.remotes) ? answer.remotes : []
          setDialog(previous => (previous === null || previous.kind !== 'remotes'
            ? previous
            : {
              ...previous,
              loading: false,
              original,
              rows: original.map(row => ({ name: row.name, url: row.url, originName: row.name })),
            }))
        } catch (error) {
          setDialog(previous => (previous === null || previous.kind !== 'remotes'
            ? previous
            : { ...previous, loading: false, error: errorText(t, error) }))
        }
      }, [cwd, t])

      /**
       * Read the stash table into the open dialog. A failed read leaves the
       * rows empty but keeps the reason, so the panel never claims "no stashes"
       * on top of an error.
       * @returns {Promise<void>} settles when the rows are in state.
       */
      const reloadStashes = useCallback(async () => {
        try {
          const answer = await api('stash', { cwd, action: 'list' })
          setDialog(previous => (previous === null || previous.kind !== 'stash'
            ? previous
            : {
              ...previous,
              loading: false,
              error: '',
              rows: Array.isArray(answer.stashes) ? answer.stashes : [],
            }))
        } catch (error) {
          setDialog(previous => (previous === null || previous.kind !== 'stash'
            ? previous
            : { ...previous, loading: false, error: errorText(t, error) }))
        }
      }, [cwd, t])

      /**
       * Open the stash list. This replaces the old "restore the newest stash"
       * shortcut: a stash stack is useless if only its top is reachable.
       * @returns {Promise<void>} settles when the list has arrived.
       */
      const openStashes = useCallback(async () => {
        if (opBusy) return
        setDialog({
          kind: 'stash',
          title: t('stash.title'),
          loading: true,
          error: '',
          rows: [],
          busy: '',
          selected: null,
          diff: '',
          diffError: '',
          diffLoading: false,
          truncated: false,
        })
        await reloadStashes()
      }, [opBusy, reloadStashes, t])

      /**
       * Apply, pop or drop one stash by number, then refresh the panel around
       * the dialog. Popping and dropping remove the row the diff belongs to.
       * @param {number} index - the stash number.
       * @param {'apply' | 'pop' | 'drop'} action - what to do with it.
       * @returns {Promise<boolean>} whether the operation succeeded.
       */
      const runStashAction = useCallback(async (index, action) => {
        if (opBusy) return false
        const ref = `stash@{${index}}`
        setDialog(previous => (previous === null || previous.kind !== 'stash'
          ? previous
          : { ...previous, busy: action }))
        setNotice(null)
        try {
          const result = await api('stash', { cwd, sessionId, action, index })
          if (result.status !== null && result.status !== undefined) setData({ ...result.status, cwd })
          setBranchData(null)
          setDialog(previous => (previous === null || previous.kind !== 'stash'
            ? previous
            : {
              ...previous,
              busy: '',
              selected: previous.selected === index && action !== 'apply' ? null : previous.selected,
              diff: previous.selected === index && action !== 'apply' ? '' : previous.diff,
              diffError: previous.selected === index && action !== 'apply' ? '' : previous.diffError,
            }))
          await reloadStashes()
          setNotice({
            kind: 'ok',
            text: t(action === 'apply' ? 'notice.stashApplied' : action === 'pop' ? 'notice.stashPopped' : 'notice.stashDropped', { ref }),
          })
          return true
        } catch (error) {
          setDialog(previous => (previous === null || previous.kind !== 'stash'
            ? previous
            : { ...previous, busy: '' }))
          setNotice({ kind: 'error', text: t('error.stash', { message: errorText(t, error) }) })
          return false
        }
      }, [cwd, opBusy, reloadStashes, sessionId, t])

      /**
       * Drop one stash after the confirmation the dialog cannot skip.
       * @param {number} index - the stash number.
       * @returns {Promise<void>} settles when the list is shown again.
       */
      const dropStash = useCallback(async (index) => {
        const done = await runStashAction(index, 'drop')
        if (done) await openStashes()
      }, [openStashes, runStashAction])

      /**
       * Ask before dropping: a stash is the only copy of that work.
       * @param {object} row - the stash row that asked.
       * @returns {void}
       */
      const confirmStashDrop = useCallback((row) => {
        setDialog({
          kind: 'confirm',
          title: t('confirm.stashDrop', { ref: row.ref }),
          body: t('confirm.stashDropBody'),
          confirm: t('stash.drop'),
          danger: true,
          run: () => { void dropStash(row.index) },
        })
      }, [dropStash, t])

      /**
       * Show one stash's patch under its row, or fold it away again.
       * @param {number} index - the stash number.
       * @returns {Promise<void>} settles when the patch has arrived.
       */
      const viewStash = useCallback(async (index) => {
        if (dialog === null || dialog.kind !== 'stash') return
        if (dialog.selected === index) {
          setDialog(previous => (previous === null || previous.kind !== 'stash'
            ? previous
            : { ...previous, selected: null, diff: '', diffError: '', truncated: false }))
          return
        }
        setDialog(previous => (previous === null || previous.kind !== 'stash'
          ? previous
          : { ...previous, selected: index, diff: '', diffError: '', diffLoading: true, truncated: false }))
        try {
          const answer = await api('stash', { cwd, action: 'show', index })
          setDialog(previous => (previous === null || previous.kind !== 'stash' || previous.selected !== index
            ? previous
            : {
              ...previous,
              diffLoading: false,
              diff: typeof answer.diff === 'string' ? answer.diff : '',
              truncated: answer.truncated === true,
            }))
        } catch (error) {
          setDialog(previous => (previous === null || previous.kind !== 'stash' || previous.selected !== index
            ? previous
            : { ...previous, diffLoading: false, diffError: errorText(t, error) }))
        }
      }, [cwd, dialog, t])

      /**
       * Ask for the account one remote needs. The token is typed into a masked
       * field and travels only as far as git's own credential helper.
       * @param {string} name - the remote to authenticate against.
       */
      const openCredential = useCallback((name) => {
        setDialog({
          kind: 'credential',
          title: t('remote.credential', { name }),
          hint: t('remote.credentialHint'),
          name,
          username: '',
          password: '',
          error: '',
        })
      }, [t])

      /**
       * Apply the edited remote table as one ordered batch of git calls.
       * @param {Array<object>} rows - the draft table.
       * @param {Array<object>} original - the table as it was loaded.
       * @returns {Promise<void>} settles when every operation has run.
       */
      const saveRemotes = useCallback(async (rows, original) => {
        const ops = diffRemotes(original, rows)
        if (ops.length === 0) {
          setDialog(null)
          return
        }
        setOpBusy(true)
        setNotice(null)
        try {
          let last = null
          let authName = ''
          for (const op of ops) {
            last = await api('remote', { cwd, sessionId, ...op })
            if (last.needsAuth === true) authName = last.authName ?? op.name
          }
          if (last !== null && last.status !== null && last.status !== undefined) setData({ ...last.status, cwd })
          setDialog(null)
          setBranchData(null)
          // A remote that will not answer without credentials is not a saved
          // remote yet: ask for the account here instead of at the next push.
          if (authName !== '') {
            setNotice({ kind: 'error', text: t('remote.authNeeded', { name: authName }) })
            openCredential(authName)
            return
          }
          setNotice({ kind: 'ok', text: t('remote.done') })
        } catch (error) {
          setNotice({ kind: 'error', text: t('op.failed', { label: t('remote.title'), message: errorText(t, error) }) })
          setDialog(null)
          setBranchData(null)
          await refresh({ silent: true })
        } finally {
          setOpBusy(false)
        }
      }, [cwd, openCredential, refresh, sessionId, t])

      /**
       * Store one remote's credentials, then let the Host prove they work.
       * @param {object} draft - the credential dialog.
       * @returns {Promise<void>} settles when git has answered.
       */
      const saveCredential = useCallback(async (draft) => {
        setOpBusy(true)
        setNotice(null)
        try {
          const answer = await api('remote', {
            cwd,
            sessionId,
            action: 'credential',
            name: draft.name,
            username: draft.username,
            password: draft.password,
          })
          setDialog(null)
          setBranchData(null)
          setNotice(answer.needsAuth === true
            ? { kind: 'error', text: t('remote.credentialFailed', { name: draft.name }) }
            : { kind: 'ok', text: t('remote.credentialDone') })
          await refresh({ silent: true })
        } catch (error) {
          // The token stays out of the notice: only the dialog shows the reason.
          setDialog(previous => (previous === null || previous.kind !== 'credential'
            ? previous
            : { ...previous, error: errorText(t, error) }))
        } finally {
          setOpBusy(false)
        }
      }, [cwd, refresh, sessionId, t])
      /**
       * Delete a branch, and ask again with force when git says it is unmerged.
       * @param {object} branch - the branch row.
       * @param {boolean} force - whether to override the unmerged check.
       * @returns {Promise<void>} settles when the delete has run.
       */
      const deleteBranch = useCallback(async (branch, force) => {
        const done = await runOp('branch', { action: 'delete', name: branch.name, force }, t('branch.delete'), true)
        if (done === null && force !== true) {
          setDialog({
            kind: 'confirm',
            title: t('confirm.deleteUnmerged', { ref: branch.name }),
            body: t('confirm.deleteBody'),
            confirm: t('branch.delete'),
            danger: true,
            run: () => { void deleteBranch(branch, true) },
          })
        }
      }, [runOp, t])

      /**
       * Do what one popup row asked for.
       * @param {object} action - `{ id, label, command }` from the popup.
       * @param {object | null} branch - the branch row it belongs to, if any.
       */
      const runAction = useCallback((action, branch) => {
        const label = t(OP_VERB[action.id] ?? 'branch.menu')
        const name = branch === null || branch === undefined ? '' : branch.name
        switch (action.id) {
          case 'update':
            void runOp('pull', { strategy: prefs.updateStrategy }, label, true)
            break
          case 'fetch':
            void runOp('fetch', {}, label, true)
            break
          case 'push':
            // The dialog previews the push; closing it after a successful one
            // happens in submitPush.
            setBranchOpen(false)
            setBranchExpanded('')
            void openPushDialog()
            break
          case 'stash':
            void runOp('stash', { action: 'push' }, label, true)
            break
          case 'stashPop':
            // The list, not just its top: the dialog offers apply, pop, drop
            // and a look at the contents of any entry.
            void openStashes()
            break
          case 'checkout':
            void runOp('checkout', { rev: name, smart: true }, label, true)
            break
          case 'merge':
            setDialog({
              kind: 'prompt',
              title: t('branch.merge', { ref: name, current: branchData?.current ?? '' }),
              verb: label,
              label: t('merge.squash'),
              hint: t('merge.squashHint'),
              value: '',
              select: ['off', 'squash'],
              method: 'merge',
              field: 'squash',
              extra: { ref: name },
            })
            break
          case 'rebase':
            void runOp('rebase', { onto: name }, label, true)
            break
          case 'trackAs':
            void runOp('tracking', { upstream: name }, label, true)
            break
          case 'compare':
            void openCompare(branch)
            break
          case 'remotes':
            void openRemotes()
            break
          case 'delete':
            void deleteBranch(branch, false)
            break
          case 'deleteRemote':
            if (branch === null || branch === undefined) break
            setDialog({
              kind: 'confirm',
              title: t('confirm.deleteRemote', { remote: branch.remote, branch: branch.branch }),
              body: t('confirm.deleteRemoteBody'),
              confirm: t('branch.deleteRemote'),
              danger: true,
              run: () => {
                void runOp('branch', {
                  action: 'delete',
                  kind: 'remote',
                  name: branch.branch,
                  remote: branch.remote,
                }, t('branch.deleteRemote'), true).then(result => {
                  if (result !== null && result.gone === true) {
                    setNotice({
                      kind: 'ok',
                      text: t('branch.deleteRemoteGone', { ref: `${branch.remote}/${branch.branch}` }),
                    })
                  }
                })
              },
            })
            break
          case 'pushTag': {
            const remotes = Array.isArray(branchData?.remotes) ? branchData.remotes : []
            if (remotes.length === 0) break
            setDialog({
              kind: 'prompt',
              title: t('prompt.pushTag', { ref: name }),
              verb: t('verb.push'),
              label: t('pushDialog.remote'),
              value: remotes.includes('origin') ? 'origin' : remotes[0],
              select: remotes,
              method: 'tag',
              field: 'remote',
              extra: { action: 'push', name },
            })
            break
          }
          case 'deleteTag':
            setDialog({
              kind: 'confirm',
              title: t('confirm.deleteTag', { ref: name }),
              body: t('confirm.deleteTagBody'),
              confirm: t('branch.deleteTag'),
              danger: true,
              run: () => { void runOp('tag', { action: 'delete', name }, t('branch.deleteTag'), true) },
            })
            break
          case 'newBranch':
            setDialog({
              kind: 'prompt',
              title: t('prompt.newBranch'),
              verb: label,
              label: t('prompt.branchName'),
              placeholder: t('prompt.branchName'),
              hint: branchData?.current ? t('prompt.branchFrom', { ref: branchData.current }) : '',
              value: '',
              method: 'branch',
              field: 'name',
              extra: { action: 'create', checkout: true },
            })
            break
          case 'newFrom':
            setDialog({
              kind: 'prompt',
              title: t('prompt.newBranch'),
              verb: label,
              label: t('prompt.branchName'),
              placeholder: t('prompt.branchName'),
              hint: t('prompt.branchFrom', { ref: name }),
              value: '',
              method: 'branch',
              field: 'name',
              extra: { action: 'create', checkout: true, start: name },
            })
            break
          case 'checkoutRev':
            setDialog({
              kind: 'prompt',
              title: t('prompt.checkoutRev'),
              verb: label,
              label: t('prompt.revName'),
              placeholder: 'v1.2.0',
              value: '',
              method: 'checkout',
              field: 'rev',
              extra: { smart: true },
            })
            break
          case 'rename':
            setDialog({
              kind: 'prompt',
              title: t('prompt.rename', { ref: name }),
              verb: label,
              label: t('remote.renameTo'),
              value: name,
              method: 'branch',
              field: 'newName',
              extra: { action: 'rename', name },
            })
            break
          case 'tracking':
            setDialog({
              kind: 'prompt',
              title: t('branch.tracking'),
              verb: label,
              label: t('prompt.tracking'),
              value: branchData?.upstream ?? '',
              select: (branchData?.remote ?? []).map(row => row.name),
              method: 'tracking',
              field: 'upstream',
              extra: {},
            })
            break
          default:
            break
        }
      }, [branchData, deleteBranch, openCompare, openPushDialog, openRemotes, openStashes, prefs, runOp, setBranchExpanded, setBranchOpen, t])

      /**
       * Edit one field of the open dialog.
       * @param {string} field - the field name.
       * @param {string} value - its new text.
       */
      const editDialog = useCallback((field, value) => {
        // Typing again means the old complaint no longer stands.
        setDialog(previous => (previous === null
          ? previous
          : { ...previous, [field]: value, error: '' }))
      }, [])

      /**
       * Edit one row of the remote table.
       * @param {number} index - the row, or -1 for the append and remove actions.
       * @param {string} field - 'name', 'url', 'add' or 'remove'.
       * @param {string} value - the new text.
       */
      const editRemoteRow = useCallback((index, field, value) => {
        setDialog(previous => {
          if (previous === null || previous.kind !== 'remotes') return previous
          const rows = (previous.rows ?? []).map(row => ({ ...row }))
          if (field === 'add') return { ...previous, rows: [...rows, { name: '', url: '', originName: '' }] }
          if (field === 'remove') return { ...previous, rows: rows.filter((_, at) => at !== index) }
          if (rows[index] === undefined) return previous
          rows[index] = { ...rows[index], [field]: value }
          return { ...previous, rows, error: '' }
        })
      }, [])

      /** Run the open dialog's action. */
      const submitDialog = useCallback(() => {
        if (dialog === null || dialog === undefined) return
        if (dialog.kind === 'push') {
          void submitPush(dialog)
          return
        }
        // A hard reset throws work away, so the picker asks once more.
        if (dialog.method === 'reset' && dialog.value === 'hard') {
          setDialog({
            kind: 'confirm',
            title: t('reset.title', { ref: dialog.extra?.rev ?? '' }),
            body: t('reset.bodyHard', { branch: dialog.extra?.branch ?? 'HEAD', ref: dialog.extra?.rev ?? '' }),
            confirm: t('history.resetHard'),
            danger: true,
            run: () => { void runOp('reset', { ...dialog.extra, mode: 'hard' }, t('verb.reset'), false) },
          })
          return
        }
        if (dialog.kind === 'remotes') {
          const rows = (dialog.rows ?? []).map(row => ({ ...row, name: String(row.name).trim(), url: String(row.url).trim() }))
          if (rows.some(row => row.name === '' || row.url === '')) {
            setDialog(previous => (previous === null || previous.kind !== 'remotes'
              ? previous
              : { ...previous, error: t('remote.incomplete') }))
            return
          }
          void saveRemotes(rows, dialog.original ?? [])
          return
        }
        if (typeof dialog.run === 'function') {
          const run = dialog.run
          setDialog(null)
          run()
          return
        }
        if (dialog.kind === 'credential') {
          const username = String(dialog.username ?? '').trim()
          const password = String(dialog.password ?? '')
          if (username === '' || password === '') {
            setDialog(previous => (previous === null || previous.kind !== 'credential'
              ? previous
              : { ...previous, error: t('remote.credentialIncomplete') }))
            return
          }
          void saveCredential({ ...dialog, username, password })
          return
        }
        // The tag form carries a second field; an empty one means a
        // lightweight tag, a filled one an annotated tag.
        if (dialog.kind === 'tag') {
          const name = String(dialog.value ?? '').trim()
          if (name === '') return
          setDialog(null)
          void runOp('tag', {
            ...(dialog.extra ?? {}),
            name,
            message: String(dialog.message ?? '').trim(),
          }, t('verb.tag'), true)
          return
        }
        if (dialog.method === undefined) {
          setDialog(null)
          return
        }
        const value = String(dialog.value ?? '').trim()
        if (dialog.select === undefined && value === '') return
        const payload = { ...dialog.extra }
        // A boolean field reads the pick as a switch; '' is the dialog's own
        // "not chosen" entry and lands as false.
        if (dialog.field === 'squash') payload.squash = value === 'squash'
        else payload[dialog.field] = value
        setDialog(null)
        void runOp(dialog.method, payload, dialog.verb ?? dialog.title, true)
      }, [dialog, runOp, saveCredential, saveRemotes, submitPush, t])

      const toggleDir = useCallback((key) => {
        setCollapsedDirs(previous => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      const expandAllDirs = useCallback(() => setCollapsedDirs(new Set()), [])
      const collapseAllDirs = useCallback(() => {
        const all = new Set()
        for (const file of files) {
          const parts = file.path.split('/')
          for (let index = 1; index < parts.length; index += 1) all.add(parts.slice(0, index).join('/'))
        }
        setCollapsedDirs(all)
      }, [files])

      const updatePref = useCallback((field, value) => {
        writePrefs({ ...prefsRef.current, [field]: value })
      }, [])

      const onKeyDown = useCallback((event) => {
        if (event.key === 'Escape') {
          // The split dialog is the topmost layer; its own close also hangs up
          // a running analysis.
          if (splitDialog !== null) {
            closeSplitDialog()
            return
          }
          if (fileMenu !== null) {
            setFileMenu(null)
            return
          }
          if (commitMenu !== null) {
            setCommitMenu(null)
            return
          }
          if (dialog !== null && dialog !== undefined) {
            setDialog(null)
            return
          }
          if (histBranchOpen) {
            setHistBranchOpen(false)
            return
          }
          if (branchOpen) {
            setBranchOpen(false)
            setBranchExpanded('')
          }
          return
        }
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          event.preventDefault()
          // The split dialog owns the keyboard while it is open; Enter confirms
          // the plan rather than the commit box behind it.
          if (splitDialog !== null) {
            if (splitDialog.phase === 'ready') runSplit()
            return
          }
          if (dialog !== null && dialog !== undefined && dialog.kind !== 'remotes') {
            submitDialog()
            return
          }
          void submit(false)
        }
      }, [branchOpen, histBranchOpen, dialog, submit, submitDialog, commitMenu, fileMenu, splitDialog, closeSplitDialog, runSplit])



      const branch = view?.repo?.branch
      const branchText = branch !== null && branch !== undefined && branch !== ''
        ? branch
        : (view?.repo !== null && view?.repo !== undefined ? t('branch.detached') : '')

      return h('div', { className: narrow ? 'dshgc-root dshgc-narrow' : 'dshgc-root', ref: rootRef, onKeyDown, ...tipHandlers },
        h('style', null, CSS),
        h('div', { className: 'dshgc-top' },
          h('span', { className: 'dshgc-top-label' }, t('header.project')),
          h('select', {
            id: 'dshgc-project-select',
            className: 'dshgc-select',
            value: projectOptions.some(option => option.path === cwd) ? cwd : '',
            onChange: chooseProject,
            disabled: projectOptions.length <= 1,
            title: cwd,
            'aria-label': t('header.project'),
          },
            projectOptions.length === 0
              ? h('option', { value: '' }, discovered === undefined ? t('header.searching') : t('header.noRepos'))
              : [
                ...projectOptions.map(option => h('option', { key: option.path, value: option.path }, option.name)),
                ...(discovered?.truncated === true ? [h('option', { key: '__truncated', value: '', disabled: true }, t('header.truncated'))] : []),
              ],
          ),
          branchText !== '' ? h('span', { className: 'dshgc-top-sep' }) : null,
          branchText !== ''
            ? h('span', { className: 'dshgc-top-label' }, t('header.branch'))
            : null,
          branchText !== '' ? h('div', { className: 'dshgc-branch-wrap', ref: branchWrapRef },
            h('button', {
              type: 'button',
              className: `dshgc-pill dshgc-pill-button${branchOpen ? ' dshgc-pill-open' : ''}`,
              title: view?.repo?.root ?? '',
              'aria-label': t('branch.button'),
              'aria-expanded': branchOpen,
              disabled: opBusy,
              onClick: openBranchPopup,
            },
              h('span', { className: 'dshgc-branch-mark', 'aria-hidden': 'true' }, h(BranchIcon)),
              h('span', { className: 'dshgc-pill-text' }, branchText),
              h(Chevron, { open: branchOpen }),
            ),
            branchOpen ? renderBranchPopup({
              t,
              data: branchData,
              loading: branchLoading,
              query: branchQuery,
              expanded: branchExpanded,
              busy: opBusy,
              popRef: branchPopRef,
              activeRowRef: branchRowRef,
              onQuery: setBranchQuery,
              onToggle: setBranchExpanded,
              onAction: runAction,
              collapsedRemotes,
              onToggleRemote: remote => setCollapsedRemotes(previous => {
                const next = new Set(previous)
                if (next.has(remote)) next.delete(remote)
                else next.add(remote)
                return next
              }),
            }) : null,
            branchOpen
              ? renderBranchSubmenu({
                t,
                branch: findBranch(branchData, branchQuery, branchExpanded),
                data: branchData,
                busy: opBusy,
                subRef: branchSubRef,
                onAction: runAction,
              })
              : null,
          ) : null,
          view?.repo?.ahead > 0 ? h('span', { className: 'dshgc-pill dshgc-pill-dim' }, t('branch.ahead', { count: view.repo.ahead })) : null,
          view?.repo?.behind > 0 ? h('span', { className: 'dshgc-pill dshgc-pill-dim' }, t('branch.behind', { count: view.repo.behind })) : null,
          view?.repo !== null && view?.repo !== undefined
            ? h('span', { className: 'dshgc-top-sep' })
            : null,
          view?.repo !== null && view?.repo !== undefined
            ? h('span', { className: 'dshgc-top-label' }, t('header.changes'))
            : null,
          view?.repo !== null && view?.repo !== undefined
            ? h('span', { className: 'dshgc-count' }, t('header.files', { count: files.length }))
            : null,
          h('div', { className: 'dshgc-top-grow' }),
          // The history toggle lives in the header, not the toolbar: the
          // toolbar swaps its whole action set while history is open, and the
          // way back has to stay put.
          h('button', {
            type: 'button', className: `dshgc-icon-button dshgc-tip ${historyOpen ? 'dshgc-icon-button-on' : ''}`,
            title: t('header.history'), 'aria-label': t('header.history'), 'data-tip': t('header.history'), 'aria-pressed': historyOpen,
            disabled: busy || cwd === '' || view?.repo === null || view?.repo === undefined,
            onClick: toggleHistory,
          }, h(HistoryIcon)),
          // Panel settings sit beside the history toggle, top-right, so they
          // stay reachable in both the working-tree and history toolbars.
          h('div', { className: 'dshgc-settings-wrap dshgc-settings-top', ref: settingsWrapRef },
            h('button', {
              type: 'button', className: `dshgc-icon-button dshgc-tip ${settingsOpen ? 'dshgc-icon-button-on' : ''}`,
              title: t('toolbar.settings'), 'aria-label': t('toolbar.settings'), 'data-tip': t('toolbar.settings'), 'aria-expanded': settingsOpen,
              onClick: () => setSettingsOpen(value => !value),
            }, h(GearIcon)),
            settingsOpen ? h('div', { className: 'dshgc-popover', role: 'group', 'aria-label': t('settings.title') },
              h('label', { className: 'dshgc-pref' },
                h('input', { type: 'checkbox', checked: prefs.autoRefresh, onChange: event => updatePref('autoRefresh', event.target.checked) }),
                h('span', null, t('settings.autoRefresh')),
              ),
              h('label', { className: 'dshgc-pref' },
                h('input', { type: 'checkbox', checked: prefs.selectByDefault, onChange: event => updatePref('selectByDefault', event.target.checked) }),
                h('span', null, t('settings.selectByDefault')),
              ),
              h('label', { className: 'dshgc-pref dshgc-pref-row' },
                h('span', null, t('settings.update')),
                h('select', {
                  className: 'dshgc-select dshgc-select-tight',
                  value: prefs.updateStrategy,
                  'aria-label': t('settings.update'),
                  onChange: event => updatePref('updateStrategy', event.target.value),
                },
                  h('option', { value: 'merge' }, t('settings.update.merge')),
                  h('option', { value: 'rebase' }, t('settings.update.rebase')),
                  h('option', { value: 'ff-only' }, t('settings.update.ffOnly')),
                ),
              ),
              placementReady ? h('label', { className: 'dshgc-pref dshgc-pref-row' },
                h('span', null, t('card.placement')),
                h('select', {
                  className: 'dshgc-select dshgc-select-tight',
                  value: placementShown,
                  'aria-label': t('card.placement'),
                  disabled: placementDisabled,
                  onChange: event => {
                    const value = event.target.value
                    if (placementForm === null || value === placementShown || placementDisabled) return
                    setPlacementPending(value)
                    void placementForm.set('placement', value).finally(() => setPlacementPending(''))
                  },
                },
                  ...panelPlacementOptions(diffSeatReady).map(option => h('option', {
                    key: option.value,
                    value: option.value,
                    disabled: option.disabled,
                  }, t(option.label))),
                ),
              ) : null,
              h('label', { className: 'dshgc-pref dshgc-pref-row' },
                h('span', null, t('settings.diffPlacement')),
                h('select', {
                  className: 'dshgc-select dshgc-select-tight',
                  value: prefs.diffPlacement,
                  'aria-label': t('settings.diffPlacement'),
                  onChange: event => updatePref('diffPlacement', event.target.value),
                },
                  // The middle seat reads differently once the panel itself is
                  // a sidebar tab; without the sidebar services only the inline
                  // seat can actually be offered.
                  ...diffPlacementOptions().map(option => h('option', {
                    key: option.value,
                    value: option.value,
                    disabled: option.value !== 'inline' && !diffSeatReady,
                  }, t(option.label))),
                ),
              ),
            ) : null,
          ),
          h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip', title: t('header.refresh'), 'aria-label': t('header.refresh'), 'data-tip': t('header.refresh'),
            onClick: () => { void refresh(); if (historyOpenRef.current) void loadHistory(0) }, disabled: loading || busy || cwd === '',
          }, h(RefreshIcon)),
        ),
        view?.repo !== null && view?.repo !== undefined ? h('div', { className: `dshgc-toolbar${historyOpen ? ' dshgc-toolbar-history' : ''}` },
          h('span', { className: 'dshgc-toolbar-label' }, t('toolbar.label')),
          // History mode swaps the whole action set for IDEA-style log filters.
          historyOpen ? h('span', { className: 'dshgc-filter' },
            h('input', {
              type: 'search', className: 'dshgc-filter-input dshgc-filter-search',
              value: historyQuery, placeholder: t('history.search'), 'aria-label': t('history.search'),
              onChange: event => setHistoryQuery(event.target.value),
            }),
            historyQuery !== '' ? filterClear(() => setHistoryQuery('')) : null,
          ) : null,
          historyOpen ? h('div', { className: 'dshgc-branch-wrap', ref: histBranchWrapRef },
            // Closed, the filter wears the same box as the user / date selects;
            // open, it drops the branch popup instead of a native list.
            h('button', {
              type: 'button',
              className: `dshgc-select dshgc-select-tight dshgc-select-button${historyFilters.ref === '' ? ' dshgc-select-placeholder' : ''}${histBranchOpen ? ' dshgc-select-button-open' : ''}`,
              title: historyFilters.ref === '' ? t('history.branchHint') : undefined,
              'aria-label': t('history.branch'),
              'aria-expanded': histBranchOpen,
              onClick: openHistBranchPopup,
            },
              h('span', { className: 'dshgc-select-button-text' },
                historyFilters.ref === '' ? t('history.branch') : (historyFilters.ref === 'HEAD' ? t('history.branchAll') : historyFilters.ref)),
              // A picked ref says so on the box itself, not only in the popup.
              historyFilters.ref !== '' ? h('span', { className: 'dshgc-branch-badge dshgc-branch-badge-on' }, '✓') : null,
              h('span', { className: 'dshgc-select-arrow', 'aria-hidden': 'true' }),
            ),
            historyFilters.ref !== '' ? filterClear(() => setHistoryFilter('ref', '')) : null,
            histBranchOpen ? renderBranchPopup({
              t,
              data: branchData,
              loading: branchLoading,
              query: histBranchQuery,
              onQuery: setHistBranchQuery,
              collapsedRemotes,
              onToggleRemote: remote => setCollapsedRemotes(previous => {
                const next = new Set(previous)
                if (next.has(remote)) next.delete(remote)
                else next.add(remote)
                return next
              }),
              picked: historyFilters.ref,
              onPick: value => {
                setHistBranchOpen(false)
                setHistoryFilter('ref', value)
              },
            }) : null,
          ) : null,
          // No "all" row: the hidden placeholder stands for unselected = all,
          // and the × beside the control is the way back to it.
          historyOpen ? h('span', { className: 'dshgc-filter' },
            h('select', {
              className: `dshgc-select dshgc-select-tight${historyFilters.author === '' ? ' dshgc-select-placeholder' : ''}`,
              value: historyFilters.author, 'aria-label': t('history.user'),
              onChange: event => setHistoryFilter('author', event.target.value),
            },
              h('option', { value: '', disabled: true, hidden: true }, t('history.user')),
              ...historyAuthors.map(name => h('option', { key: name, value: name }, name)),
            ),
            historyFilters.author !== '' ? filterClear(() => setHistoryFilter('author', '')) : null,
          ) : null,
          historyOpen ? h('span', { className: 'dshgc-filter' },
            h('select', {
              className: `dshgc-select dshgc-select-tight${historyFilters.since === '' ? ' dshgc-select-placeholder' : ''}`,
              value: historyFilters.since, 'aria-label': t('history.date'),
              onChange: event => setHistoryFilter('since', event.target.value),
            },
              h('option', { value: '', disabled: true, hidden: true }, t('history.date')),
              h('option', { value: 'today' }, t('history.dateToday')),
              h('option', { value: '7' }, t('history.date7')),
              h('option', { value: '30' }, t('history.date30')),
            ),
            historyFilters.since !== '' ? filterClear(() => setHistoryFilter('since', '')) : null,
          ) : null,
          historyOpen ? h('span', { className: 'dshgc-filter' },
            h('input', {
              type: 'text', className: 'dshgc-filter-input', value: historyPathDraft, placeholder: t('history.path'), 'aria-label': t('history.path'),
              onChange: event => setHistoryPathDraft(event.target.value),
              onBlur: () => setHistoryFilter('path', historyPathDraft.trim()),
              onKeyDown: event => { if (event.key === 'Enter') setHistoryFilter('path', historyPathDraft.trim()) },
            }),
            historyPathDraft !== '' ? filterClear(() => { setHistoryPathDraft(''); setHistoryFilter('path', '') }) : null,
          ) : null,
          historyOpen ? h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip',
            title: t('toolbar.refreshHistory'), 'aria-label': t('toolbar.refreshHistory'), 'data-tip': t('toolbar.refreshHistory'),
            disabled: busy || opBusy || history?.loading === true,
            onClick: () => { void loadHistory(0) },
          }, h(RefreshIcon)) : null,
          !historyOpen ? h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip',
            title: t('toolbar.update'), 'aria-label': t('toolbar.update'), 'data-tip': t('toolbar.update'),
            disabled: busy || opBusy || cwd === '',
            onClick: () => { void runOp('pull', { strategy: prefs.updateStrategy }, t('sync.update'), false) },
          }, h(PullIcon)) : null,
          !historyOpen ? h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip',
            title: t('toolbar.push'), 'aria-label': t('toolbar.push'), 'data-tip': t('toolbar.push'),
            disabled: busy || opBusy || cwd === '',
            onClick: () => { void openPushDialog() },
          }, h(PushIcon)) : null,
          !historyOpen ? h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip',
            title: t('toolbar.remotes'), 'aria-label': t('toolbar.remotes'), 'data-tip': t('toolbar.remotes'),
            disabled: busy || opBusy || cwd === '',
            onClick: () => { void openRemotes() },
          }, h(RemoteIcon)) : null,
          !historyOpen ? h('span', { className: 'dshgc-toolbar-sep' }) : null,
          !historyOpen ? h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip', title: t('toolbar.rollback'), 'aria-label': t('toolbar.rollback'), 'data-tip': t('toolbar.rollback'),
            disabled: busy || selectedFiles.length === 0,
            onClick: () => setRollbackTarget({ paths: selectedFiles.map(file => file.path) }),
          }, h(RollbackIcon)) : null,
          !historyOpen ? h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip',
            title: externalDiff ? `${t('toolbar.showDiff')} · ${t('list.dblHint')}` : t('toolbar.showDiff'),
            'aria-label': t('toolbar.showDiff'),
            'data-tip': externalDiff ? `${t('toolbar.showDiff')} · ${t('list.dblHint')}` : t('toolbar.showDiff'),
            disabled: busy || selectedPath === '',
            onClick: () => {
              const file = files.find(entry => entry.path === selectedPath)
              if (file !== undefined) void openPreview(file)
            },
          }, h(DiffIcon)) : null,
          !historyOpen ? h('span', { className: 'dshgc-toolbar-sep' }) : null,
          !historyOpen ? h('button', {
            type: 'button', className: `dshgc-icon-button dshgc-tip ${groupByDir ? 'dshgc-icon-button-on' : ''}`,
            title: t('toolbar.group'), 'aria-label': t('toolbar.group'), 'data-tip': t('toolbar.group'), 'aria-pressed': groupByDir,
            onClick: () => setGroupByDir(value => !value),
          }, h(GroupIcon)) : null,
          !historyOpen ? h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip', title: t('toolbar.expandAll'), 'aria-label': t('toolbar.expandAll'), 'data-tip': t('toolbar.expandAll'),
            onClick: expandAllDirs,
          }, h(ExpandIcon)) : null,
          !historyOpen ? h('button', {
            type: 'button', className: 'dshgc-icon-button dshgc-tip', title: t('toolbar.collapseAll'), 'aria-label': t('toolbar.collapseAll'), 'data-tip': t('toolbar.collapseAll'),
            onClick: collapseAllDirs,
          }, h(CollapseIcon)) : null,
        ) : null,
        loadError !== '' && data !== null
          ? h('div', { className: 'dshgc-banner dshgc-banner-error' }, t('error.load', { message: loadError }))
          : null,
        view?.repo?.state !== null && view?.repo?.state !== undefined && view?.repo?.state !== ''
          ? h('div', { className: 'dshgc-banner dshgc-banner-warn' },
            h('span', { className: 'dshgc-banner-text' }, t(`state.${view.repo.state}`)),
            ['merge', 'rebase', 'cherry-pick', 'revert'].includes(view.repo.state)
              ? h('button', {
                type: 'button',
                className: 'dshgc-secondary',
                disabled: busy || opBusy,
                onClick: () => { void runOp(view.repo.state === 'cherry-pick' ? 'cherryPick' : view.repo.state, { action: 'continue' }, t('state.continue'), false) },
              }, t('state.continue'))
              : null,
            ['merge', 'rebase', 'cherry-pick', 'revert'].includes(view.repo.state)
              ? h('button', {
                type: 'button',
                className: 'dshgc-secondary',
                disabled: busy || opBusy,
                onClick: () => { void runOp(view.repo.state === 'cherry-pick' ? 'cherryPick' : view.repo.state, { action: 'abort' }, t('state.abort'), false) },
              }, t('state.abort'))
              : null,
          )
          : null,
        h('div', { className: 'dshgc-body' }, renderBody({
          cwd, data: view, files, loadError, t, selected, toggleSelected, toggleSection,
          groupByDir, collapsedDirs, toggleDir, busy, initRepository, retry: () => { void refresh() },
          collapsedSections, toggleSectionCollapse,
          selectedPath, preview, openPreview, clickFileRow, externalDiff,
          openOnDblClick: opensDiffOnDblClick(prefs.diffPlacement, diffSeatReady),
          seatPlacement: prefs.diffPlacement, seatReady: diffSeatReady,
          onSeatChange: value => updatePref('diffPlacement', value),
          historyOpen, history, historyHash, historyQuery, commitDetail, openCommit, openCommitFile, closeCommitFile, loadHistory,
          amend, runHistoryAction, detached: view?.repo?.detached === true,
          commitMenu, commitMenuRef, onCommitMenu: openCommitMenu,
          onCommitMenuAction: runCommitMenuAction, commitMenuBusy: opBusy,
          fileMenu, fileMenuRef, onFileMenu: openFileMenu,
          onFileMenuAction: runFileMenuAction, fileMenuBusy: busy || opBusy,
          blockToggles: excludedHunks, onToggleBlock: amend ? undefined : toggleHunkBlock,
          fileHistoryPath,
          historyPathFilter: historyFilters.path,
          splitRatio, diffBoxRef, leftPaneRef, rightPaneRef, startSplitDrag, syncPaneScroll,
          listWidth, splitRef, startListDrag,
          saveState, editBodyRef, editGutterRef, onEditInput,
        })),
        notice !== null
          ? h('div', {
            className: `dshgc-notice-bar ${(NOTICE_KIND[notice.kind] ?? NOTICE_KIND.ok).className}`,
            role: (NOTICE_KIND[notice.kind] ?? NOTICE_KIND.ok).role,
          }, notice.text)
          : null,
        renderOpProgress({
          busy: opBusy,
          label: opLabel,
          cancelable: opAbortRef.current !== null,
          onCancel: cancelOp,
          t,
        }),
        view?.repo !== null && view?.repo !== undefined && showCommitBox && !historyOpen ? h('footer', { className: 'dshgc-commit' },
          h('div', { className: 'dshgc-commit-row' },
            h('label', { className: 'dshgc-check' },
              h('input', {
                ref: allCheckRef,
                type: 'checkbox', checked: allSelected, onChange: toggleAll,
                'aria-label': allSelected ? t('list.unselectAll') : t('list.selectAll'),
                disabled: files.length === 0,
              }),
              h('span', null, t('list.all')),
            ),
            h('span', { className: 'dshgc-commit-count' }, t('commit.count', { count: selectedFiles.length, total: files.length })),
            h('label', { className: 'dshgc-check dshgc-tip', 'data-tip': t('commit.amendHint'), title: t('commit.amendHint') },
              h('input', {
                type: 'checkbox', checked: amend,
                'aria-label': t('commit.amend'),
                onChange: event => setAmend(event.target.checked),
              }),
              h('span', null, t('commit.amend')),
            ),
            h('span', { className: 'dshgc-msg-wrap', ref: msgHistoryWrapRef },
              h('button', {
                type: 'button',
                className: 'dshgc-icon-button dshgc-tip',
                title: t('commit.history'), 'aria-label': t('commit.history'), 'data-tip': t('commit.history'),
                'aria-expanded': msgHistoryOpen,
                onClick: toggleMsgHistory,
              }, HistoryIcon()),
              msgHistoryOpen ? renderMsgHistoryMenu({
                t,
                items: msgHistory,
                onPick: pickMessage,
              }) : null,
            ),
          ),
          h('textarea', {
            ref: textareaRef,
            className: 'dshgc-textarea',
            placeholder: t('commit.placeholder'),
            value: message,
            rows: 3,
            spellCheck: false,
            onChange: event => { setMessage(event.target.value); if (notice?.kind === 'error' || notice?.kind === 'info') setNotice(null) },
          }),
          h('div', { className: 'dshgc-commit-actions' },
            h('button', {
              type: 'button',
              className: 'dshgc-ghost',
              // Splitting rewrites the whole change set into new commits, so it
              // cannot ride on an amend, which rewrites the last commit instead.
              disabled: busy || generating || files.length === 0 || amend,
              title: t('commit.split'),
              'data-tip': t('commit.split'),
              onClick: () => { void openSplit() },
            },
              h('span', { className: 'dshgc-split-glyph' }, SplitIcon()),
              t('commit.split'),
            ),
            h('button', {
              type: 'button',
              className: 'dshgc-ghost',
              // A draft needs files to describe; an amend with none has nothing
              // to read, and a running commit must not be crossed.
              disabled: busy || files.length === 0,
              title: generating ? t('commit.stopGenerate') : t('commit.generate'),
              'data-tip': generating ? t('commit.stopGenerate') : t('commit.generate'),
              onClick: () => { void generateMessage() },
            },
              h('span', { className: generating ? 'dshgc-generate-dot' : undefined }, SparkleIcon()),
              generating ? t('commit.generating') : t('commit.generate'),
            ),
            h('button', {
              type: 'button',
              className: 'dshgc-primary',
              disabled: !canCommit,
              onClick: () => { void submit(false) },
            }, busy ? t('commit.submitting') : t('commit.submit')),
            h('button', {
              type: 'button',
              className: 'dshgc-secondary',
              disabled: !canCommit,
              onClick: () => { void submit(true) },
            }, busy ? t('pushing') : t('commit.push')),
          ),
          h('p', { className: 'dshgc-hint' }, t('commit.hint')),
        ) : null,
        renderBranchDialog({
          t,
          dialog,
          busy: opBusy,
          onField: editDialog,
          onRow: editRemoteRow,
          onCredential: openCredential,
          onPushTarget: refreshPushPreview,
          onStashAction: (index, action) => { void runStashAction(index, action) },
          onStashDrop: row => { confirmStashDrop(row) },
          onStashView: index => { void viewStash(index) },
          onSubmit: submitDialog,
          onCancel: () => { setDialog(null) },
        }),
        renderSplitDialog({
          t,
          split: splitDialog,
          onClose: closeSplitDialog,
          onRetry: () => { void openSplit(splitDialog?.granularity ?? undefined) },
          onGranularity: value => { void openSplit(value) },
          onEditBatch: editSplitBatch,
          onRemoveBatch: removeSplitBatch,
          onAddBatch: addSplitBatch,
          onMove: moveSplitUnit,
          onRun: runSplit,
          onResume: resumeSplit,
          onSkip: skipSplit,
          onOpenFile: file => {
            if (file === null || file === undefined) return
            // With the panel docked in the sidebar, a sidebar diff replaces this
            // very panel and would throw the plan away; keep the review window.
            if (seat === 'sidebar' && prefs.diffPlacement === 'sidebar') return
            void openPreview(file)
          },
        }),
        rollbackTarget !== null ? renderFileConfirm({
          t,
          target: rollbackTarget,
          onCancel: () => setRollbackTarget(null),
          onConfirm: () => { void runRollback() },
        }) : null,
        tipNode,
      )
    }

    /**
     * The band that says a remote call is still in flight. A fetch against a
     * host that will not answer sits on git's own connect timeout, and without
     * this the greyed-out buttons just read as a panel that froze for good.
     * @param {object} view - `busy`, `label`, `cancelable`, `onCancel`, `t`.
     * @returns {object | null} the bar, or nothing while the panel is idle.
     */
    function renderOpProgress(view) {
      const { busy, label, cancelable, onCancel, t } = view
      if (busy !== true) return null
      const text = label === '' ? t('op.runningPlain') : t('op.running', { label })
      return h('div', { className: 'dshgc-progress', role: 'progressbar', 'aria-label': text },
        h('span', { className: 'dshgc-progress-label' }, text),
        h('span', { className: 'dshgc-progress-track' }, h('span', { className: 'dshgc-progress-bar' })),
        cancelable === true
          ? h('button', {
            type: 'button',
            className: 'dshgc-icon-button dshgc-progress-cancel dshgc-tip',
            title: t('op.cancel'), 'aria-label': t('op.cancel'), 'data-tip': t('op.cancel'),
            onClick: () => { onCancel() },
          }, h(CloseIcon))
          : null,
      )
    }

    /**
     * Render the state-dependent middle area.
     * @param {object} view - panel view model.
     * @returns {React.ReactNode} body content.
     */
    function renderBody(view) {
      const {
        cwd, data, files, loadError, t, selected, toggleSelected, toggleSection,
        groupByDir, collapsedDirs, toggleDir, busy, retry, initRepository, collapsedSections, toggleSectionCollapse,
        selectedPath, preview, openPreview, clickFileRow, historyOpen, splitRatio, diffBoxRef, leftPaneRef, rightPaneRef,
        startSplitDrag, syncPaneScroll, listWidth, splitRef, startListDrag,
        saveState, editBodyRef, editGutterRef, onEditInput, externalDiff, openOnDblClick,
        seatPlacement, seatReady, onSeatChange, amend,
        fileMenu, fileMenuRef, onFileMenu, onFileMenuAction, fileMenuBusy,
        blockToggles, onToggleBlock,
      } = view
      if (cwd === '') {
        return emptyState(t('empty.noProject.title'), t('empty.noProject.body'))
      }
      if (data === null || data === undefined) {
        if (loadError !== '') {
          return h('div', { className: 'dshgc-empty' },
            h('div', { className: 'dshgc-empty-mark', 'aria-hidden': 'true' }, h(PanelIcon, { size: 28 })),
            h('div', { className: 'dshgc-empty-title' }, t('empty.loadError.title')),
            h('div', { className: 'dshgc-empty-body' }, loadError),
            h('button', { type: 'button', className: 'dshgc-retry', onClick: retry }, t('empty.retry')),
          )
        }
        return h('div', { className: 'dshgc-loading' }, h('span', { className: 'dshgc-spinner' }))
      }
      if (data.repo === null) {
        if (data.reason === 'git-unavailable') {
          return emptyState(t('empty.gitMissing.title'), t('empty.gitMissing.body'))
        }
        return h('div', { className: 'dshgc-empty' },
          h('div', { className: 'dshgc-empty-mark', 'aria-hidden': 'true' }, h(PanelIcon, { size: 28 })),
          h('div', { className: 'dshgc-empty-title' }, t('empty.noRepo.title')),
          h('div', { className: 'dshgc-empty-body' }, t('empty.noRepo.body', { path: cwd })),
          h('button', {
            type: 'button',
            className: 'dshgc-retry dshgc-init-button',
            disabled: busy,
            onClick: () => { void initRepository() },
          }, busy ? t('empty.noRepo.initializing') : t('empty.noRepo.init')),
        )
      }
      // The history view replaces the working-tree list, and stays reachable
      // even when the tree is clean. Its right column never leaves the panel:
      // the external seat takes file diffs, not the commit detail.
      if (historyOpen === true) return renderHistory(view)
      if (files.length === 0) {
        // With amend ticked the clean tree still has something to say: the box
        // below offers folding new edits into, or just rewriting, the last commit.
        return emptyState(t('empty.clean.title'), amend === true ? t('commit.amendHint') : t('empty.clean.body'))
      }

      const { changes, unversioned } = splitFiles(files)

      /**
       * One section: a select-all checkbox in the header, then the rows.
       * @param {string} title - localized section title.
       * @param {Array<object>} entries - files of this section.
       * @param {string} key - React key.
       * @returns {React.ReactNode} section block.
       */
      const sectionOf = (title, entries, key) => {
        if (entries.length === 0) return null
        const chosen = entries.filter(file => selected.has(file.path)).length
        const all = chosen === entries.length
        const some = chosen > 0 && !all
        const collapsed = collapsedSections.has(key)
        // The group is a node of the tree itself: its children indent one
        // level deeper, and folding it hides them.
        const rows = collapsed ? null : (groupByDir
          ? buildTree(entries, collapsedDirs).map(row => row.kind === 'dir'
            ? h('div', {
              key: `dir:${row.key}`,
              className: 'dshgc-dirrow',
              style: { paddingLeft: `${6 + (row.depth + 1) * 14}px` },
              role: 'button',
              tabIndex: 0,
              'aria-expanded': !collapsedDirs.has(row.key),
              onClick: () => toggleDir(row.key),
              onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleDir(row.key) } },
            },
              h(Chevron, { open: !collapsedDirs.has(row.key) }),
              h('span', { className: 'dshgc-dirname' }, row.label),
              h('span', { className: 'dshgc-dircount' }, String(row.files.length)),
            )
            : fileRow(row.file, row.depth + 1))
          : entries.map(file => fileRow(file, 1)))
        return h('div', { className: 'dshgc-section', key },
          h('div', { className: 'dshgc-section-head' },
            h('input', {
              type: 'checkbox',
              className: 'dshgc-section-check',
              checked: all,
              // A partially selected section reads as indeterminate, the way
              // an IDE group checkbox does.
              ref: node => { if (node !== null) node.indeterminate = some },
              disabled: busy,
              onChange: () => toggleSection(entries, !all),
              'aria-label': title,
            }),
            h('button', {
              type: 'button',
              className: 'dshgc-section-toggle',
              'aria-expanded': !collapsed,
              title,
              onClick: () => toggleSectionCollapse(key),
            },
              h(Chevron, { open: !collapsed }),
              h('span', { className: 'dshgc-section-title' }, title),
              h('span', { className: 'dshgc-count' }, t('header.files', { count: entries.length })),
            ),
          ),
          rows,
        )
      }

      /**
       * One file row: the checkbox owns selection, the label opens the preview.
       * @param {object} file - status entry.
       * @param {number} depth - tree depth for indentation.
       * @returns {React.ReactNode} row.
       */
      const fileRow = (file, depth) => h('div', {
        key: file.path,
        className: `dshgc-row ${selectedPath === file.path ? 'dshgc-row-open' : ''}`,
        style: { paddingLeft: `${6 + depth * 14}px` },
        // IDEA answers a right click anywhere on the row, checkbox included.
        onContextMenu: typeof onFileMenu === 'function'
          ? event => { onFileMenu(file, event) }
          : undefined,
      },
        h('input', {
          type: 'checkbox',
          className: 'dshgc-row-check',
          checked: selected.has(file.path),
          disabled: busy,
          onChange: () => toggleSelected(file.path),
          'aria-label': file.path,
        }),
        h('button', {
          type: 'button',
          className: 'dshgc-row-main',
          'aria-label': `${file.name ?? file.path} — ${statusLabel(file.kind, t)}`,
          // With an external seat the row opens on the double click; a plain
          // click only marks it. Inline keeps opening on one click. The
          // keyboard opens either way, as one press has no double.
          onClick: () => { (openOnDblClick === true ? clickFileRow : openPreview)(file) },
          onDoubleClick: openOnDblClick === true ? event => { event.preventDefault(); void openPreview(file) } : undefined,
          onKeyDown: openOnDblClick === true
            ? event => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              void openPreview(file)
            }
            : undefined,
          title: (file.origPath !== null && file.origPath !== undefined ? `${file.origPath} → ${file.path}` : file.path)
            + (openOnDblClick === true ? ` · ${t('list.dblHint')}` : ''),
        },
          h('span', { className: `dshgc-code dshgc-code-${file.kind}`, title: statusLabel(file.kind, t), 'aria-hidden': 'true' }, statusCode(file)),
          h('span', { className: 'dshgc-path' },
            groupByDir
              ? h('span', { className: 'dshgc-path-name' }, file.name ?? file.path)
              : pathParts(file.path, t),
            file.index !== '.' && file.worktree !== '.'
              ? h('span', { className: 'dshgc-partial', title: t('list.partialHint') }, t('list.partial'))
              : null,
            file.touched === true
              ? h('span', { className: 'dshgc-touched', title: t('list.touched') }, t('list.touched'))
              : null,
          ),
          h('span', { className: 'dshgc-stat', 'aria-hidden': 'true' },
            file.additions > 0 ? h('span', { className: 'dshgc-add-stat' }, `+${file.additions}`) : null,
            file.deletions > 0 ? h('span', { className: 'dshgc-del-stat' }, `−${file.deletions}`) : null,
          ),
        ),
      )

      const listColumn = h('div', { className: 'dshgc-listcol' },
        h('div', { className: 'dshgc-list' },
          sectionOf(t('section.changes'), changes, 'changes'),
          sectionOf(t('section.unversioned'), unversioned, 'unversioned'),
        ),
      )

      /**
       * Hang the file menu beside the list, the way the history view hangs the
       * commit menu: outside the scrolling split, inside the same body box.
       * @param {object} split - the body already built.
       * @returns {object} the split, plus the menu once one is open.
       */
      const withFileMenu = split => (fileMenu === null || fileMenu === undefined
        ? split
        : h(React.Fragment, null, split, renderFileMenu({
          t,
          menu: fileMenu,
          busy: fileMenuBusy === true,
          menuRef: fileMenuRef,
          onAction: onFileMenuAction,
        })))

      // With the diff in an external seat the list owns the whole body: no
      // preview column, and no divider to drag against nothing.
      if (externalDiff === true) {
        return withFileMenu(h('div', { className: 'dshgc-split dshgc-solo' }, listColumn))
      }
      const seatSwitcher = renderSeatSwitcher({ placement: seatPlacement, seatReady, onChange: onSeatChange, t })
      return withFileMenu(h('div', {
        className: 'dshgc-split',
        ref: splitRef,
        // An unset width leaves the CSS default in charge; a drag takes over.
        style: listWidth === null || listWidth === undefined ? null : { '--dshgc-list-width': `${listWidth}px` },
      },
        listColumn,
        h('div', {
          className: 'dshgc-splitter dshgc-list-split',
          role: 'separator',
          'aria-orientation': 'vertical',
          title: t('list.resize'),
          onMouseDown: startListDrag,
        }),
        h('div', { className: 'dshgc-previewcol' },
          seatSwitcher === null ? null : h('div', { className: 'dshgc-colhead' }, seatSwitcher),
          renderPreview({
            preview, t, splitRatio, diffBoxRef, leftPaneRef, rightPaneRef, startSplitDrag, syncPaneScroll,
            saveState, editBodyRef, editGutterRef, onEditInput, blockToggles, onToggleBlock,
          })),
      ))
    }

    /**
     * The history view: commits on the left, the selected commit's message and
     * files on the right, and a clicked file's read-only diff in their place.
     * The right column never leaves the panel, whatever 文件比对位置 says.
     * @param {object} view - history state, detail state, and preview plumbing.
     * @returns {React.ReactNode} the split body.
     */
    /**
     * Lay the commit DAG out into vertical lanes, the way an IDE log draws its
     * branch graph. Each lane waits for one commit hash; a commit takes the
     * leftmost lane waiting for it (or a free lane), its first parent continues
     * that lane, extra parents open new lanes, and other lanes waiting for the
     * same commit merge into it. Returns per-row geometry plus the lane count.
     * @param {Array<object>} commits - newest first, each with `parents`.
     * @returns {{ rows: Array<object>, width: number }} geometry and widest lane count.
     */
    function graphRows(commits) {
      const lanes = []
      const rows = []
      let width = 0
      const same = (a, b) => a === b || (a !== '' && b !== '' && (a.startsWith(b) || b.startsWith(a)))
      for (const commit of commits) {
        const parents = Array.isArray(commit.parents) ? commit.parents : []
        const incoming = []
        lanes.forEach((wait, index) => { if (wait !== null && same(wait, commit.hash)) incoming.push(index) })
        let lane
        if (incoming.length > 0) {
          lane = incoming[0]
        } else {
          lane = lanes.findIndex(wait => wait === null)
          if (lane === -1) { lane = lanes.length; lanes.push(null) }
        }
        const pass = []
        lanes.forEach((wait, index) => { if (wait !== null && !incoming.includes(index)) pass.push(index) })
        const mergeIn = incoming.filter(index => index !== lane)
        const after = lanes.slice()
        for (const index of incoming) after[index] = null
        after[lane] = parents[0] ?? null
        const branchOut = []
        for (const parent of parents.slice(1)) {
          let slot = after.findIndex((wait, index) => wait === null && index !== lane)
          if (slot === -1) { slot = after.length; after.push(null) }
          after[slot] = parent
          branchOut.push(slot)
        }
        width = Math.max(width, lanes.length, after.length)
        rows.push({ lane, pass, mergeIn, branchOut, top: incoming.includes(lane), bottom: parents.length > 0 })
        lanes.length = 0
        lanes.push(...after)
      }
      return { rows, width }
    }

    /**
     * One commit row's slice of the branch graph: straight pass-through lanes,
     * the commit dot, merge-in curves from above and branch-out curves below.
     * @param {object} row - geometry from graphRows.
     * @param {number} colWidth - pixel width of the graph column.
     * @param {boolean} open - whether this commit is the selected one.
     * @returns {React.ReactNode} the SVG cell.
     */
    function graphCell(row, colWidth, open) {
      const x = index => 8 + index * 12
      const mid = 13
      const stroke = 'var(--dsw-alias-label-tertiary)'
      const nodes = []
      for (const index of row.pass) nodes.push(h('line', { key: `p${index}`, x1: x(index), y1: 0, x2: x(index), y2: 26, stroke }))
      if (row.top) nodes.push(h('line', { key: 'top', x1: x(row.lane), y1: 0, x2: x(row.lane), y2: mid, stroke }))
      for (const index of row.mergeIn) {
        nodes.push(h('path', { key: `m${index}`, d: `M ${x(index)} 0 L ${x(index)} 7 Q ${x(index)} ${mid} ${x(row.lane)} ${mid}`, stroke, fill: 'none' }))
      }
      if (row.bottom) nodes.push(h('line', { key: 'bot', x1: x(row.lane), y1: mid, x2: x(row.lane), y2: 26, stroke }))
      for (const index of row.branchOut) {
        nodes.push(h('path', { key: `b${index}`, d: `M ${x(row.lane)} ${mid} Q ${x(row.lane)} 26 ${x(index)} 26`, stroke, fill: 'none' }))
      }
      nodes.push(h('circle', {
        key: 'dot', cx: x(row.lane), cy: mid, r: open ? 4 : 3.5,
        fill: open ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-base)',
        stroke: 'var(--dsw-alias-brand-primary)', strokeWidth: 1.5,
      }))
      return h('svg', { className: 'dshgc-graph', width: colWidth, height: 26, viewBox: `0 0 ${colWidth} 26`, 'aria-hidden': 'true' }, nodes)
    }

    function renderHistory(view) {
      const {
        t, history, historyHash, historyQuery, commitDetail, preview, openCommit, openCommitFile, closeCommitFile, loadHistory,
        splitRatio, diffBoxRef, leftPaneRef, rightPaneRef, startSplitDrag, syncPaneScroll,
        listWidth, splitRef, startListDrag, saveState, editBodyRef, editGutterRef, onEditInput,
        seatPlacement, seatReady, onSeatChange, runHistoryAction, detached, externalDiff, openOnDblClick,
        commitMenu, commitMenuRef, onCommitMenu, onCommitMenuAction, commitMenuBusy,
        fileHistoryPath = '',
        historyPathFilter = '',
      } = view
      const allCommits = Array.isArray(history?.commits) ? history.commits : []
      const needle = typeof historyQuery === 'string' ? historyQuery.trim().toLowerCase() : ''
      const commits = needle === '' ? allCommits : allCommits.filter(commit =>
        matchesQuery(needle, commit.subject) || matchesQuery(needle, commit.hash) || matchesQuery(needle, commit.author))
      const graph = graphRows(commits)
      const colWidth = graph.width * 12 + 14
      const loading = history?.loading === true
      const error = typeof history?.error === 'string' ? history.error : ''
      const list = h('div', { className: 'dshgc-listcol' },
        h('div', { className: 'dshgc-list' },
          h('div', { className: 'dshgc-section' },
            h('div', { className: 'dshgc-section-head' },
              // The file menu's gesture names the list it opened, IDEA's shape.
              h('span', { className: 'dshgc-section-title' }, fileHistoryPath === ''
                ? t('history.title')
                : t('history.fileTitle', { name: fileBaseName(fileHistoryPath) })),
              h('span', { className: 'dshgc-count' }, t('history.count', { count: commits.length })),
            ),
            loading ? h('div', { className: 'dshgc-loading' }, h('span', { className: 'dshgc-spinner' })) : null,
            error !== '' ? h('div', { className: 'dshgc-history-note dshgc-history-error' }, error) : null,
            !loading && error === '' && commits.length === 0
              ? h('div', { className: 'dshgc-history-note' }, fileHistoryPath === '' ? t('history.empty') : t('history.fileEmpty'))
              : null,
            ...commits.map((commit, index) => h('div', {
              key: commit.hash,
              className: `dshgc-row dshgc-history-row${historyHash === commit.hash ? ' dshgc-row-open' : ''}`,
              role: 'button',
              tabIndex: 0,
              'aria-pressed': historyHash === commit.hash,
              // One click selects the commit; its detail stays in the panel in
              // every seat, so no double click is needed to read it.
              onClick: () => { void openCommit(commit.hash) },
              onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void openCommit(commit.hash) } },
              // IDEA's log opens the same commit operations on a right click.
              onContextMenu: typeof onCommitMenu === 'function'
                ? event => { onCommitMenu(commit, event) }
                : undefined,
            },
              graphCell(graph.rows[index], colWidth, historyHash === commit.hash),
              h('span', { className: 'dshgc-history-hash' }, commit.hash),
              h('span', { className: 'dshgc-history-subject', title: commit.subject }, commit.subject),
              h('span', { className: 'dshgc-history-meta' }, `${commit.author} · ${commit.date}`),
            )),
            history?.hasMore === true ? h('button', {
              type: 'button',
              className: 'dshgc-retry dshgc-history-more',
              disabled: history?.loadingMore === true,
              onClick: () => { void loadHistory(allCommits.length) },
            }, history?.loadingMore === true ? t('history.loadingMore') : t('history.loadMore')) : null,
          ),
        ),
      )
      let right
      const seatSwitcher = renderSeatSwitcher({ placement: seatPlacement, seatReady, onChange: onSeatChange, t })
      const seatHead = seatSwitcher === null ? null : h('div', { className: 'dshgc-colhead' }, seatSwitcher)
      const col = (...children) => h('div', { className: 'dshgc-previewcol' }, seatHead, ...children)
      if (preview !== null && preview !== undefined) {
        right = h('div', { className: 'dshgc-previewcol' },
          h('div', { className: 'dshgc-colhead' },
            h('button', { type: 'button', className: 'dshgc-history-back', onClick: closeCommitFile }, `← ${t('history.back')}`),
            seatSwitcher,
          ),
          renderPreview({
            preview, t, splitRatio, diffBoxRef, leftPaneRef, rightPaneRef, startSplitDrag, syncPaneScroll,
            saveState, editBodyRef, editGutterRef, onEditInput,
          }),
        )
      } else if (commitDetail === null || commitDetail === undefined) {
        right = col(h('div', { className: 'dshgc-preview-empty' }, t('history.hint')))
      } else if (commitDetail.loading === true) {
        right = col(h('div', { className: 'dshgc-preview-empty' }, h('span', { className: 'dshgc-spinner' })))
      } else if (commitDetail.error !== undefined) {
        right = col(h('div', { className: 'dshgc-preview-empty dshgc-preview-error' }, commitDetail.error))
      } else {
        const detail = commitDetail.data
        right = col(renderCommitDetail({
          detail, t, onOpenFile: entry => { void openCommitFile(detail.hash, entry) },
          // With an external seat the panel's file rows open their diff on the
          // double click; a plain click only marks the row.
          openOnDblClick: openOnDblClick === true && externalDiff === true,
          pathFilter: historyPathFilter,
          onAction: typeof runHistoryAction === 'function' && detached !== true
            ? id => { runHistoryAction(id, { hash: detail.hash }) }
            : undefined,
        }))
      }
      // The right column always stays in the panel: the external seat takes
      // file diffs, never the commit detail, so the log keeps its split.
      const split = h('div', {
        className: 'dshgc-split',
        ref: splitRef,
        style: listWidth === null || listWidth === undefined ? null : { '--dshgc-list-width': `${listWidth}px` },
      },
        list,
        h('div', {
          className: 'dshgc-splitter dshgc-list-split',
          role: 'separator',
          'aria-orientation': 'vertical',
          title: t('list.resize'),
          onMouseDown: startListDrag,
        }),
        right,
      )
      const menu = commitMenu === null || commitMenu === undefined
        ? null
        : renderCommitMenu({
          t,
          menu: commitMenu,
          busy: commitMenuBusy === true,
          detached: detached === true,
          menuRef: commitMenuRef,
          onAction: typeof onCommitMenuAction === 'function' ? onCommitMenuAction : () => {},
        })
      // The menu sits beside the split, not inside its scrolling list, so the
      // list's own clipping never cuts it off.
      return menu === null ? split : h(React.Fragment, null, split, menu)
    }

    /**
     * The IDEA-style menu a history row opens on right click. Copy, branch and
     * tag always apply; the branch-moving operations wait for an attached HEAD.
     * @param {object} view - `t`, `menu`, `busy`, `detached`, `menuRef`, `onAction`.
     * @param {object} view.menu - the clicked commit's hash and viewport point.
     * @param {function} view.t - translate this plugin's dictionary.
     * @param {boolean} view.busy - whether another operation is already running.
     * @param {boolean} view.detached - whether HEAD is detached.
     * @param {object} view.menuRef - React ref for the menu box.
     * @param {(id: string) => void} view.onAction - runs one entry.
     * @returns {React.ReactNode} the menu.
     */
    function renderCommitMenu({ t, menu, busy, detached, menuRef, onAction }) {
      const groups = [
        [{ id: 'copyRevision', label: t('history.copyRevision') }],
        [
          { id: 'newBranch', label: t('branch.new') },
          { id: 'newTag', label: t('history.newTag') },
        ],
      ]
      if (detached !== true) {
        groups.push([
          { id: 'cherryPick', label: t('history.cherryPick') },
          { id: 'revert', label: t('history.revert') },
          { id: 'pushUpTo', label: t('history.pushUpTo') },
        ])
        groups.push([{ id: 'reset', label: t('history.reset') }])
      }
      const rowFor = (item) => h('button', {
        key: item.id,
        type: 'button',
        role: 'menuitem',
        className: 'dshgc-branch-op dshgc-commit-menu-item',
        disabled: busy === true,
        onClick: () => { onAction(item.id) },
      }, item.label)
      const children = []
      groups.forEach((group, index) => {
        if (index > 0) {
          children.push(h('div', { key: `sep${index}`, className: 'dshgc-commit-menu-sep', role: 'separator' }))
        }
        for (const item of group) children.push(rowFor(item))
      })
      return h('div', {
        className: 'dshgc-commit-menu',
        role: 'menu',
        'aria-label': t('history.commitMenu'),
        tabIndex: -1,
        ref: menuRef,
        style: { left: `${menu.x}px`, top: `${menu.y}px` },
        onContextMenu: event => { event.preventDefault() },
      }, ...children)
    }

    /**
     * The dropdown the recent-messages button opens over the commit box.
     * Each row is one saved message; clicking puts it back in the box.
     * @param {object} view - `t`, `items`, `onPick`.
     * @param {function} view.t - translate this plugin's dictionary.
     * @param {Array<string>} view.items - the remembered messages, newest first.
     * @param {(text: string) => void} view.onPick - fill one back into the box.
     * @returns {React.ReactNode} the menu.
     */
    function renderMsgHistoryMenu({ t, items, onPick }) {
      if (!Array.isArray(items) || items.length === 0) {
        return h('div', { className: 'dshgc-commit-menu dshgc-msg-menu', role: 'menu', 'aria-label': t('commit.history') },
          h('div', { className: 'dshgc-msg-history-empty' }, t('commit.historyEmpty')),
        )
      }
      return h('div', { className: 'dshgc-commit-menu dshgc-msg-menu', role: 'menu', 'aria-label': t('commit.history') },
        ...items.map((text, index) => h('button', {
          key: `${index}`,
          type: 'button',
          role: 'menuitem',
          className: 'dshgc-branch-op dshgc-commit-menu-item dshgc-msg-history-item',
          title: text,
          onClick: () => { onPick(text) },
        }, text)),
      )
    }

    /**
     * The menu a file row opens on right click. It borrows the commit menu's
     * shape and styling; only which entries the file's status leaves standing
     * differs.
     * @param {object} view - `t`, `menu`, `busy`, `menuRef`, `onAction`.
     * @param {object} view.menu - the right-clicked file and the pointer point.
     * @param {function} view.t - translate this plugin's dictionary.
     * @param {boolean} view.busy - whether an operation is already running.
     * @param {object} view.menuRef - React ref for the menu box.
     * @param {(id: string) => void} view.onAction - runs one entry.
     * @returns {React.ReactNode} the menu.
     */
    function renderFileMenu({ t, menu, busy, menuRef, onAction }) {
      const rowFor = (item) => h('button', {
        key: item.id,
        type: 'button',
        role: 'menuitem',
        className: `dshgc-branch-op dshgc-commit-menu-item${item.danger === true ? ' dshgc-branch-op-danger' : ''}`,
        disabled: busy === true,
        onClick: () => { onAction(item.id) },
      }, item.label)
      const children = []
      fileMenuGroups(menu.file, t).forEach((group, index) => {
        if (index > 0) {
          children.push(h('div', { key: `sep${index}`, className: 'dshgc-commit-menu-sep', role: 'separator' }))
        }
        for (const item of group) children.push(rowFor(item))
      })
      return h('div', {
        className: 'dshgc-commit-menu dshgc-file-menu',
        role: 'menu',
        'aria-label': t('file.menu'),
        tabIndex: -1,
        ref: menuRef,
        style: { left: `${menu.x}px`, top: `${menu.y}px` },
        onContextMenu: event => { event.preventDefault() },
      }, ...children)
    }

    /**
     * The `split-plan` request body: the project, the selection (all pending
     * changes when empty), an optional granularity and the panel's language.
     * @param {string} cwd - project directory.
     * @param {Array<string>} paths - checked repository-relative paths.
     * @param {'file' | 'hunk' | null} granularity - requested granularity, or null for the Host default.
     * @param {'zh' | 'en'} language - panel language.
     * @returns {object} JSON body for the Host.
     */
    function splitPlanRequestOf(cwd, paths, granularity, language) {
      return {
        cwd,
        ...(Array.isArray(paths) && paths.length > 0 ? { paths: [...paths] } : {}),
        ...(granularity === 'file' || granularity === 'hunk' ? { granularity } : {}),
        language: language === 'zh' ? 'zh' : 'en',
      }
    }

    /**
     * The editable draft a `split-plan` answer becomes in the dialog.
     * @param {object} plan - the Host's plan payload.
     * @returns {object} draft state for the dialog.
     */
    function splitDraftOf(plan) {
      const copyHunk = row => ({
        path: typeof row?.path === 'string' ? row.path : '',
        ids: Array.isArray(row?.ids) ? row.ids.map(Number).filter(id => Number.isInteger(id) && id >= 0) : [],
        keys: Array.isArray(row?.keys) ? row.keys.map(key => String(key ?? '')) : [],
      })
      const batches = (Array.isArray(plan?.batches) ? plan.batches : []).map((batch, index) => ({
        id: index,
        title: typeof batch?.title === 'string' ? batch.title : '',
        message: typeof batch?.message === 'string' ? batch.message : '',
        reason: typeof batch?.reason === 'string' ? batch.reason : '',
        files: Array.isArray(batch?.files) ? batch.files.filter(path => typeof path === 'string') : [],
        hunks: Array.isArray(batch?.hunks)
          ? batch.hunks.map(copyHunk).filter(row => row.path !== '' && row.ids.length > 0)
          : [],
      }))
      return {
        phase: 'ready',
        granularity: plan?.granularity === 'hunk' ? 'hunk' : 'file',
        model: typeof plan?.model === 'string' ? plan.model : '',
        budget: plan?.budget ?? null,
        warnings: Array.isArray(plan?.warnings) ? plan.warnings.filter(text => typeof text === 'string') : [],
        files: Array.isArray(plan?.files) ? plan.files : [],
        batches,
        unassigned: {
          files: Array.isArray(plan?.unassigned?.files) ? plan.unassigned.files.filter(path => typeof path === 'string') : [],
          hunks: Array.isArray(plan?.unassigned?.hunks)
            ? plan.unassigned.hunks.map(copyHunk).filter(row => row.path !== '' && row.ids.length > 0)
            : [],
        },
        nextId: batches.length,
        error: '',
        sent: null,
        stopIndex: -1,
        doneCount: 0,
      }
    }

    /**
     * The units one batch holds: whole files and block selections.
     * @param {object} batch - one draft batch.
     * @returns {Array<object>} units.
     */
    function splitUnitsOfBatch(batch) {
      const units = []
      for (const path of Array.isArray(batch?.files) ? batch.files : []) units.push({ kind: 'file', path })
      for (const row of Array.isArray(batch?.hunks) ? batch.hunks : []) {
        units.push({ kind: 'hunk', path: row.path, ids: [...row.ids], keys: [...row.keys] })
      }
      return units
    }

    /**
     * A stable identity for one unit, so moving it removes every old copy.
     * @param {object} unit - file or hunk unit.
     * @returns {string} identity.
     */
    function splitUnitId(unit) {
      return unit.kind === 'file' ? `f:${unit.path}` : `h:${unit.path}:${unit.ids.join(',')}`
    }

    /**
     * Move one unit to a batch, or to the unassigned list when the target is -1.
     * @param {object} draft - current draft.
     * @param {object} unit - unit to move.
     * @param {number} targetId - batch id, or -1 for unassigned.
     * @returns {object} the next draft.
     */
    function splitMoveUnit(draft, unit, targetId) {
      const id = splitUnitId(unit)
      const next = {
        ...draft,
        batches: (draft.batches ?? []).map(batch => ({
          ...batch,
          files: (batch.files ?? []).filter(path => `f:${path}` !== id),
          hunks: (batch.hunks ?? []).filter(row => splitUnitId({ kind: 'hunk', path: row.path, ids: row.ids }) !== id),
        })),
        unassigned: {
          files: (draft.unassigned?.files ?? []).filter(path => `f:${path}` !== id),
          hunks: (draft.unassigned?.hunks ?? []).filter(row => splitUnitId({ kind: 'hunk', path: row.path, ids: row.ids }) !== id),
        },
      }
      if (targetId === -1) {
        if (unit.kind === 'file') next.unassigned.files = [...next.unassigned.files, unit.path]
        else next.unassigned.hunks = [...next.unassigned.hunks, { path: unit.path, ids: [...unit.ids], keys: [...unit.keys] }]
        return next
      }
      next.batches = next.batches.map(batch => {
        if (batch.id !== targetId) return batch
        if (unit.kind === 'file') return { ...batch, files: [...batch.files, unit.path] }
        return { ...batch, hunks: [...batch.hunks, { path: unit.path, ids: [...unit.ids], keys: [...unit.keys] }] }
      })
      return next
    }

    /**
     * Delete one batch, returning its units to the unassigned list.
     * @param {object} draft - current draft.
     * @param {number} id - batch id.
     * @returns {object} the next draft.
     */
    function splitRemoveBatch(draft, id) {
      const batch = (draft.batches ?? []).find(item => item.id === id)
      if (batch === undefined) return draft
      return {
        ...draft,
        batches: draft.batches.filter(item => item.id !== id),
        unassigned: {
          files: [...(draft.unassigned?.files ?? []), ...(batch.files ?? [])],
          hunks: [
            ...(draft.unassigned?.hunks ?? []),
            ...(batch.hunks ?? []).map(row => ({ path: row.path, ids: [...row.ids], keys: [...row.keys] })),
          ],
        },
      }
    }

    /**
     * Append an empty batch with the next stable id.
     * @param {object} draft - current draft.
     * @returns {object} the next draft.
     */
    function splitAddBatch(draft) {
      const id = typeof draft.nextId === 'number' ? draft.nextId : (draft.batches ?? []).length
      return {
        ...draft,
        nextId: id + 1,
        batches: [...(draft.batches ?? []), { id, title: '', message: '', reason: '', files: [], hunks: [] }],
      }
    }

    /**
     * The `split-commit` payload the dialog would send, or why it cannot.
     * @param {object} draft - current draft.
     * @returns {{ ok: boolean, batches?: Array<object>, reason?: string }} payload or refusal.
     */
    function splitPayloadOf(draft) {
      const batches = []
      for (const batch of draft?.batches ?? []) {
        const files = Array.isArray(batch.files) ? batch.files : []
        const hunks = Array.isArray(batch.hunks) ? batch.hunks : []
        // A batch with no unit is a note the user did not fill in yet; it does
        // not need a message and never reaches the Host.
        if (files.length === 0 && hunks.length === 0) continue
        const message = typeof batch.message === 'string' ? batch.message.trim() : ''
        if (message === '') return { ok: false, reason: 'message' }
        batches.push({
          message,
          files: [...files],
          hunks: hunks.map(row => ({ path: row.path, ids: [...row.ids], keys: [...row.keys] })),
        })
      }
      if (batches.length === 0) return { ok: false, reason: 'empty' }
      return { ok: true, batches }
    }

    /**
     * One file descriptor from the plan, for a unit's stats and status.
     * @param {object} draft - current draft.
     * @param {string} path - repository-relative path.
     * @returns {object} descriptor, or a minimal stand-in.
     */
    function splitFileOf(draft, path) {
      return (draft?.files ?? []).find(file => file.path === path)
        ?? { path, kind: 'modified', additions: 0, deletions: 0, blocks: [] }
    }

    /**
     * Sum the additions/deletions of the chosen blocks of one file.
     * @param {object} draft - current draft.
     * @param {string} path - repository-relative path.
     * @param {Array<number>} ids - block ids.
     * @returns {{ additions: number, deletions: number }} totals.
     */
    function splitBlockStatsOf(draft, path, ids) {
      const file = splitFileOf(draft, path)
      const blocks = Array.isArray(file.blocks) ? file.blocks : []
      let additions = 0
      let deletions = 0
      for (const id of ids) {
        const block = blocks.find(item => item.id === id)
        if (block === undefined) continue
        additions += Number(block.additions ?? 0)
        deletions += Number(block.deletions ?? 0)
      }
      return { additions, deletions }
    }

    /**
     * The split confirmation dialog: the plan's batches, their editable
     * messages, every unit's move picker, and the unassigned leftovers. It only
     * runs what the user confirms; closing it commits nothing.
     * @param {object} view - dialog inputs.
     * @param {function} view.t - translate.
     * @param {object | null} view.split - draft state.
     * @param {function} view.onClose - close and abort a running analysis.
     * @param {function} view.onRetry - analyse again with the current granularity.
     * @param {function(string): void} view.onGranularity - switch granularity.
     * @param {function(number, string, string): void} view.onEditBatch - edit a field.
     * @param {function(number): void} view.onRemoveBatch - delete one batch.
     * @param {function(): void} view.onAddBatch - append an empty batch.
     * @param {function(object, number): void} view.onMove - move one unit.
     * @param {function(): void} view.onRun - commit the confirmed batches.
     * @param {function(): void} view.onResume - continue after a stop.
     * @param {function(): void} view.onSkip - skip the failed batch and continue.
     * @param {function(object): void} view.onOpenFile - show one file's diff.
     * @returns {React.ReactNode} the modal, or null when closed.
     */
    function renderSplitDialog({
      t, split, onClose, onRetry, onGranularity, onEditBatch, onRemoveBatch, onAddBatch,
      onMove, onRun, onResume, onSkip, onOpenFile,
    }) {
      if (split === null || split === undefined) return null
      const phase = typeof split.phase === 'string' ? split.phase : 'ready'
      const loading = phase === 'loading'
      const running = phase === 'running'
      const failed = phase === 'error'
      const stopped = phase === 'stopped'
      const editable = phase === 'ready'
      const batches = Array.isArray(split.batches) ? split.batches : []
      const unassigned = split.unassigned ?? { files: [], hunks: [] }
      const targets = batches.map((batch, index) => ({
        value: String(batch.id),
        label: batch.title.trim() !== '' ? batch.title.trim() : t('split.batch', { index: index + 1 }),
      }))
      targets.push({ value: '-1', label: t('split.unassignedShort') })

      /**
       * One unit row: status, path, block summary, stats, and its move picker.
       * @param {object} unit - file or hunk unit.
       * @param {number} currentId - the batch id it sits in, or -1.
       * @param {string} key - React key.
       * @returns {React.ReactNode} the row.
       */
      const renderUnit = (unit, currentId, key) => {
        const file = splitFileOf(split, unit.path)
        const hunk = unit.kind === 'hunk'
        const stats = hunk
          ? splitBlockStatsOf(split, unit.path, unit.ids)
          : { additions: Number(file.additions ?? 0), deletions: Number(file.deletions ?? 0) }
        return h('div', { key, className: 'dshgc-split-unit' },
          h('button', {
            type: 'button',
            className: 'dshgc-split-unit-main',
            title: t('split.openDiff'),
            disabled: running,
            onClick: () => { if (typeof onOpenFile === 'function') onOpenFile(file) },
          },
            h('span', { className: `dshgc-code dshgc-code-${file.kind ?? 'modified'}`, 'aria-hidden': 'true' }, statusCode(file)),
            h('span', { className: 'dshgc-split-unit-path' }, pathParts(unit.path, t)),
            hunk ? h('span', { className: 'dshgc-split-unit-block' }, t('split.blocks', { ids: unit.ids.join(', ') })) : null,
            h('span', { className: 'dshgc-split-unit-stat' }, `+${stats.additions} −${stats.deletions}`),
          ),
          h('select', {
            className: 'dshgc-split-unit-move',
            value: String(currentId),
            'aria-label': t('split.moveTo'),
            disabled: running || !editable,
            onChange: event => { onMove(unit, Number(event.target.value)) },
          }, ...targets.map(option => h('option', { key: option.value, value: option.value }, option.label))),
        )
      }

      const renderBatch = (batch, index) => {
        const units = splitUnitsOfBatch(batch)
        return h('div', { key: `batch-${batch.id}`, className: 'dshgc-split-batch' },
          h('div', { className: 'dshgc-split-batch-head' },
            h('span', { className: 'dshgc-split-batch-no' }, String(index + 1)),
            h('input', {
              type: 'text',
              className: 'dshgc-split-title-input',
              value: batch.title,
              placeholder: t('split.titlePlaceholder'),
              disabled: !editable,
              onChange: event => onEditBatch(batch.id, 'title', event.target.value),
            }),
            h('span', { className: 'dshgc-split-batch-count' }, t('split.unitCount', { count: units.length })),
            h('button', {
              type: 'button',
              className: 'dshgc-split-remove',
              title: t('split.removeBatch'),
              'aria-label': t('split.removeBatch'),
              disabled: !editable,
              onClick: () => onRemoveBatch(batch.id),
            }, '×'),
          ),
          h('textarea', {
            className: 'dshgc-split-message',
            rows: 2,
            value: batch.message,
            placeholder: t('split.messagePlaceholder'),
            disabled: !editable,
            spellCheck: false,
            onChange: event => onEditBatch(batch.id, 'message', event.target.value),
          }),
          batch.reason !== '' ? h('div', { className: 'dshgc-split-reason' }, batch.reason) : null,
          h('div', { className: 'dshgc-split-units' },
            units.length === 0 ? h('div', { className: 'dshgc-split-empty' }, t('split.emptyBatch')) : null,
            ...units.map((unit, at) => renderUnit(unit, batch.id, `unit-${batch.id}-${at}`)),
          ),
        )
      }

      const unassignedUnits = [
        ...(Array.isArray(unassigned.files) ? unassigned.files.map(path => ({ kind: 'file', path })) : []),
        ...(Array.isArray(unassigned.hunks)
          ? unassigned.hunks.map(row => ({ kind: 'hunk', path: row.path, ids: [...row.ids], keys: [...row.keys] }))
          : []),
      ]
      const warnings = Array.isArray(split.warnings) ? split.warnings : []
      const built = splitPayloadOf(split)
      const runnable = phase === 'ready' && built.ok === true

      return h('div', {
        className: 'dshgc-modal-mask',
        role: 'dialog',
        'aria-modal': true,
        'aria-label': t('split.title'),
        onClick: running ? undefined : onClose,
        onKeyDown: event => { if (event.key === 'Escape' && !running && typeof onClose === 'function') onClose() },
      },
        h('div', { className: 'dshgc-modal dshgc-split-dialog', onClick: event => event.stopPropagation() },
          h('div', { className: 'dshgc-split-head' },
            h('div', { className: 'dshgc-split-heading' },
              h('span', { className: 'dshgc-split-title' }, t('split.title')),
              split.model !== '' ? h('span', { className: 'dshgc-split-model' }, t('split.model', { model: split.model })) : null,
            ),
            h('div', { className: 'dshgc-split-granularity' },
              h('span', { className: 'dshgc-split-label' }, t('split.granularity')),
              ...['file', 'hunk'].map(value => h('button', {
                key: value,
                type: 'button',
                className: `dshgc-split-gran${split.granularity === value ? ' dshgc-split-gran-on' : ''}`,
                'aria-pressed': split.granularity === value,
                disabled: loading || running,
                onClick: () => { if (split.granularity !== value) onGranularity(value) },
              }, t(`split.granularity.${value}`))),
            ),
          ),
          loading
            ? h('div', { className: 'dshgc-split-loading' },
              h('span', { className: 'dshgc-split-dot', 'aria-hidden': 'true' }),
              t('split.loading'),
            )
            : failed
              ? h('div', { className: 'dshgc-split-error' }, split.error)
              : h('div', { className: 'dshgc-split-body' },
                stopped ? h('div', { className: 'dshgc-split-stop' },
                  h('div', { className: 'dshgc-split-stop-title' }, t('split.stopped', {
                    index: (split.stopIndex ?? 0) + 1,
                    message: split.error,
                  })),
                  h('div', { className: 'dshgc-split-stop-hint' }, t('split.stoppedHint', { done: split.doneCount ?? 0 })),
                ) : null,
                running ? h('div', { className: 'dshgc-split-running' },
                  h('span', { className: 'dshgc-split-dot', 'aria-hidden': 'true' }),
                  t('split.running', { total: split.progress?.total ?? batches.length }),
                ) : null,
                ...(batches.length === 0 ? [h('div', { className: 'dshgc-split-empty' }, t('split.noBatches'))] : []),
                ...batches.map(renderBatch),
                editable ? h('button', {
                  type: 'button',
                  className: 'dshgc-split-add',
                  disabled: batches.length >= 8,
                  title: batches.length >= 8 ? t('split.maxBatches') : undefined,
                  onClick: onAddBatch,
                }, `+ ${t('split.addBatch')}`) : null,
                unassignedUnits.length > 0 ? h('div', { className: 'dshgc-split-unassigned' },
                  h('div', { className: 'dshgc-split-unassigned-head' }, t('split.unassigned')),
                  h('div', { className: 'dshgc-split-hint' }, t('split.unassignedHint')),
                  ...unassignedUnits.map((unit, at) => renderUnit(unit, -1, `unassigned-${at}`)),
                ) : null,
                warnings.length > 0 ? h('details', { className: 'dshgc-split-warnings' },
                  h('summary', null, t('split.warnings', { count: warnings.length })),
                  ...warnings.map((warning, index) => h('div', { key: index, className: 'dshgc-split-warning' }, warning)),
                ) : null,
              ),
          h('div', { className: 'dshgc-split-actions' },
            h('button', {
              type: 'button',
              className: 'dshgc-secondary',
              disabled: running,
              onClick: onClose,
            }, stopped ? t('split.close') : t('split.cancel')),
            phase === 'ready' ? h('button', {
              type: 'button',
              className: 'dshgc-ghost',
              disabled: running,
              onClick: onRetry,
            }, t('split.reanalyze')) : null,
            phase === 'error' ? h('button', { type: 'button', className: 'dshgc-ghost', onClick: onRetry }, t('split.retry')) : null,
            stopped ? h('button', { type: 'button', className: 'dshgc-ghost', onClick: onSkip }, t('split.skip')) : null,
            stopped ? h('button', { type: 'button', className: 'dshgc-primary', onClick: onResume }, t('split.resume')) : null,
            phase === 'ready' ? h('button', {
              type: 'button',
              className: 'dshgc-primary',
              disabled: running || !runnable,
              title: built.ok ? undefined : t(built.reason === 'message' ? 'split.needMessage' : 'split.noBatches'),
              onClick: onRun,
            }, t('split.run', { count: built.ok ? built.batches.length : 0 })) : null,
          ),
          phase === 'ready' && !built.ok
            ? h('div', { className: 'dshgc-split-error' }, t(built.reason === 'message' ? 'split.needMessage' : 'split.noBatches'))
            : null,
          split.error !== '' && phase === 'ready' ? h('div', { className: 'dshgc-split-error' }, split.error) : null,
        ),
      )
    }

    /**
     * The confirmation a destructive file action puts in front of the user:
     * what it costs, which paths it names, and the two ways out. Rollback,
     * unstage and delete read differently, so each says its own sentence.
     * @param {object} view - `t`, `target`, `onCancel`, `onConfirm`.
     * @param {function} view.t - translate this plugin's dictionary.
     * @param {{ paths: Array<string>, action: string }} view.target - the pending operation.
     * @param {function} view.onCancel - close the dialog.
     * @param {function} view.onConfirm - run it.
     * @returns {React.ReactNode} the modal.
     */
    function renderFileConfirm({ t, target, onCancel, onConfirm }) {
      const copy = target?.action === 'delete'
        ? { title: 'delete.title', body: 'delete.body', confirm: 'delete.confirm' }
        : (target?.action === 'unstage'
          ? { title: 'unstage.title', body: 'unstage.body', confirm: 'unstage.confirm' }
          : { title: 'rollback.title', body: 'rollback.body', confirm: 'rollback.confirm' })
      const paths = Array.isArray(target?.paths) ? target.paths : []
      return h('div', {
        className: 'dshgc-modal-mask',
        role: 'dialog',
        'aria-modal': true,
        'aria-label': t(copy.title),
        onClick: onCancel,
        onKeyDown: event => { if (event.key === 'Escape') onCancel() },
      },
        h('div', { className: 'dshgc-modal', onClick: event => event.stopPropagation() },
          h('div', { className: 'dshgc-modal-title' }, t(copy.title)),
          h('div', { className: 'dshgc-modal-body' }, t(copy.body, { count: paths.length })),
          h('ul', { className: 'dshgc-modal-list' },
            paths.slice(0, 12).map(path => h('li', { key: path }, path)),
            paths.length > 12 ? h('li', { className: 'dshgc-modal-more' }, `… +${paths.length - 12}`) : null,
          ),
          h('div', { className: 'dshgc-modal-actions' },
            h('button', { type: 'button', className: 'dshgc-secondary', onClick: onCancel }, t('rollback.cancel')),
            h('button', { type: 'button', className: 'dshgc-danger', onClick: onConfirm }, t(copy.confirm)),
          ),
        ),
      )
    }

    /**
     * One commit's message and changed files, shared by the history view's
     * right column and the external diff tab.
     * @param {object} view - detail payload, translator, and file opener.
     * @param {object} view.detail - the Host's `show` answer.
     * @param {function} view.t - translate this plugin's dictionary.
     * @param {(entry: object) => void} view.onOpenFile - open one changed file.
     * @param {string} [view.pathFilter] - history file filter to highlight.
     * @returns {React.ReactNode} the detail block.
     */
    function renderCommitDetail({ detail, t, onOpenFile, onAction, openOnDblClick, pathFilter = '' }) {
      const detailFiles = Array.isArray(detail.files) ? detail.files : []
      return h('div', { className: 'dshgc-commitdetail' },
        h('div', { className: 'dshgc-commitdetail-head' },
          h('span', { className: 'dshgc-history-hash' }, detail.hash),
          h('span', { className: 'dshgc-commitdetail-meta' }, `${detail.author} · ${detail.date}`),
          // IDEA keeps these as toolbar glyphs; the name rides in the hover tip.
          onAction === undefined ? null : h('span', { className: 'dshgc-detail-actions' },
            h('button', {
              type: 'button', className: 'dshgc-icon-button dshgc-tip',
              title: t('history.cherryPick'), 'aria-label': t('history.cherryPick'), 'data-tip': t('history.cherryPick'),
              onClick: () => { onAction('cherryPick') },
            }, CherryPickIcon()),
            h('button', {
              type: 'button', className: 'dshgc-icon-button dshgc-tip',
              title: t('history.revert'), 'aria-label': t('history.revert'), 'data-tip': t('history.revert'),
              onClick: () => { onAction('revert') },
            }, RevertIcon()),
            h('button', {
              type: 'button', className: 'dshgc-icon-button dshgc-tip',
              title: t('history.reset'), 'aria-label': t('history.reset'), 'data-tip': t('history.reset'),
              onClick: () => { onAction('reset') },
            }, ResetToIcon()),
          ),
        ),
        h('div', { className: 'dshgc-commitdetail-subject' }, detail.subject),
        detail.body !== '' ? h('pre', { className: 'dshgc-commitdetail-body' }, detail.body) : null,
        h('div', { className: 'dshgc-commitdetail-files' },
          h('div', { className: 'dshgc-branch-title' }, t('history.files')),
          detailFiles.length === 0 ? h('div', { className: 'dshgc-history-note' }, t('history.noFiles')) : null,
          ...detailFiles.slice(0, 500).map(entry => {
            const kind = entry.status === 'A' ? 'added'
              : entry.status === 'D' ? 'deleted'
                : (entry.status === 'R' || entry.status === 'C') ? 'renamed' : 'modified'
            return h('button', {
              key: `${entry.status}${entry.path}`,
              type: 'button',
              className: 'dshgc-commitfile',
              // A plain click on the panel's own file list waits for the
              // double click when an external seat holds the diff; inline and
              // the external tab keep opening on one click.
              onClick: openOnDblClick === true ? () => {} : () => onOpenFile(entry),
              onDoubleClick: openOnDblClick === true ? event => { event.preventDefault(); onOpenFile(entry) } : undefined,
              onKeyDown: openOnDblClick === true
                ? event => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  onOpenFile(entry)
                }
                : undefined,
              title: (entry.origPath !== null && entry.origPath !== undefined ? `${entry.origPath} → ${entry.path}` : entry.path)
                + (openOnDblClick === true ? ` · ${t('commitfile.dblHint')}` : ''),
            },
              h('span', { className: `dshgc-code dshgc-code-${kind}`, title: statusLabel(kind, t), 'aria-hidden': 'true' }, statusCode({ kind })),
              // One wrapper keeps the ellipsis working when a match is cut off.
              h('span', { className: 'dshgc-path' },
                h('span', { className: 'dshgc-path-name' },
                  ...pathMatchParts(entry.path, pathFilter).map((part, index) => (part.hit
                    ? h('span', { key: index, className: 'dshgc-path-hit' }, part.text)
                    : part.text)))),
            )
          }),
        ),
      )
    }

    /**
     * The external file-diff view: one right-sidebar tab, docked or floating,
     * showing the file or commit the panel last clicked. It runs the same
     * editing machinery as the inline column, and re-seats itself when the
     * 文件比对位置 setting changes: float, dock, or close back to inline.
     * @param {object} props - slot props: the framework's useTabInfo, t, controller.
     * @returns {React.ReactNode} the tab body.
     */
    function GitCommitDiffTab(props) {
      const { t, controller } = props
      const info = props.useTabInfo()
      const { tab } = info
      const navigation = tab.navigation
      const params = navigation?.params ?? {}
      const cwd = typeof params.cwd === 'string' ? params.cwd : ''
      const mode = params.mode === 'commit' ? 'commit' : params.mode === 'commit-file' ? 'commit-file' : 'file'
      const path = typeof params.path === 'string' ? params.path : ''
      const origPath = typeof params.origPath === 'string' ? params.origPath : null
      const rev = typeof params.rev === 'string' ? params.rev : ''
      const hash = typeof params.hash === 'string' ? params.hash : ''
      const revision = navigation?.revision ?? 0
      const [preview, setPreview] = useState(null)
      const [detail, setDetail] = useState(null)
      const [notice, setNotice] = useState(null)
      const [reloadTick, setReloadTick] = useState(0)
      /** The live 文件比对位置, so the corner switcher marks the current seat. */
      const [seatPlacement, setSeatPlacement] = useState(() => readPrefs().diffPlacement)
      useEffect(() => subscribePrefs(next => setSeatPlacement(next.diffPlacement)), [])
      const draggingRef = useRef(false)
      const showDiffError = useCallback(text => setNotice({ kind: 'error', text }), [])
      /** The tab's own root: it is the box the hover tooltip is clamped to. */
      const tabRootRef = useRef(null)
      const { tipHandlers: tabTipHandlers, tipNode: tabTipNode } = useTipLayer(tabRootRef)
      const {
        saveState, setSaveState, splitRatio, diffBoxRef, leftPaneRef, rightPaneRef,
        editBodyRef, editGutterRef, lastSavedRef, flushSave, onEditInput, startSplitDrag, syncPaneScroll,
      } = useDiffEditor({ cwd, t, preview, draggingRef, onWriteError: showDiffError })

      // Every navigation (another file, another commit, or the refresh command)
      // reloads the content; pending edits of the previous file land first.
      useEffect(() => {
        if (cwd === '') return undefined
        let cancelled = false
        void flushSave()
        setSaveState('idle')
        setNotice(null)
        if (mode === 'commit') {
          setPreview(null)
          setDetail({ loading: true, hash })
          api('show', { cwd, hash })
            .then(data => { if (!cancelled) setDetail({ loading: false, hash, data }) })
            .catch(error => { if (!cancelled) setDetail({ loading: false, hash, error: errorText(t, error) }) })
        } else {
          setDetail(null)
          setPreview({ loading: true, path })
          const readCall = mode === 'file' ? api('read', { cwd, path }).catch(() => null) : Promise.resolve(null)
          Promise.all([
            api('preview', { cwd, path, origPath, rev: mode === 'commit-file' ? rev : undefined }),
            readCall,
          ]).then(([result, read]) => {
            if (cancelled) return
            const rows = Array.isArray(result.rows) ? result.rows : []
            let lastNo = 0
            for (const row of rows) {
              if (typeof row.newNo === 'number' && row.newNo > lastNo) lastNo = row.newNo
            }
            const content = read !== null && typeof read.content === 'string' ? read.content : null
            lastSavedRef.current = content ?? ''
            // git drops trailing blank context lines; the file still has them.
            const extra = content === null ? 0 : Math.max(0, content.split('\n').length - lastNo)
            setPreview({ ...result, loading: false, extraLines: extra })
          }).catch(error => {
            if (!cancelled) setPreview({ path, error: errorText(t, error), rows: [] })
          })
        }
        return () => { cancelled = true }
      }, [cwd, mode, path, origPath, rev, hash, revision, reloadTick, flushSave, setSaveState, lastSavedRef, t])

      const infoRef = useRef(info)
      infoRef.current = info
      const paramsRef = useRef(params)
      paramsRef.current = params

      // Report this tab's live seat so the panel can tell a floating diff
      // (keep its rectangle) from a docked or absent one (seat it sized).
      const panelIsFloating = info.panel.isFloating
      useEffect(() => { diffSeatReports.set(tab.id, panelIsFloating) }, [tab.id, panelIsFloating])
      useEffect(() => () => { diffSeatReports.delete(tab.id) }, [tab.id])

      // A commit landed or the panel switched project: this tab's content no
      // longer describes the tree, so it closes itself.
      useEffect(() => subscribeDiffStale(staleCwd => {
        if (paramsRef.current.cwd !== staleCwd) return
        try { infoRef.current.tab.actions.close() } catch { /* already gone */ }
      }), [])

      // The panel commits or rolls back only after typed text here is on disk.
      const flushRef = useRef(flushSave)
      flushRef.current = flushSave
      useEffect(() => subscribeDiffFlush(() => flushRef.current()), [])

      // The setting moves this tab between seats without a reopen: a float
      // becomes a window, a window docks back, and inline closes the tab.
      const wantPrevRef = useRef(readPrefs().diffPlacement)
      useEffect(() => subscribePrefs(next => {
        const previous = wantPrevRef.current
        wantPrevRef.current = next.diffPlacement
        if (previous === next.diffPlacement) return
        const current = infoRef.current
        try {
          if (next.diffPlacement === 'inline') { current.tab.actions.close(); return }
          // No external seat hosts the commit detail: such a tab closes here
          // while the panel's own column shows the detail instead.
          if (paramsRef.current.mode === 'commit') { current.tab.actions.close(); return }
          if (next.diffPlacement === 'float' && !current.panel.isFloating) {
            controller.float(current.tab.id, diffFloatRect())
            markFloatSized(seatSessionId(controller))
          }
          else if (next.diffPlacement === 'sidebar' && current.panel.isFloating) controller.dock(current.panel.id)
        } catch { /* no session on screen to act on */ }
      }), [controller])

      // The sidebar's own refresh shortcut reloads this page's content.
      useEffect(() => tab.actions.bindCommands({ refresh: () => setReloadTick(value => value + 1) }), [tab.actions])

      /** Navigate this same tab to another payload (the address reveals it in place). */
      const openHere = nextParams => { tab.actions.openResource(DIFF_ADDRESS, { params: nextParams }) }
      let body
      if (cwd === '') {
        body = h('div', { className: 'dshgc-preview-empty' }, t('preview.hint'))
      } else if (mode === 'commit') {
        body = detail === null || detail.loading === true
          ? h('div', { className: 'dshgc-preview-empty' }, h('span', { className: 'dshgc-spinner' }))
          : detail.error !== undefined
            ? h('div', { className: 'dshgc-preview-empty dshgc-preview-error' }, detail.error)
            : h('div', { className: 'dshgc-difftab-scroll' }, renderCommitDetail({
              detail: detail.data, t,
              onOpenFile: entry => openHere({ mode: 'commit-file', cwd, rev: detail.data.hash, path: entry.path, origPath: entry.origPath ?? null }),
            }))
      } else {
        // No way back to the commit detail here: the detail lives in the
        // panel's own column, and the window's close control ends the view.
        body = h('div', { className: 'dshgc-difftab-body' },
          renderPreview({
            preview, t, splitRatio, diffBoxRef, leftPaneRef, rightPaneRef, startSplitDrag, syncPaneScroll,
            saveState, editBodyRef, editGutterRef, onEditInput,
          }),
        )
      }
      return h('div', {
        className: `dshgc-root dshgc-difftab${panelIsFloating ? ' dshgc-difftab-floating' : ''}`,
        ref: tabRootRef, ...tabTipHandlers,
      },
        h('style', null, CSS),
        h('div', { className: 'dshgc-colhead' },
          renderSeatSwitcher({
            placement: seatPlacement,
            seatReady: controller !== null && controller !== undefined,
            onChange: value => writePrefs({ ...readPrefs(), diffPlacement: value }),
            t,
          }),
        ),
        body,
        notice !== null
          ? h('div', {
            className: `dshgc-notice-bar ${(NOTICE_KIND[notice.kind] ?? NOTICE_KIND.ok).className}`,
            role: (NOTICE_KIND[notice.kind] ?? NOTICE_KIND.ok).role,
          }, notice.text)
          : null,
        tabTipNode,
      )
    }

    /**
     * The right-hand pane: the selected file's change, or a hint.
     * @param {object} view - preview state, split ratio, pane refs and handlers.
     * @returns {React.ReactNode} pane content.
     */
    function renderPreview({
      preview, t, splitRatio, diffBoxRef, leftPaneRef, rightPaneRef, startSplitDrag, syncPaneScroll,
      saveState, editBodyRef, editGutterRef, onEditInput, blockToggles, onToggleBlock,
    }) {
      if (preview === null) {
        return h('div', { className: 'dshgc-preview-empty' }, t('preview.hint'))
      }
      if (preview.loading === true) {
        return h('div', { className: 'dshgc-preview-empty' }, h('span', { className: 'dshgc-spinner' }))
      }
      if (preview.error) {
        return h('div', { className: 'dshgc-preview-empty dshgc-preview-error' }, preview.error)
      }
      if (preview.kind === 'binary') {
        return h('div', { className: 'dshgc-preview-empty' }, t('diff.binary'))
      }
      if (preview.kind === 'tooLarge') {
        return h('div', { className: 'dshgc-preview-empty' }, t('diff.tooLarge'))
      }
      const rows = Array.isArray(preview.rows) ? preview.rows : []
      const head = h('div', { className: 'dshgc-preview-head' },
        h('span', { className: 'dshgc-preview-path', title: preview.path }, preview.path),
        h('span', { className: 'dshgc-preview-stats' },
          preview.additions > 0 ? h('span', { className: 'dshgc-add-stat' }, `+${preview.additions}`) : null,
          preview.deletions > 0 ? h('span', { className: 'dshgc-del-stat' }, `−${preview.deletions}`) : null,
        ),
        preview.truncated === true ? h('span', { className: 'dshgc-preview-note' }, t('diff.truncated')) : null,
      )

      /**
       * The working-tree side as one always-editable body: a block per file
       * line keeps the diff's colours, while deleted-line and hunk rows stay
       * as non-editable placeholders so both columns remain aligned. The
       * browser owns the DOM from the first keystroke on; the gutter and the
       * autosave only ever read it back, never re-paint it.
       * @param {Array<object>} diffRows - aligned rows.
       * @returns {React.ReactNode} the scrollable editor.
       */
      const editWrap = (diffRows) => {
        const editable = preview.truncated !== true && preview.readOnly !== true
        const nodes = diffRows.map((row, index) => {
          if (row.type === 'ctx' || row.type === 'mod' || row.type === 'add') {
            return h('div', {
              key: index,
              className: `dshgc-editline dshgc-editline-${row.type === 'ctx' ? 'ctx' : 'add'}`,
              'data-row': index,
            }, diffText(row.newText, row.newRanges, 'add'))
          }
          if (row.type === 'del') {
            return h('div', { key: index, className: 'dshgc-editline dshgc-editline-void', contentEditable: false, 'data-row': index }, '')
          }
          return h('div', { key: index, className: 'dshgc-editline dshgc-editline-hunk', contentEditable: false, 'data-row': index }, row.text ?? '')
        })
        // git omits trailing blank context lines; the file still has them.
        const extra = Number.isInteger(preview.extraLines) ? preview.extraLines : 0
        for (let k = 0; k < extra; k += 1) {
          nodes.push(h('div', { key: `tail-${k}`, className: 'dshgc-editline dshgc-editline-ctx', 'data-row': diffRows.length + k }, ''))
        }
        return h('div', { className: 'dshgc-edit-wrap', key: preview.path },
          h('div', { className: 'dshgc-gutter', 'aria-hidden': 'true', ref: editGutterRef }),
          h('div', {
            className: 'dshgc-editbody',
            ref: editBodyRef,
            contentEditable: editable ? 'plaintext-only' : false,
            suppressContentEditableWarning: true,
            spellCheck: false,
            'aria-label': t('edit.area'),
            onInput: onEditInput,
          }, nodes),
        )
      }

      // An untracked file has no previous version: one full-width column.
      if (preview.untracked === true) {
        return h('div', { className: 'dshgc-preview' },
          head,
          h('div', { className: 'dshgc-pane dshgc-pane-single' },
            h('div', { className: 'dshgc-pane-head' },
              h('span', { className: 'dshgc-pane-title' }, t('preview.new')),
              h('span', { className: 'dshgc-pane-ref' }, t('preview.untrackedFile')),
              h('span', { className: 'dshgc-pane-head-grow' }),
              saveState === 'saving'
                ? h('span', { className: 'dshgc-pane-note' }, t('edit.saving'))
                : saveState === 'saved'
                  ? h('span', { className: 'dshgc-pane-note' }, t('edit.saved'))
                  : null,
            ),
            h('div', {
              className: 'dshgc-pane-scroll',
              ref: rightPaneRef,
              onScroll: event => syncPaneScroll('right', event),
            },
              editWrap(rows),
            ),
          ),
        )
      }

      /**
       * Ticks for the pane's scroll rail, one per changed block.
       * @param {Array<object>} diffRows - aligned rows.
       * @param {'left'|'right'} side - which version.
       * @param {string} tone - marker class.
       * @returns {React.ReactNode} the rail, or null without changes.
       */
      const changeMarks = (diffRows, side, tone) => {
        const blocks = []
        diffRows.forEach((row, index) => {
          const changed = side === 'left'
            ? row.type === 'del' || row.type === 'mod'
            : row.type === 'add' || row.type === 'mod'
          if (!changed) return
          const last = blocks[blocks.length - 1]
          if (last !== undefined && last.end === index - 1) last.end = index
          else blocks.push({ start: index, end: index })
        })
        if (blocks.length === 0) return null
        const total = Math.max(diffRows.length, 1)
        const jump = (start) => {
          const pane = side === 'left' ? leftPaneRef.current : rightPaneRef.current
          const node = pane === null || pane === undefined
            ? null
            : pane.querySelector(`[data-row="${start}"]`)
          if (node !== null && node !== undefined) node.scrollIntoView({ block: 'center' })
        }
        return h('div', { className: 'dshgc-marks', 'aria-hidden': 'true' },
          blocks.map((block, index) => h('div', {
            key: index,
            className: `dshgc-mark ${tone}`,
            style: { top: `${(block.start / total) * 100}%` },
            onMouseDown: () => jump(block.start),
          })),
        )
      }

      const leftShare = `${(splitRatio * 100).toFixed(2)}%`
      return h('div', { className: 'dshgc-preview' },
        head,
        // The share lives in a variable the drag can rewrite without React: the
        // two panes below only read it.
        h('div', { className: 'dshgc-diff-box', ref: diffBoxRef, style: { '--dshgc-left-share': leftShare } },
          h('div', {
            className: 'dshgc-pane',
            style: { flexBasis: 'var(--dshgc-left-share,50%)' },
          },
            h('div', { className: 'dshgc-pane-head' },
              h('span', { className: 'dshgc-pane-title' }, t('preview.old')),
              h('span', { className: 'dshgc-pane-ref' }, preview.readOnly === true
                ? (preview.oldRef ?? t('history.root'))
                : (preview.oldRef ? `HEAD ${preview.oldRef}` : t('preview.noBase'))),
            ),
            h('div', { className: 'dshgc-pane-scroll', ref: leftPaneRef, onScroll: event => syncPaneScroll('left', event) },
              h('div', { className: 'dshgc-pane-body' }, renderLines(rows, 'left')),
            ),
            changeMarks(rows, 'left', 'dshgc-mark-del'),
          ),
          h('div', {
            className: 'dshgc-splitter',
            role: 'separator',
            'aria-orientation': 'vertical',
            title: t('preview.resize'),
            onMouseDown: startSplitDrag,
          }, renderBridge(changeBlocks(rows))),
          h('div', {
            className: 'dshgc-pane',
            style: { flexBasis: 'calc(100% - var(--dshgc-left-share,50%))' },
          },
            h('div', { className: 'dshgc-pane-head' },
              h('span', { className: 'dshgc-pane-title' }, preview.readOnly === true ? t('history.version') : t('preview.new')),
              h('span', { className: 'dshgc-pane-ref' }, preview.readOnly === true ? preview.rev : t('preview.workingTree')),
              h('span', { className: 'dshgc-pane-head-grow' }),
              saveState === 'saving'
                ? h('span', { className: 'dshgc-pane-note' }, t('edit.saving'))
                : saveState === 'saved'
                  ? h('span', { className: 'dshgc-pane-note' }, t('edit.saved'))
                  : null,
            ),
            // A deleted file has no current version: name that instead of
            // leaving an empty column.
            hasWorkingTreeContent(rows)
              ? h('div', {
                className: 'dshgc-pane-scroll',
                ref: rightPaneRef,
                onScroll: event => syncPaneScroll('right', event),
              },
                renderHunkRail({
                  blocks: preview.blocks,
                  rowBlocks: changeBlocks(rows),
                  off: blockToggles === null || blockToggles === undefined ? undefined : blockToggles.get(preview.path),
                  onToggle: onToggleBlock,
                  t, path: preview.path,
                }),
                editWrap(rows),
              )
              : h('div', { className: 'dshgc-pane-scroll' },
                h('div', { className: 'dshgc-pane-note' }, t('preview.deleted')),
              ),
            changeMarks(rows, 'right', 'dshgc-mark-add'),
          ),
        ),
      )
    }

    /**
     * Whether the working tree still has any line of this file.
     * @param {Array<object>} rows - aligned diff rows.
     * @returns {boolean} true when at least one row exists on the new side.
     */
    function hasWorkingTreeContent(rows) {
      return rows.some(row => row.type === 'ctx' || row.type === 'add' || row.type === 'mod')
    }

    /**
     * Rows of one version, keeping the other side's line slots so the two
     * columns stay aligned on the same logical row.
     * @param {Array<object>} rows - aligned diff rows.
     * @param {'left' | 'right'} side - which version to draw.
     * @returns {Array<React.ReactNode>} line nodes.
     */
    function renderLines(rows, side) {
      const isOld = side === 'left'
      return rows.map((row, index) => {
        if (row.type === 'hunk' || row.type === 'meta') {
          return h('div', { key: index, className: `dshgc-line dshgc-line-${row.type}`, 'data-row': index },
            h('span', { className: 'dshgc-line-no' }, ''),
            h('span', { className: 'dshgc-line-code' }, row.text ?? ''),
          )
        }
        const number = isOld ? row.oldNo : row.newNo
        const text = isOld ? row.oldText : row.newText
        if (number === undefined || number === null) {
          return h('div', { key: index, className: 'dshgc-line dshgc-line-void', 'data-row': index },
            h('span', { className: 'dshgc-line-no' }, ''),
            h('span', { className: 'dshgc-line-code' }, ''),
          )
        }
        const tone = row.type === 'ctx' ? 'ctx' : row.type === 'mod' ? (isOld ? 'del' : 'add') : row.type
        return h('div', {
          key: index,
          className: `dshgc-line dshgc-line-${tone}`,
          'data-row': index,
          'data-newline': isOld ? undefined : number,
        },
          h('span', { className: 'dshgc-line-no' }, String(number)),
          h('span', { className: 'dshgc-line-code' }, diffText(text, isOld ? row.oldRanges : row.newRanges, isOld ? 'del' : 'add')),
        )
      })
    }

    /**
     * One line's text with the changed words set apart.
     *
     * A tinted row only says "this line moved"; the ranges say which words in
     * it did, so a reviewer can see the edit instead of comparing by eye.
     * @param {string | undefined} text - the line.
     * @param {Array<Array<number>> | undefined} ranges - changed character ranges.
     * @param {'add' | 'del'} tone - which side is drawn.
     * @returns {*} the plain text, or text split around each changed run.
     */
    function diffText(text, ranges, tone) {
      if (typeof text !== 'string' || !Array.isArray(ranges) || ranges.length === 0) return text ?? ''
      const parts = []
      let cursor = 0
      ranges.forEach((range, index) => {
        const from = range[0]
        const to = range[1]
        if (!(to > cursor)) return
        if (from > cursor) parts.push(text.slice(cursor, from))
        parts.push(h('span', { key: `w${index}`, className: `dshgc-word dshgc-word-${tone}` }, text.slice(from, to)))
        cursor = to
      })
      if (cursor < text.length) parts.push(text.slice(cursor))
      return parts
    }

    /**
     * Runs of rows where the two versions differ, so the connector marks the
     * same blocks the rails and the jump targets do.
     * @param {Array<object>} rows - aligned diff rows.
     * @returns {Array<{ start: number, end: number }>} inclusive row runs.
     */
    function changeBlocks(rows) {
      const blocks = []
      rows.forEach((row, index) => {
        if (row.type === 'ctx' || row.type === 'hunk' || row.type === 'meta') return
        const last = blocks[blocks.length - 1]
        if (last !== undefined && last.end === index - 1) last.end = index
        else blocks.push({ start: index, end: index })
      })
      return blocks
    }

    /**
     * The `hunks` field one commit carries, or an empty array for a whole-file
     * commit. Only the file whose diff is open can be cut by block: every
     * other selection goes in entire, which is what unticked means there.
     * @param {object | null} preview - the open preview.
     * @param {Map<string, Set<number>>} excludedHunks - ticked-out block ids.
     * @param {Array<object>} selectedFiles - paths the commit covers.
     * @returns {Array<{ path: string, ids: Array<number> }>} payload rows.
     */
    function hunksPayloadOf(preview, excludedHunks, selectedFiles) {
      if (preview === null || preview === undefined) return []
      const blocks = Array.isArray(preview.blocks) ? preview.blocks : []
      const live = blocks.filter(block => block.selectable === true)
      if (live.length < 2) return []
      if (!selectedFiles.some(file => file.path === preview.path)) return []
      const off = excludedHunks instanceof Map ? excludedHunks.get(preview.path) : undefined
      if (off === undefined || off.size === 0) return []
      const ids = live.filter(block => !off.has(block.id)).map(block => block.id)
      if (ids.length === 0) return [{ path: preview.path, ids: [] }]
      return ids.length === live.length ? [] : [{ path: preview.path, ids }]
    }

    /**
     * One checkbox per change block of a file, floating at the block's first
     * row so a partial commit is ticked in the diff itself. The rail sits in
     * the working-tree pane and follows its scroll the way the bridge does.
     * @param {object} args - render inputs.
     * @param {Array<object> | undefined} args.blocks - Host `-U0` hunks for this file.
     * @param {Array<{ start: number, end: number }>} args.rowBlocks - UI row runs.
     * @param {Set<number> | undefined} args.off - block ids ticked out of the commit.
     * @param {function(string, number): void} args.onToggle - flip one block.
     * @param {function(string): string} args.t - translate.
     * @param {string} args.path - the file these blocks belong to.
     * @returns {React.ReactNode} the rail, or null when there is nothing to choose.
     */
    function renderHunkRail({ blocks, rowBlocks, off, onToggle, t, path }) {
      if (!Array.isArray(blocks) || blocks.length < 2) return null
      if (typeof onToggle !== 'function') return null
      // The Host counts hunks and the pane counts row runs; a partial commit
      // must not guess when the two disagree, so the rail hides instead.
      if (blocks.length !== rowBlocks.length) return null
      const skipped = off instanceof Set ? off : new Set()
      return h('div', { className: 'dshgc-hunkrail', 'aria-label': path },
        blocks.map((block, index) => {
          if (block.selectable !== true) return null
          const run = rowBlocks[index]
          return h('input', {
            key: block.id,
            type: 'checkbox',
            className: 'dshgc-hunk-box',
            checked: !skipped.has(block.id),
            style: { top: `${run.start * 18 + 1}px` },
            title: skipped.has(block.id) ? t('hunk.off') : t('hunk.on'),
            'data-tip': skipped.has(block.id) ? t('hunk.off') : t('hunk.on'),
            onChange: () => { onToggle(path, block.id) },
          })
        }),
      )
    }

    /**
     * The connector column between the two versions: one shape per changed
     * block, so a scan down the middle finds the edits without reading across.
     * @param {Array<{ start: number, end: number }>} blocks - changed row runs.
     * @returns {React.ReactNode} the overlay, or null without changes.
     */
    function renderBridge(blocks) {
      if (blocks.length === 0) return null
      // Rows are 18px tall in both panes, the same measure the scroll sync uses.
      return h('div', { className: 'dshgc-bridge', 'aria-hidden': 'true' },
        blocks.map((block, index) => h('div', {
          key: index,
          className: 'dshgc-bridge-mark',
          style: {
            top: `${block.start * 18}px`,
            height: `${(block.end - block.start + 1) * 18}px`,
          },
        })),
      )
    }

    /**
     * The editable block the caret sits in, or null when nothing is selected.
     * @returns {Element | null} the line block.
     */
    function editedBlock() {
      const node = window.getSelection()?.anchorNode ?? null
      if (node === null) return null
      const element = node.nodeType === 3 ? node.parentElement : node
      return element?.closest?.('.dshgc-editline') ?? null
    }

    /**
     * Render one path with its directory part subdued.
     * @param {string} path - repository-relative path.
     * @param {function} _t - translate function (unused; kept for symmetry).
     * @returns {React.ReactNode} path text.
     */
    function pathParts(path, _t) {
      const index = path.lastIndexOf('/')
      if (index < 0) return h('span', { className: 'dshgc-path-name' }, path)
      return [
        h('span', { key: 'dir', className: 'dshgc-path-dir' }, path.slice(0, index + 1)),
        h('span', { key: 'name', className: 'dshgc-path-name' }, path.slice(index + 1)),
      ]
    }

    /**
     * Centered empty/error state.
     * @param {string} title - headline.
     * @param {string} body - explanation.
     * @returns {React.ReactNode} block.
     */
    function emptyState(title, body) {
      return h('div', { className: 'dshgc-empty' },
        h('div', { className: 'dshgc-empty-mark', 'aria-hidden': 'true' }, h(PanelIcon, { size: 28 })),
        h('div', { className: 'dshgc-empty-title' }, title),
        h('div', { className: 'dshgc-empty-body' }, body),
      )
    }

    const icon = (paths, size) => h('svg', { width: size ?? 15, height: size ?? 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' }, ...paths)

    /** Rollback (undo arrow) glyph. */
    function RollbackIcon() {
      return icon([
        h('path', { d: 'M6 4.5 2.8 7.5 6 10.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M2.8 7.5h6.4a3.3 3.3 0 0 1 0 6.6H7', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      ])
    }

    /** Show-diff (two panes) glyph. */
    function DiffIcon() {
      return icon([
        h('rect', { x: 1.8, y: 2.6, width: 5.4, height: 10.8, rx: 1, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('rect', { x: 8.8, y: 2.6, width: 5.4, height: 10.8, rx: 1, stroke: 'currentColor', strokeWidth: 1.4 }),
      ])
    }

    /** Group-by-directory glyph. */
    function GroupIcon() {
      return icon([
        h('path', { d: 'M2.4 3.6h3l1.2 1.6h7', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M2.4 3.6v9.4h11.2V6.8H7.6', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      ])
    }

    /** Expand-all glyph. */
    function ExpandIcon() {
      return icon([
        h('path', { d: 'M8 2.6 4.6 6h6.8L8 2.6Z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
        h('path', { d: 'M8 13.4 4.6 10h6.8l-3.4 3.4Z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
      ])
    }

    /** Collapse-all glyph. */
    function CollapseIcon() {
      return icon([
        h('path', { d: 'M8 6.4 4.6 3h6.8L8 6.4Z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
        h('path', { d: 'M8 9.6 4.6 13h6.8L8 9.6Z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
      ])
    }

    /** Settings glyph: a cog / bearing — toothed ring around a centre hole. */
    function GearIcon() {
      return icon([
        h('circle', { cx: 8, cy: 8, r: 3.4, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 8, cy: 8, r: 1.4, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', {
          d: 'M11.4 8h1.4M10.4 5.6l1-1M8 4.6V3.2M5.6 5.6l-1-1M4.6 8H3.2M5.6 10.4l-1 1M8 11.4v1.4M10.4 10.4l1 1',
          stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
        }),
      ])
    }

    /** Close (x) glyph. */
    function CloseIcon() {
      return icon([
        h('path', { d: 'M4 4l8 8M12 4l-8 8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      ])
    }

    /** Seat glyph: the diff beside the file list, inside the panel. */
    function SeatInlineIcon() {
      return icon([
        h('rect', { x: 1.8, y: 2.8, width: 12.4, height: 10.4, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('line', { x1: 6.4, y1: 2.8, x2: 6.4, y2: 13.2, stroke: 'currentColor', strokeWidth: 1.4 }),
      ])
    }

    /** Seat glyph: a page with the diff docked as the right sidebar. */
    function SeatSidebarIcon() {
      return icon([
        h('rect', { x: 1.8, y: 2.8, width: 12.4, height: 10.4, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('rect', { x: 10.2, y: 2.8, width: 4, height: 10.4, fill: 'currentColor', fillOpacity: 0.28 }),
        h('line', { x1: 10.2, y1: 2.8, x2: 10.2, y2: 13.2, stroke: 'currentColor', strokeWidth: 1.4 }),
      ])
    }

    /** Seat glyph: the diff as a floating window over the page. */
    function SeatFloatIcon() {
      return icon([
        h('path', { d: 'M2.2 6V4.3A1.5 1.5 0 0 1 3.7 2.8H12', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('rect', { x: 5.2, y: 5.4, width: 9, height: 8, rx: 1.5, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('line', { x1: 5.2, y1: 7.8, x2: 14.2, y2: 7.8, stroke: 'currentColor', strokeWidth: 1.4 }),
      ])
    }

    /** Chevron glyph for tree rows. */
    function Chevron({ open }) {
      return h('svg', {
        className: `dshgc-chevron ${open ? 'dshgc-chevron-open' : ''}`,
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true',
      },
        h('path', {
          d: 'M6 3.5 10.5 8 6 12.5',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
      )
    }

    /** Small refresh glyph. */
    function RefreshIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M13.2 8a5.2 5.2 0 1 1-1.55-3.7', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M13.5 2.6v3.1h-3.1', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    /** Git branch glyph, the head of the branch popup's button. */
    function BranchIcon() {
      return icon([
        h('path', { d: 'M5 4.4v7.2', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M11.4 6.6c0 2.3-2.3 2.9-4.4 3.2', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('circle', { cx: 5, cy: 3, r: 1.4, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 5, cy: 13, r: 1.4, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 11.4, cy: 4.6, r: 1.4, stroke: 'currentColor', strokeWidth: 1.4 }),
      ])
    }

    /** Pull / update glyph: an arrow down into a shelf. */
    function PullIcon() {
      return icon([
        h('path', { d: 'M8 2.4v6.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M5.2 6.4 8 9.2l2.8-2.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M3 13h10', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      ])
    }

    /** Cherry-pick glyph: two cherries on their stems, lifted onto this branch. */
    function CherryPickIcon() {
      return icon([
        h('path', { d: 'M8.6 3C7.4 4.6 6.2 6.5 5.3 8.6', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('path', { d: 'M8.6 3c1.1 2 1.9 4.3 2.4 6.6', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('path', { d: 'M8.6 3c1.4-.7 2.8-.6 4 .2', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
        h('circle', { cx: 4.6, cy: 10.9, r: 2.4, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 11.3, cy: 11.8, r: 2, stroke: 'currentColor', strokeWidth: 1.4 }),
      ])
    }

    /** Revert glyph: an arrow back to an earlier commit on the line. */
    function RevertIcon() {
      return icon([
        h('path', { d: 'M12.6 4.2H5.4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M7.6 2 5 4.2l2.6 2.2', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('circle', { cx: 4.6, cy: 11.4, r: 2, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 11.4, cy: 11.4, r: 2, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M6.6 11.4h2.8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      ])
    }

    /** Reset-to glyph: the branch line pulled back to the arrow's commit. */
    function ResetToIcon() {
      return icon([
        h('path', { d: 'M13 8H6.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M9 5.6 6.4 8 9 10.4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M3.6 4.6v6.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('circle', { cx: 3.6, cy: 3.2, r: 1.4, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('circle', { cx: 3.6, cy: 12.8, r: 1.4, stroke: 'currentColor', strokeWidth: 1.4 }),
      ])
    }

    /** Push glyph: an arrow up out of a shelf. */
    function PushIcon() {
      return icon([
        h('path', { d: 'M8 13.6V7', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M5.2 9.6 8 6.8l2.8 2.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M3 3h10', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      ])
    }

    /** Remote glyph: a link. */
    function RemoteIcon() {
      return icon([
        h('path', { d: 'M6.7 9.3 9.3 6.7', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M7.6 4.9 9 3.5a2.8 2.8 0 0 1 3.9 3.9l-1.4 1.4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M8.4 11.1 7 12.5a2.8 2.8 0 0 1-3.9-3.9l1.4-1.4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      ])
    }

    /** History (clock over a rewind arrow) glyph, the history view's toggle. */
    function HistoryIcon() {
      return icon([
        h('path', { d: 'M2.8 8a5.2 5.2 0 1 0 1.55-3.7', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M2.5 2.6v3.1h3.1', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M8 5.2V8l2 1.4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      ])
    }

    /** Sparkle glyph, the AI draft button. */
    function SparkleIcon() {
      return icon([
        h('path', { d: 'M8 2.4 9.3 6l3.6 1.3-3.6 1.3L8 12.2 6.7 8.6 3.1 7.3l3.6-1.3z', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
        h('path', { d: 'M12.7 11.1l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5z', fill: 'currentColor', stroke: 'none' }),
      ])
    }

    /** Split glyph: one stream fanning into two commits. */
    function SplitIcon() {
      return icon([
        h('path', { d: 'M8 2.2v3.4', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('path', { d: 'M8 5.6c0 2.6-3.4 2.4-3.4 4.7v3.5', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('path', { d: 'M8 5.6c0 2.6 3.4 2.4 3.4 4.7v3.5', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
        h('circle', { cx: 8, cy: 2.2, r: 1.1, fill: 'currentColor' }),
        h('circle', { cx: 4.6, cy: 13.8, r: 1.1, fill: 'currentColor' }),
        h('circle', { cx: 11.4, cy: 13.8, r: 1.1, fill: 'currentColor' }),
      ])
    }

    /** Tag glyph, for the revision picker. */
    function TagIcon() {
      return icon([
        h('path', { d: 'M3 7.4V3h4.4l5.6 5.6-4.4 4.4z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }),
        h('circle', { cx: 5.5, cy: 5.5, r: 1, stroke: 'currentColor', strokeWidth: 1.2 }),
      ])
    }

    /** Plus glyph, for adding a remote. */
    function PlusIcon() {
      return icon([
        h('path', { d: 'M8 3.6v8.8M3.6 8h8.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      ])
    }

    /** Minus glyph, for removing a remote. */
    function MinusIcon() {
      return icon([
        h('path', { d: 'M3.6 8h8.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      ])
    }

    /** Key glyph, for the account one https remote needs. */
    function KeyIcon() {
      return icon([
        h('circle', { cx: 5.2, cy: 5.2, r: 2.6, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M7.1 7.1 12.6 12.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M10.4 10.4 9 11.8M12.6 12.6l-1.4 1.4', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      ])
    }

    /**
     * Whether one row's text answers the popup's search box.
     * @param {string} needle - the lower-cased query.
     * @param {string} text - the row label.
     * @returns {boolean} whether to show it.
     */
    function matchesQuery(needle, text) {
      if (needle === '') return true
      return String(text ?? '').toLowerCase().includes(needle)
    }

    /**
     * Turn a date-preset key into the YYYY-MM-DD `--since` day the host wants.
     * @param {string} preset - '' | 'today' | '7' | '30'.
     * @returns {string} a date, or '' for no filter.
     */
    function sinceForPreset(preset) {
      if (preset !== 'today' && preset !== '7' && preset !== '30') return ''
      const days = preset === 'today' ? 0 : Number(preset)
      const date = new Date()
      date.setDate(date.getDate() - days)
      const month = String(date.getMonth() + 1).padStart(2, '0')
      const day = String(date.getDate()).padStart(2, '0')
      return `${date.getFullYear()}-${month}-${day}`
    }

    /**
     * Split the branch table by what the search box asked for.
     * @param {object | null} data - the host's `branches` answer.
     * @param {string} query - raw text from the search box.
     * @returns {{ local: object[], remote: object[], tags: object[] }} the kept rows.
     */
    function filterBranches(data, query) {
      const empty = { local: [], remote: [], tags: [] }
      if (data === null || data === undefined) return empty
      const needle = String(query ?? '').trim().toLowerCase()
      const keep = row => matchesQuery(needle, row.name)
      return {
        local: (Array.isArray(data.local) ? data.local : []).filter(keep),
        remote: (Array.isArray(data.remote) ? data.remote : []).filter(keep),
        tags: (Array.isArray(data.tags) ? data.tags : []).filter(keep),
      }
    }

    /**
     * The commands IDEA puts above the branch list in the same popup.
     * @param {object | null} data - the host's `branches` answer.
     * @param {(key: string, values?: object) => string} t - the dictionary.
     * @returns {Array<{ id: string, label: string }>} the command rows.
     */
    function syncActions(data, t) {
      const rows = [
        { id: 'update', label: t('sync.update') },
        { id: 'fetch', label: t('sync.fetch') },
        { id: 'push', label: t('sync.push') },
        { id: 'newBranch', label: t('branch.new') },
        { id: 'checkoutRev', label: t('branch.checkoutRev') },
        { id: 'remotes', label: t('sync.remotes') },
      ]
      if (data === null || data === undefined) return rows
      if (data.dirty === true) rows.push({ id: 'stash', label: t('sync.stash') })
      if (data.stash > 0) rows.push({ id: 'stashPop', label: t('sync.stashPop') })
      return rows
    }

    /**
     * The operations one branch row offers, the way IDEA's submenu does.
     * @param {object} branch - one row from the branch table.
     * @param {object} data - the host's `branches` answer.
     * @param {(key: string, values?: object) => string} t - the dictionary.
     * @returns {Array<{ id: string, label: string, danger?: boolean }>} the actions.
     */
    function branchActions(branch, data, t) {
      const current = typeof data.current === 'string' ? data.current : ''
      const isCurrent = branch.current === true
      const kind = branch.kind === 'tag' ? 'tags' : branch.kind
      const out = []
      // A tag can be checked out, compared, or deleted, whatever HEAD is.
      if (kind === 'tags') {
        out.push({ id: 'checkout', label: t('branch.checkout') })
        out.push({ id: 'compare', label: t('branch.compare', { ref: branch.name }) })
        if (Array.isArray(data.remotes) && data.remotes.length > 0) {
          out.push({ id: 'pushTag', label: t('branch.pushTag') })
        }
        out.push({ id: 'deleteTag', label: t('branch.deleteTag'), danger: true })
        return out
      }
      // A detached HEAD can only move somewhere else; nothing merges into it.
      if (current === '') {
        out.push({ id: 'checkout', label: t('branch.checkout') })
        if (kind === 'local') {
          out.push({ id: 'newFrom', label: t('branch.newFrom', { ref: branch.name }) })
        }
        out.push({ id: 'compare', label: t('branch.compare', { ref: branch.name }) })
        if (kind === 'local') out.push({ id: 'delete', label: t('branch.delete'), danger: true })
        if (kind === 'remote') out.push({ id: 'deleteRemote', label: t('branch.deleteRemote'), danger: true })
        return out
      }
      if (kind === 'remote') {
        if (!isCurrent) {
          out.push({ id: 'checkout', label: t(data.dirty === true ? 'branch.checkoutSmart' : 'branch.checkout') })
        }
        out.push({ id: 'compare', label: t('branch.compare', { ref: branch.name }) })
        if (!isCurrent) out.push({ id: 'merge', label: t('branch.merge', { ref: branch.name, current }) })
        out.push({ id: 'trackAs', label: t('branch.trackingSet', { current }) })
        out.push({ id: 'deleteRemote', label: t('branch.deleteRemote'), danger: true })
        return out
      }
      // IDEA renames the item when the uncommitted work would have to travel.
      if (!isCurrent) {
        out.push({ id: 'checkout', label: t(data.dirty === true ? 'branch.checkoutSmart' : 'branch.checkout') })
      }
      out.push({ id: 'newFrom', label: t('branch.newFrom', { ref: branch.name }) })
      if (isCurrent) {
        out.push({ id: 'update', label: t('branch.update') })
        out.push({ id: 'push', label: t('branch.push') })
        out.push({ id: 'tracking', label: t('branch.tracking') })
      } else {
        out.push({ id: 'merge', label: t('branch.merge', { ref: branch.name, current }) })
        out.push({ id: 'rebase', label: t('branch.rebase', { current, ref: branch.name }) })
        out.push({ id: 'rename', label: t('branch.rename') })
        out.push({ id: 'delete', label: t('branch.delete'), danger: true })
      }
      out.push({ id: 'compare', label: t('branch.compare', { ref: branch.name }) })
      return out
    }

    /**
     * Look up the row the branch popup has selected, by its `kind:name` key.
     * @param {object | null} data - the host's `branches` answer.
     * @param {string} query - raw text from the search box.
     * @param {string} key - the active row key, or '' for none.
     * @returns {object | null} the row with its `kind`, or null.
     */
    function findBranch(data, query, key) {
      const separator = key.indexOf(':')
      if (data === null || separator < 0) return null
      const kind = key.slice(0, separator)
      const rows = filterBranches(data, query)[kind]
      if (!Array.isArray(rows)) return null
      const hit = rows.find(row => row.name === key.slice(separator + 1))
      return hit === undefined ? null : { ...hit, kind }
    }

    /**
     * Where the second-level menu belongs, measured against the panel it lives in.
     * @param {object} root - the panel's box.
     * @param {object} pop - the branch list's box.
     * @param {object} row - the active row's box.
     * @param {{ width: number, height: number }} sub - the menu's own size.
     * @returns {{ left: number, top: number }} the offset from the panel's top-left.
     */
    function submenuPlacement(root, pop, row, sub) {
      const gap = 6
      const rightSide = pop.right - root.left + gap
      const leftSide = pop.left - root.left - sub.width - gap
      let left
      let beside = true
      if (rightSide + sub.width <= root.width - 8) {
        left = rightSide
      } else if (leftSide >= 8) {
        left = leftSide
      } else {
        // Neither side fits: hang below (or above) the list, never over its rows.
        beside = false
        left = Math.max(8, Math.min(pop.left - root.left, root.width - sub.width - 8))
      }
      if (beside) {
        const bottom = pop.bottom - root.top - 8
        let top = row.top - root.top
        // A row near the foot of the list would push the menu past it.
        if (top + sub.height > bottom) top = Math.max(pop.top - root.top + 8, bottom - sub.height)
        return { left: Math.round(left), top: Math.round(top) }
      }
      let top = pop.bottom - root.top + gap
      if (top + sub.height > root.height - 8) top = Math.max(8, pop.top - root.top - sub.height - gap)
      return { left: Math.round(left), top: Math.round(top) }
    }

    /**
     * The second-level menu IDEA hangs beside the branch list.
     * @param {object} view - `t`, `branch`, `data`, `busy`, `subRef`, `onAction`.
     * @returns {object | null} the menu, or nothing while no row is active.
     */
    function renderBranchSubmenu(view) {
      const { t, branch, data, busy, subRef, onAction } = view
      if (branch === null || data === null) return null
      const actions = branchActions(branch, data, t)
      if (actions.length === 0) return null
      return h('div', { className: 'dshgc-branch-submenu', role: 'menu', 'aria-label': branch.name, ref: subRef },
        ...actions.map(action => h('button', {
          key: action.id,
          type: 'button',
          role: 'menuitem',
          className: `dshgc-branch-op${action.danger === true ? ' dshgc-branch-op-danger' : ''}`,
          disabled: busy,
          onClick: () => { onAction(action, branch) },
        }, action.label)),
      )
    }

    /**
     * The branch popup: search box, commands, then the branch table.
     *
     * With `onPick` the same popup becomes the history filter's picker: rows
     * choose a ref instead of unfolding operations, a `HEAD` row stands for the
     * current branch, and no row picked means every branch.
     * @param {object} view - `t`, `data`, `loading`, `query`, `expanded`, `busy`,
     *   `popRef`, `activeRowRef`, `onQuery`, `onToggle`, `onAction`,
     *   `collapsedRemotes`, `onToggleRemote`, and in pick mode `picked`, `onPick`.
     * @returns {object} the popup.
     */
    function renderBranchPopup(view) {
      const { t, data, loading, query, expanded, busy, popRef, activeRowRef, onQuery, onToggle, onAction, collapsedRemotes, onToggleRemote, picked, onPick } = view
      const picking = typeof onPick === 'function'
      const needle = String(query ?? '').trim().toLowerCase()
      const groups = filterBranches(data, query)
      const commands = picking ? [] : syncActions(data, t).filter(op => matchesQuery(needle, op.label))
      /**
       * One branch row. Remote leaves sit under their remote's folder row, so
       * they indent and show only the branch part of `remote/branch`.
       * @param {object} branch - the branch row.
       * @param {string} kind - local | remote | tags.
       * @param {boolean} nested - whether it is a remote leaf under a folder.
       * @returns {object} the row element.
       */
      const rowFor = (branch, kind, nested) => {
        const key = `${kind}:${branch.name}`
        const open = expanded === key
        const isPicked = picking && picked === branch.name
        const actions = data === null || picking ? [] : branchActions({ ...branch, kind }, data, t)
        const label = nested ? branch.name.slice(branch.name.indexOf('/') + 1) : branch.name
        // Hovering or focusing a row hands it to the submenu beside the list;
        // in pick mode a click chooses the ref instead, and clears it again.
        return h('button', {
          key,
          ref: open ? activeRowRef : null,
          type: 'button',
          className: `dshgc-branch-row${nested ? ' dshgc-branch-row-nested' : ''}${open ? ' dshgc-branch-row-open' : ''}${branch.current === true || isPicked ? ' dshgc-branch-row-on' : ''}`,
          'aria-expanded': picking ? undefined : open,
          'aria-pressed': picking ? isPicked : undefined,
          title: branch.subject ?? '',
          onClick: picking ? () => { onPick(isPicked ? '' : branch.name) } : () => { onToggle(open ? '' : key) },
          onMouseEnter: picking ? undefined : () => { onToggle(key) },
          onFocus: picking ? undefined : () => { onToggle(key) },
        },
          h('span', { className: 'dshgc-branch-mark', 'aria-hidden': 'true' }, h(BranchIcon)),
          h('span', { className: 'dshgc-branch-text' }, label),
          kind === 'local' && branch.current === true
            ? h('span', { className: 'dshgc-branch-badge dshgc-branch-badge-on' }, t('branch.current'))
            : null,
          isPicked ? h('span', { className: 'dshgc-branch-badge dshgc-branch-badge-on' }, '✓') : null,
          branch.upstream ? h('span', { className: 'dshgc-branch-sub' }, branch.upstream) : null,
          branch.ahead > 0 ? h('span', { className: 'dshgc-branch-badge' }, t('branch.ahead', { count: branch.ahead })) : null,
          branch.behind > 0 ? h('span', { className: 'dshgc-branch-badge' }, t('branch.behind', { count: branch.behind })) : null,
          branch.gone === true ? h('span', { className: 'dshgc-branch-badge dshgc-branch-gone' }, t('branch.gone')) : null,
          actions.length > 0 ? h('span', { className: 'dshgc-branch-more' }, h(Chevron, { open: false })) : null,
        )
      }
      // Pick mode leads with the current branch as one choosable row.
      const headPicked = picking && picked === 'HEAD'
      const headRow = picking && matchesQuery(needle, t('history.branchAll'))
        ? h('button', {
          key: 'head',
          type: 'button',
          className: `dshgc-branch-row${headPicked ? ' dshgc-branch-row-on' : ''}`,
          'aria-pressed': headPicked,
          onClick: () => { onPick(headPicked ? '' : 'HEAD') },
        },
          h('span', { className: 'dshgc-branch-mark', 'aria-hidden': 'true' }, h(BranchIcon)),
          h('span', { className: 'dshgc-branch-text' }, t('history.branchAll')),
          headPicked ? h('span', { className: 'dshgc-branch-badge dshgc-branch-badge-on' }, '✓') : null,
        )
        : null
      const sections = []
      for (const kind of picking ? ['local', 'remote'] : ['local', 'remote', 'tags']) {
        const rows = groups[kind]
        if (rows.length === 0) continue
        let children
        if (kind === 'remote') {
          // IDEA groups remote branches under their remote: a foldable folder
          // row per remote, then the branch leaves beneath it.
          const byRemote = new Map()
          for (const branch of rows) {
            const slash = branch.name.indexOf('/')
            const remote = slash > 0 ? branch.name.slice(0, slash) : branch.name
            if (!byRemote.has(remote)) byRemote.set(remote, [])
            byRemote.get(remote).push(branch)
          }
          children = []
          for (const [remote, leaves] of byRemote) {
            const collapsed = collapsedRemotes !== null && collapsedRemotes !== undefined && collapsedRemotes.has(remote)
            children.push(h('button', {
              key: `remote-head:${remote}`,
              type: 'button',
              className: 'dshgc-branch-row dshgc-branch-remote-head',
              'aria-expanded': !collapsed,
              onClick: () => { onToggleRemote(remote) },
            },
              h(Chevron, { open: !collapsed }),
              h('span', { className: 'dshgc-branch-mark', 'aria-hidden': 'true' }, h(RemoteIcon)),
              h('span', { className: 'dshgc-branch-text' }, remote),
              h('span', { className: 'dshgc-dircount' }, String(leaves.length)),
            ))
            if (!collapsed) for (const branch of leaves) children.push(rowFor(branch, kind, true))
          }
        } else {
          children = rows.map(branch => rowFor(branch, kind, false))
        }
        sections.push(h('div', { key: kind, className: 'dshgc-branch-group' },
          h('div', { className: 'dshgc-branch-title' }, t(`branch.${kind}`)),
          ...children,
        ))
      }
      const nothing = sections.length === 0 && commands.length === 0 && headRow === null
      return h('div', { className: `dshgc-branch-pop${picking ? ' dshgc-branch-pop-filter' : ''}`, role: 'dialog', 'aria-label': picking ? t('history.branch') : t('branch.menu'), ref: popRef },
        h('input', {
          className: 'dshgc-branch-search',
          type: 'search',
          placeholder: t('branch.search'),
          value: query ?? '',
          'aria-label': t('branch.search'),
          onChange: event => { onQuery(event.target.value) },
        }),
        loading === true && data === null
          ? h('div', { className: 'dshgc-branch-note' }, t('branch.loading'))
          : null,
        commands.length > 0
          ? h('div', { className: 'dshgc-branch-group dshgc-branch-group-top' },
            ...commands.map(op => h('button', {
              key: op.id,
              type: 'button',
              className: 'dshgc-branch-op dshgc-branch-command',
              disabled: busy,
              onClick: () => { onAction({ ...op, command: true }, null) },
            }, op.label)),
          )
          : headRow === null ? null : h('div', { className: 'dshgc-branch-group dshgc-branch-group-top' }, headRow),
        ...sections,
        nothing ? h('div', { className: 'dshgc-branch-note' }, t('branch.empty')) : null,
      )
    }

    /**
     * Work out what to send git for one edited remote table.
     * @param {Array<{ name: string, url: string }>} original - the table as loaded.
     * @param {Array<{ name: string, url: string, originName: string }>} rows - the draft.
     * @returns {Array<object>} the `remote` payloads, in a safe order.
     */
    function diffRemotes(original, rows) {
      const ops = []
      const kept = new Map()
      for (const row of rows) {
        if (row.originName !== '') kept.set(row.originName, row)
      }
      for (const before of original) {
        const after = kept.get(before.name)
        if (after === undefined) {
          ops.push({ action: 'remove', name: before.name })
          continue
        }
        const renamed = after.name !== before.name
        if (renamed) ops.push({ action: 'rename', name: before.name, newName: after.name })
        if (after.url !== before.url) {
          ops.push({ action: 'set-url', name: renamed ? after.name : before.name, url: after.url })
        }
      }
      for (const row of rows) {
        if (row.originName === '' && row.name !== '') {
          ops.push({ action: 'add', name: row.name, url: row.url })
        }
      }
      return ops
    }

    /**
     * The popup's own dialogs: a prompt, a confirmation, the compare table,
     * and the remote manager. One function so the panel holds one piece of state.
     * @param {object} view - `t`, `dialog`, `busy`, `onField`, `onRow`, `onSubmit`, `onCancel`.
     * @returns {object | null} the modal, or nothing while no dialog is open.
     */
    function renderBranchDialog(view) {
      const { t, dialog, busy, onField, onRow, onCredential, onPushTarget, onStashAction, onStashDrop, onStashView, onSubmit, onCancel } = view
      if (dialog === null || dialog === undefined) return null
      const title = dialog.title ?? ''
      if (dialog.kind === 'remotes') {
        const rows = Array.isArray(dialog.rows) ? dialog.rows : []
        return h('div', { className: 'dshgc-modal-mask', role: 'dialog', 'aria-modal': true, 'aria-label': t('remote.title'), onClick: onCancel },
          h('div', { className: 'dshgc-modal dshgc-modal-wide', onClick: event => event.stopPropagation() },
            h('div', { className: 'dshgc-modal-title' }, t('remote.title')),
            dialog.loading === true ? h('div', { className: 'dshgc-branch-note' }, t('branch.loading')) : null,
            dialog.error ? h('div', { className: 'dshgc-banner dshgc-banner-error' }, dialog.error) : null,
            // A failed read leaves the rows empty, and "no remotes" on top of
            // the error would be a lie: the table was never read.
            rows.length === 0 && dialog.loading !== true && !dialog.error
              ? h('div', { className: 'dshgc-branch-note' }, t('remote.none'))
              : null,
            rows.length > 0 ? h('div', { className: 'dshgc-remote-head' },
              h('span', { className: 'dshgc-remote-head-name' }, t('remote.name')),
              h('span', null, t('remote.url')),
            ) : null,
            ...rows.map((row, index) => h('div', { key: index, className: 'dshgc-remote-row' },
              h('input', {
                className: 'dshgc-remote-name',
                value: row.name,
                'aria-label': t('remote.name'),
                placeholder: row.originName === '' ? t('remote.newName') : '',
                disabled: busy,
                onChange: event => { onRow(index, 'name', event.target.value) },
              }),
              h('input', {
                className: 'dshgc-remote-url',
                value: row.url,
                placeholder: 'https://…',
                spellCheck: false,
                'aria-label': t('remote.url'),
                onChange: event => { onRow(index, 'url', event.target.value) },
              }),
              // git cannot be asked for a password mid-push here, so the account
              // is stored up front — but only where a token means anything.
              row.originName !== '' && /^https?:\/\//i.test(row.url)
                ? h('button', {
                  type: 'button',
                  className: 'dshgc-icon-button dshgc-tip',
                  title: t('remote.credential', { name: row.originName }),
                  'aria-label': t('remote.credential', { name: row.originName }),
                  'data-tip': t('remote.credential', { name: row.originName }),
                  disabled: busy,
                  onClick: () => { onCredential(row.originName) },
                }, h(KeyIcon))
                : h('span', { 'aria-hidden': 'true' }),
              h('button', {
                type: 'button',
                className: 'dshgc-icon-button dshgc-tip',
                title: t('remote.remove'),
                'aria-label': t('remote.remove'),
                'data-tip': t('remote.remove'),
                disabled: busy,
                onClick: () => { onRow(index, 'remove', '') },
              }, h(MinusIcon)),
            )),
            h('div', { className: 'dshgc-modal-actions dshgc-modal-actions-between' },
              h('button', {
                type: 'button', className: 'dshgc-secondary', disabled: busy,
                onClick: () => { onRow(-1, 'add', '') },
              }, t('remote.add')),
              h('div', { className: 'dshgc-modal-actions' },
                h('button', { type: 'button', className: 'dshgc-secondary', onClick: onCancel }, t('op.cancel')),
                h('button', {
                  type: 'button', className: 'dshgc-primary', disabled: busy || dialog.loading === true,
                  onClick: onSubmit,
                }, busy ? t('remote.saving') : t('op.confirm')),
              ),
            ),
          ),
        )
      }
      if (dialog.kind === 'stash') {
        const rows = Array.isArray(dialog.rows) ? dialog.rows : []
        const busyAction = typeof dialog.busy === 'string' ? dialog.busy : ''
        return h('div', { className: 'dshgc-modal-mask', role: 'dialog', 'aria-modal': true, 'aria-label': t('stash.title'), onClick: onCancel },
          h('div', { className: 'dshgc-modal dshgc-modal-wide', onClick: event => event.stopPropagation() },
            h('div', { className: 'dshgc-modal-title' }, t('stash.title')),
            dialog.loading === true ? h('div', { className: 'dshgc-branch-note' }, t('stash.loading')) : null,
            dialog.error ? h('div', { className: 'dshgc-banner dshgc-banner-error' }, dialog.error) : null,
            // An empty list under a failed read would claim there are no
            // stashes, so the note waits for a successful empty answer.
            rows.length === 0 && dialog.loading !== true && !dialog.error
              ? h('div', { className: 'dshgc-branch-note' }, t('stash.empty'))
              : null,
            rows.length === 0 ? null : h('div', { className: 'dshgc-stash-list' }, ...rows.map((row) => {
              const expanded = dialog.selected === row.index
              const meta = [row.branch, row.date].filter(part => typeof part === 'string' && part !== '').join(' · ')
              const ref = typeof row.ref === 'string' && row.ref !== '' ? row.ref : `stash@{${row.index}}`
              return h('div', { key: ref, className: 'dshgc-stash-row' },
                h('div', { className: 'dshgc-stash-line' },
                  h('span', { className: 'dshgc-stash-ref' }, ref),
                  h('span', { className: 'dshgc-stash-message', title: row.message ?? '' },
                    typeof row.message === 'string' && row.message !== '' ? row.message : ref),
                  meta === '' ? null : h('span', { className: 'dshgc-stash-meta' }, meta),
                ),
                h('div', { className: 'dshgc-stash-ops' },
                  h('button', {
                    type: 'button', className: 'dshgc-stash-op', disabled: busy === true || busyAction !== '',
                    onClick: () => { onStashAction(row.index, 'apply') },
                  }, t('stash.apply')),
                  h('button', {
                    type: 'button', className: 'dshgc-stash-op', disabled: busy === true || busyAction !== '',
                    onClick: () => { onStashAction(row.index, 'pop') },
                  }, t('stash.pop')),
                  h('button', {
                    type: 'button', className: 'dshgc-stash-op', disabled: busy === true || busyAction !== '',
                    onClick: () => { onStashView(row.index) },
                  }, expanded ? t('stash.hide') : t('stash.view')),
                  h('button', {
                    type: 'button', className: 'dshgc-stash-op dshgc-stash-op-danger', disabled: busy === true || busyAction !== '',
                    onClick: () => { onStashDrop(row) },
                  }, t('stash.drop')),
                ),
                expanded ? h('div', { className: 'dshgc-stash-diff-wrap' },
                  dialog.diffLoading === true
                    ? h('div', { className: 'dshgc-branch-note' }, t('stash.diffLoading'))
                    : dialog.diffError
                      ? h('div', { className: 'dshgc-banner dshgc-banner-error' }, dialog.diffError)
                      : h('pre', { className: 'dshgc-stash-diff' }, String(dialog.diff ?? '').trim() === '' ? t('stash.diffEmpty') : dialog.diff),
                  dialog.truncated === true ? h('div', { className: 'dshgc-branch-note' }, t('stash.truncated')) : null,
                ) : null,
              )
            })),
            h('div', { className: 'dshgc-modal-actions' },
              h('button', { type: 'button', className: 'dshgc-secondary', onClick: onCancel }, t('op.close')),
            ),
          ),
        )
      }
      if (dialog.kind === 'credential') {
        const enter = (event) => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          event.stopPropagation()
          onSubmit()
        }
        return h('div', { className: 'dshgc-modal-mask', role: 'dialog', 'aria-modal': true, 'aria-label': title, onClick: onCancel },
          h('div', { className: 'dshgc-modal', onClick: event => event.stopPropagation() },
            h('div', { className: 'dshgc-modal-title' }, title),
            dialog.hint ? h('div', { className: 'dshgc-modal-body' }, dialog.hint) : null,
            dialog.error ? h('div', { className: 'dshgc-banner dshgc-banner-error' }, dialog.error) : null,
            h('input', {
              className: 'dshgc-dialog-input',
              value: dialog.username ?? '',
              placeholder: t('remote.credentialField'),
              spellCheck: false,
              autoFocus: true,
              'aria-label': t('remote.credentialField'),
              onChange: event => { onField('username', event.target.value) },
              onKeyDown: enter,
            }),
            h('input', {
              className: 'dshgc-dialog-input',
              type: 'password',
              value: dialog.password ?? '',
              placeholder: t('remote.credentialSecret'),
              'aria-label': t('remote.credentialSecret'),
              onChange: event => { onField('password', event.target.value) },
              onKeyDown: enter,
            }),
            h('div', { className: 'dshgc-modal-actions' },
              h('button', { type: 'button', className: 'dshgc-secondary', onClick: onCancel }, t('op.cancel')),
              h('button', {
                type: 'button',
                className: 'dshgc-primary',
                disabled: busy
                  || String(dialog.username ?? '').trim() === ''
                  || String(dialog.password ?? '') === '',
                onClick: onSubmit,
              }, t('op.confirm')),
            ),
          ),
        )
      }
      if (dialog.kind === 'compare') {
        const data = dialog.data
        const files = data === null || data === undefined ? [] : data.files
        const ahead = data === null || data === undefined ? [] : data.aheadCommits
        const behind = data === null || data === undefined ? [] : data.behindCommits
        return h('div', { className: 'dshgc-modal-mask', role: 'dialog', 'aria-modal': true, 'aria-label': title, onClick: onCancel },
          h('div', { className: 'dshgc-modal dshgc-modal-wide', onClick: event => event.stopPropagation() },
            h('div', { className: 'dshgc-modal-title' }, title),
            dialog.loading === true ? h('div', { className: 'dshgc-branch-note' }, t('compare.loading')) : null,
            dialog.error !== '' && dialog.error !== undefined
              ? h('div', { className: 'dshgc-banner dshgc-banner-error' }, dialog.error)
              : null,
            data === null || data === undefined ? null : h('div', { className: 'dshgc-compare-summary' },
              data.ahead === 0 && data.behind === 0 ? t('compare.same') : null,
              data.ahead > 0 ? h('div', null, t('compare.ahead', { ref: data.ref, count: data.ahead })) : null,
              data.behind > 0 ? h('div', null, t('compare.behind', { base: data.base, count: data.behind })) : null,
            ),
            data === null || data === undefined || ahead.length + behind.length === 0 ? null : h('div', { className: 'dshgc-compare-commits' },
              ...[...ahead, ...behind].map(commit => h('div', { key: commit.hash, className: 'dshgc-compare-commit' },
                h('span', { className: 'dshgc-compare-hash' }, commit.hash),
                h('span', null, commit.subject),
                h('span', { className: 'dshgc-branch-sub' }, `${commit.author} ${commit.date}`),
              )),
            ),
            data === null || data === undefined ? null : h('div', { className: 'dshgc-compare-files' },
              h('div', { className: 'dshgc-branch-title' }, t('compare.files')),
              files.length === 0 ? h('div', { className: 'dshgc-branch-note' }, t('compare.noFiles')) : null,
              ...files.slice(0, 200).map(entry => h('div', { key: `${entry.status}${entry.path}`, className: 'dshgc-compare-file' },
                h('span', {
                  className: `dshgc-code dshgc-code-${({ M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'added', T: 'modified', U: 'conflict' })[entry.status] ?? 'modified'}`,
                }, entry.status),
                h('span', { className: 'dshgc-branch-text' }, entry.origPath === null ? entry.path : `${entry.origPath} -> ${entry.path}`),
              )),
            ),
            h('div', { className: 'dshgc-modal-actions' },
              h('button', { type: 'button', className: 'dshgc-secondary', onClick: onCancel }, t('op.close')),
            ),
          ),
        )
      }
      if (dialog.kind === 'push') {
        const data = dialog.data
        const commits = Array.isArray(data?.commits) ? data.commits : []
        const remotes = Array.isArray(data?.remotes) ? data.remotes : []
        const remoteBranches = Array.isArray(data?.remoteBranches) ? data.remoteBranches : []
        const targetBranch = dialog.targetBranch ?? data?.remoteBranch ?? data?.branch ?? ''
        // A typed name is only a proposal: the Host has to answer for that
        // destination before the push may run.
        const confirmedBranch = String(data?.remoteBranch ?? data?.branch ?? '')
        const unconfirmed = data !== null && data !== undefined
          && String(targetBranch ?? '').trim() !== confirmedBranch.trim()
        return h('div', { className: 'dshgc-modal-mask', role: 'dialog', 'aria-modal': true, 'aria-label': title, onClick: onCancel },
          h('div', { className: 'dshgc-modal dshgc-modal-wide', onClick: event => event.stopPropagation() },
            h('div', { className: 'dshgc-modal-title' }, title),
            dialog.loading === true ? h('div', { className: 'dshgc-branch-note' }, t('pushDialog.loading')) : null,
            dialog.error !== '' && dialog.error !== undefined
              ? h('div', { className: 'dshgc-banner dshgc-banner-error' }, dialog.error)
              : null,
            data === null || data === undefined ? null : h('div', { className: 'dshgc-compare-summary' },
              h('span', null, data.to === undefined || data.to === null || data.to === ''
                ? `${data.branch} → ${data.remote} : ${targetBranch}`
                : t('pushDialog.upTo', {
                  remote: data.remote,
                  branch: targetBranch,
                  hash: String(data.to).slice(0, 7),
                })),
            ),
            data === null || data === undefined || remotes.length <= 1 ? null : h('div', { className: 'dshgc-modal-field' },
              h('label', { className: 'dshgc-modal-label' }, t('pushDialog.remote')),
              h('select', {
                className: 'dshgc-select dshgc-dialog-input',
                value: dialog.remote ?? '',
                'aria-label': t('pushDialog.remote'),
                disabled: busy || dialog.loading === true,
                onChange: event => {
                  onField('remote', event.target.value)
                  if (typeof onPushTarget === 'function') onPushTarget({ remote: event.target.value })
                },
              },
                ...remotes.map(remote => h('option', { key: remote, value: remote }, remote)),
              ),
            ),
            data === null || data === undefined ? null : h('div', { className: 'dshgc-modal-field' },
              h('label', { className: 'dshgc-modal-label' }, t('pushDialog.targetBranch')),
              h('input', {
                className: 'dshgc-dialog-input',
                value: targetBranch,
                placeholder: data.branch,
                spellCheck: false,
                list: 'dshgc-push-branches',
                'aria-label': t('pushDialog.targetBranch'),
                disabled: busy || dialog.loading === true,
                onChange: event => { onField('targetBranch', event.target.value) },
                onBlur: () => { if (typeof onPushTarget === 'function') onPushTarget() },
                onKeyDown: event => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  event.stopPropagation()
                  if (typeof onPushTarget === 'function') onPushTarget()
                },
              }),
              h('datalist', { id: 'dshgc-push-branches' },
                ...remoteBranches.map(name => h('option', { key: name, value: name }))),
              unconfirmed ? h('div', { className: 'dshgc-branch-note' }, t('pushDialog.branchPending')) : null,
            ),
            data !== null && data !== undefined && unconfirmed !== true && data.createsBranch === true
              ? h('div', { className: 'dshgc-branch-note' }, t('pushDialog.createsBranch', { branch: targetBranch }))
              : null,
            data !== null && data !== undefined && data.rejected === true
              ? h('div', { className: 'dshgc-banner dshgc-banner-warn' },
                t(data.firstPush === true ? 'pushDialog.firstRejected' : 'pushDialog.rejected', {
                  branch: data.to === undefined || data.to === null || data.to === '' ? data.branch : (data.remoteBranch ?? data.branch),
                }))
              : null,
            data === null || data === undefined ? null : h('div', { className: 'dshgc-compare-commits' },
              h('div', { className: 'dshgc-branch-title' }, t('pushDialog.commits', { count: commits.length })),
              commits.length === 0 && data.createsBranch !== true
                ? h('div', { className: 'dshgc-branch-note' }, t('pushDialog.none'))
                : null,
              ...commits.slice(0, 100).map(commit => h('div', { key: commit.hash, className: 'dshgc-compare-commit' },
                h('span', { className: 'dshgc-compare-hash' }, commit.hash),
                h('span', null, commit.subject),
                h('span', { className: 'dshgc-branch-sub' }, `${commit.author} ${commit.date}`),
              )),
            ),
            data === null || data === undefined ? null : h('label', { className: 'dshgc-check dshgc-modal-check' },
              h('input', {
                type: 'checkbox', checked: dialog.force === true, disabled: busy,
                onChange: event => { onField('force', event.target.checked) },
              }),
              h('span', { title: t('pushDialog.forceHint') }, t('pushDialog.force')),
            ),
            h('div', { className: 'dshgc-modal-actions' },
              h('button', { type: 'button', className: 'dshgc-secondary', onClick: onCancel }, t('op.cancel')),
              h('button', {
                type: 'button',
                className: dialog.force === true ? 'dshgc-danger' : 'dshgc-primary',
                disabled: busy || dialog.loading === true || unconfirmed
                  || String(dialog.error ?? '') !== ''
                  || ((data === null || data === undefined) && typeof dialog.to === 'string' && dialog.to !== '')
                  || (data !== null && data !== undefined && data.rejected === true && dialog.force !== true),
                onClick: onSubmit,
              }, busy ? t('sync.push') : t('pushDialog.go')),
            ),
          ),
        )
      }
      // prompt and confirm share the small form.
      const options = Array.isArray(dialog.select) ? dialog.select : null
      return h('div', { className: 'dshgc-modal-mask', role: 'dialog', 'aria-modal': true, 'aria-label': title, onClick: onCancel },
        h('div', { className: 'dshgc-modal dshgc-modal-form', onClick: event => event.stopPropagation() },
          h('div', { className: 'dshgc-modal-title' }, title),
          dialog.body ? h('div', { className: 'dshgc-modal-body' }, dialog.body) : null,
          dialog.hint ? h('div', { className: 'dshgc-modal-body' }, dialog.hint) : null,
          options !== null
            ? h('select', {
              className: 'dshgc-select dshgc-dialog-input',
              value: dialog.value,
              'aria-label': dialog.label,
              onChange: event => { onField('value', event.target.value) },
            },
              ...(dialog.selectLabels === undefined || dialog.selectLabels.indexOf(String(dialog.value)) < 0
                ? [h('option', { key: '__none', value: '' }, t('prompt.none'))]
                : []),
              ...options.map((option, index) => h('option', {
                key: option, value: option,
              }, (dialog.selectLabels ?? options)[index] ?? option)),
            )
            : dialog.kind === 'confirm'
              ? null
              : h('input', {
                className: 'dshgc-dialog-input',
                value: dialog.value,
                placeholder: dialog.placeholder ?? '',
                spellCheck: false,
                autoFocus: true,
                'aria-label': dialog.label,
                onChange: event => { onField('value', event.target.value) },
                onKeyDown: event => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  // The panel's own ⌘Enter handler must not run the dialog twice.
                  event.stopPropagation()
                  onSubmit()
                },
              }),
          dialog.kind === 'tag' ? h('div', { className: 'dshgc-modal-field' },
            h('label', { className: 'dshgc-modal-label' }, t('prompt.tagMessage')),
            h('input', {
              className: 'dshgc-dialog-input',
              value: dialog.message ?? '',
              placeholder: t('prompt.tagMessage'),
              spellCheck: false,
              'aria-label': t('prompt.tagMessage'),
              onChange: event => { onField('message', event.target.value) },
              onKeyDown: event => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                event.stopPropagation()
                onSubmit()
              },
            }),
          ) : null,
          h('div', { className: 'dshgc-modal-actions' },
            h('button', { type: 'button', className: 'dshgc-secondary', onClick: onCancel }, t('op.cancel')),
            h('button', {
              type: 'button',
              className: dialog.danger === true ? 'dshgc-danger' : 'dshgc-primary',
              disabled: busy || ((dialog.kind === 'prompt' || dialog.kind === 'tag') && String(dialog.value ?? '').trim() === ''),
              onClick: onSubmit,
            }, dialog.confirm ?? t('op.confirm')),
          ),
        ),
      )
    }

    /**
     * This plugin's configuration section on its 插件 page: one switch deciding
     * where the panel sits. It writes the entry's own configuration form, so the
     * choice lands in the active profile's cordis patch, every window follows it
     * as soon as the Host commits, and clearing it falls back to the row Config.
     * @param {object} props - slot props: the dictionary reader and the form.
     * @returns {object | null} the section, or nothing while there is nothing to show.
     */
    function GitCommitSettingsCard(props) {
      const t = props.t
      const scope = props.configForm
      const subscribe = useCallback(listener => scope.subscribe(listener), [scope])
      const getSnapshot = useCallback(() => scope.getSnapshot(), [scope])
      const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      /** Placement a write is crossing the wire, or '' once none is. */
      const [pending, setPending] = useState('')
      // An entry this client cannot configure (not active, or no volatile
      // fields) leaves no trace, exactly like the panels DSH ships.
      if (snapshot.status !== 'ready') return null
      const readOnly = snapshot.writable === false
      const asPlacement = (value) => (value === 'sidebar' ? 'sidebar' : 'tab')
      const placement = asPlacement(snapshot.value?.placement)
      const shown = pending === '' ? placement : pending
      const disabled = readOnly || pending !== ''
      const overridden = Object.hasOwn(snapshot.user ?? {}, 'placement')
      const options = [
        { value: 'tab', label: t('card.placement.tab') },
        { value: 'sidebar', label: t('card.placement.sidebar') },
      ]

      return h('div', { className: 'dshgc-card' },
        h('style', null, CSS),
        h('div', { className: 'dshgc-card-head' },
          h('div', { className: 'dshgc-card-title' }, t('card.title')),
          h('div', { className: 'dshgc-card-desc' }, t('card.description')),
        ),
        readOnly ? h('p', { className: 'dshgc-card-notice', role: 'status' }, t('card.readOnly')) : null,
        h('div', { className: 'dshgc-card-field' },
          h('div', { className: 'dshgc-card-labelrow' },
            h('span', { className: 'dshgc-card-label' }, t('card.placement')),
            overridden ? h('button', {
              type: 'button', className: 'dshgc-card-reset', disabled,
              onClick: () => {
                // Clearing falls back to the deployment's own row Config.
                setPending(asPlacement(snapshot.base?.placement))
                void scope.unset('placement').finally(() => setPending(''))
              },
            }, t('card.reset')) : null,
          ),
          h('div', { className: 'dshgc-seg', role: 'radiogroup', 'aria-label': t('card.placement') },
            ...options.map(option => h('button', {
              key: option.value,
              type: 'button',
              role: 'radio',
              'aria-checked': shown === option.value,
              disabled,
              className: shown === option.value ? 'dshgc-seg-btn dshgc-seg-btn-on' : 'dshgc-seg-btn',
              onClick: () => {
                if (shown === option.value || disabled) return
                setPending(option.value)
                void scope.set('placement', option.value).finally(() => setPending(''))
              },
            }, option.label)),
          ),
          h('p', { className: 'dshgc-card-hint' }, t('card.placementHint')),
        ),
      )
    }

    /**
     * Mount the panel where the `placement` setting says: a top tab beside
     * 对话/轨迹 (`tab`, the default) or a right-sidebar tab (`sidebar`). Both
     * seats are session-scoped, so each one shows that Session's project — no
     * per-open project picking. The tab hides itself while a finished workspace
     * scan finds no repository.
     *
     * The setting has two layers and one live channel: row Config is the
     * deployment default, the user's choice on the plugin's 插件 page overrides
     * it, and either way the panel moves the moment the value changes.
     * @param {object} ctx - browser plugin context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-git-commit: dictionaries')
      const t = ctx.locale.bind(NS)
      // The generate call has to name the panel's language to the model, and
      // the locale service is the one place that answer lives.
      localeRef = ctx.locale

      ctx.inject(['sessions'], (injected) => {
        const sessions = injected.get('sessions')
        if (sessions === undefined || sessions === null) return
        sessionsServiceRef = sessions
        cwdOfSession = (id) => {
          try {
            const row = sessions.list?.getSnapshot?.()?.byId?.[id]
            return typeof row?.cwd === 'string' ? row.cwd : ''
          } catch {
            return ''
          }
        }
        // A late session-list baseline must re-run discovery for the mounted
        // view's own scan root; membership alone can lag behind it.
        injected.effect(() => sessions.list.subscribe(() => {
          for (const wake of [...viewWakeups]) wake()
        }), 'dsh-git-commit: session list wakes views')
      })

      // The Workspace registry maps each Session to its scan root; every
      // membership change re-indexes and wakes mounted tabs through their
      // next discovery read.
      ctx.inject(['workspaces'], (injected) => {
        const workspaces = injected.get('workspaces')
        if (workspaces === undefined || workspaces === null) return
        const rebuild = () => {
          try {
            indexWorkspaces(workspaces.list.getSnapshot().items ?? [])
          } catch {
            /* keep the previous map */
          }
        }
        rebuild()
        injected.effect(() => workspaces.list.subscribe(rebuild), 'dsh-git-commit: workspace membership')
      })

      /** Seat the panel should take: 'tab', 'sidebar', or null while undecided. */
      let placement = null
      /** Which seat stands, and its disposer. */
      let seat = null
      let seatOff = null
      /** Context that has the right-sidebar services, null until they arrive. */
      let sidebarInjected = null
      /** Whether the configuration form has answered once; it outranks the Host read. */
      let settingsAnswered = false

      /**
       * Mount whatever `placement` now says, moving the panel if it changed.
       * Every source funnels through here — the Host answer at boot, every
       * settings commit, and the sidebar services arriving late — so the panel
       * holds exactly one seat.
       */
      const settle = () => {
        if (placement === null || placement === seat) return
        // A switch to the sidebar waits for that seat's services: a build with
        // no right sidebar never supplies them, and `tab` must not stall on it.
        if (placement === 'sidebar' && sidebarInjected === null) return
        seat = placement
        if (seatOff !== null) seatOff()
        const off = placement === 'sidebar'
          ? mountSidebarSeat(sidebarInjected, t)
          : mountTabSeat(ctx, t)
        if (off === null) {
          seat = null
          return
        }
        seatOff = off
      }

      // The browser half never sees row Config, so it asks the Host, which
      // answers with the placement resolved from every layer beneath the form.
      void readPlacement().then((value) => {
        if (settingsAnswered) return
        placement = value
        settle()
      })

      // The entry's configuration form is the live source: it mirrors what the
      // Host resolved, and every write goes back through the Host so the profile
      // patch and all other windows follow. Injected rather than declared, so a
      // deployment without the settings service keeps working on the Host answer
      // above.
      ctx.inject(['configForms'], (injected) => {
        const form = injected.configForms.get(ENTRY_ID)
        if (form === undefined || form === null) return
        const sync = () => {
          const snapshot = form.getSnapshot()
          if (snapshot.status !== 'ready') return
          settingsAnswered = true
          placement = snapshot.value?.placement === 'sidebar' ? 'sidebar' : 'tab'
          settle()
        }
        injected.effect(() => {
          setPlacementForm(form)
          const off = form.subscribe(sync)
          return () => { setPlacementForm(null); off() }
        }, 'dsh-git-commit: placement changes')
        sync()
        registerConfigSection(injected, form)
      })

      // The right sidebar's services may not exist yet, and a build without a
      // sidebar never supplies them, so this injection only arms the sidebar
      // seat; the `tab` seat never waits on it. The external diff tab type
      // registers here too, whatever seat the panel itself takes, so the
      // 文件比对位置 setting can send the diff to the sidebar from either seat.
      ctx.inject(['sidebarRightTabs', 'sidebarRight'], (injected) => {
        const tabs = injected.get('sidebarRightTabs')
        if (tabs === undefined || tabs === null || typeof tabs.register !== 'function') return
        injected.effect(() => {
          sidebarInjected = injected
          const offDiff = registerDiffTab(injected, t)
          setDiffSeatController(injected.get('sidebarRight'))
          settle()
          return () => {
            sidebarInjected = null
            setDiffSeatController(null)
            if (offDiff !== null) offDiff()
          }
        }, 'dsh-git-commit: sidebar services')
      })
    }

    /**
     * Register the external diff tab type and its body beside the panel's own
     * registration, so a click in either seat can open the diff in the sidebar.
     * @param {object} injected - context that has the sidebar services.
     * @param {function} t - translate this plugin's dictionary.
     * @returns {function | null} disposer, or null when the seat is unavailable.
     */
    function registerDiffTab(injected, t) {
      const tabs = injected.get('sidebarRightTabs')
      const slots = injected.get('slots')
      if (tabs === undefined || tabs === null || typeof tabs.register !== 'function') return null
      if (slots === undefined || slots === null || typeof slots.inject !== 'function') return null
      const controller = injected.get('sidebarRight') ?? null
      const offType = tabs.register({
        id: DIFF_TAB_ID,
        kind: DIFF_TAB_ID,
        // A resource type, so one address deduplicates across docked panes and
        // floating windows; the params say which file or commit to show.
        patterns: [`dsh-resource://${DIFF_TAB_ID}/**`],
        canOpen: () => true,
        title: () => t('diff.tabTitle'),
      })
      const offBody = slots.inject('sidebar.right.pane.tab', () => slots.register(
        { name: 'sidebar.right.pane.tab', key: DIFF_TAB_ID },
        (tabProps) => h(GitCommitDiffTab, Object.assign({}, tabProps, { t: tabProps?.t ?? t, controller })),
      ))
      return () => {
        offBody()
        offType()
      }
    }

    /**
     * Read the placement the Host resolved, which is the only source when no
     * configuration form reaches this client.
     * @returns {Promise<'tab' | 'sidebar'>} placement; `tab` on any failure.
     */
    async function readPlacement() {
      try {
        const data = await api('config', {})
        return data?.placement === 'sidebar' ? 'sidebar' : 'tab'
      } catch {
        return 'tab'
      }
    }

    /**
     * Contribute this plugin's configuration section to its bundle page on the
     * 插件 panel. The slot pairs a page with a bundle by package name alone, and
     * the page host shows the section only once something is registered under
     * that key, so this call is all it takes; the section owns its own controls.
     * @param {object} injected - context that has the configuration form and slots.
     * @param {object} form - the shared form for the `git-commit` entry.
     */
    function registerConfigSection(injected, form) {
      injected.slots.inject('plugins.bundle.config', () => injected.slots.register({
        name: 'plugins.bundle.config',
        key: BUNDLE_PKG,
        locale: NS,
        inject: () => ({ configForm: form }),
      }, GitCommitSettingsCard))
    }

    /**
     * Mount the panel beside 对话/轨迹, as a session-scoped conversation view.
     * @param {object} ctx - browser plugin context.
     * @param {function} t - translate this plugin's dictionary.
     * @returns {function} disposer for the seat.
     */
    function mountTabSeat(ctx, t) {
      return ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: VIEW_ID,
        order: 20,
        locale: NS,
        label: () => t('panel.title'),
        // Only values, never hooks: the view seat has no standard sources.
        inject: () => ({ viewSessionId: activeSessionId() ?? '' }),
      }, (viewProps) => h(GitCommitPanel, Object.assign({}, viewProps, { seat: 'tab' }))))
    }

    /**
     * Mount the panel in DSH's right sidebar: the tab type goes to the
     * `sidebarRightTabs` registry, its body into `sidebar.right.pane.tab`, and
     * the guide entry is the start-page capsule that opens it. The caller hands
     * in a context that already has the sidebar services, because apply can run
     * long before the sidebar provides them.
     * @param {object} injected - context that has the sidebar services.
     * @param {function} t - translate this plugin's dictionary.
     * @returns {function | null} disposer, or null when the seat is unavailable.
     */
    function mountSidebarSeat(injected, t) {
      const tabs = injected.get('sidebarRightTabs')
      const slots = injected.get('slots')
      if (tabs === undefined || tabs === null || typeof tabs.register !== 'function') return null
      if (slots === undefined || slots === null || typeof slots.inject !== 'function') return null
      const offType = tabs.register({
        id: VIEW_ID,
        kind: VIEW_ID,
        title: () => t('panel.title'),
        guide: [{
          id: 'open',
          order: 30,
          title: () => t('panel.title'),
          description: () => t('guide.sidebar'),
        }],
      })
      const offBody = slots.inject('sidebar.right.pane.tab', () => slots.register(
        { name: 'sidebar.right.pane.tab', key: VIEW_ID },
        // This seat brings no locale kit, so the panel gets this plugin's
        // translator directly; a seat that does supply one keeps its own.
        (tabProps) => h(GitCommitPanel, Object.assign({}, tabProps, { seat: 'sidebar', t: tabProps?.t ?? t })),
      ))
      return () => {
        offBody()
        offType()
      }
    }

    const CSS = `
/* Fill the view band exactly: header at the top, commit box on the bottom
   edge, and the file/preview area takes every pixel in between. */
.dshgc-root{display:flex;flex-direction:column;height:100%;min-height:0;box-sizing:border-box;overflow:hidden;max-height:100%;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:var(--dsh-content-font-size,13px);line-height:1.5}
.dshgc-count{font-size:12px;font-weight:400;color:var(--dsw-alias-label-tertiary)}
.dshgc-pill{max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px}
.dshgc-pill-dim{color:var(--dsw-alias-label-tertiary)}
.dshgc-icon-button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;position:relative}
/* One hover tip for the panel, placed and clamped by useTipLayer. Its width comes
   from the text, not from the room its left offset leaves behind: an absolutely
   placed box otherwise shrink-wraps to that leftover space and wraps every two
   characters near a panel edge. It paints over every popover and never takes the
   pointer. */
.dshgc-tip-layer{position:absolute;z-index:41;width:max-content;max-width:min(280px,calc(100% - 12px));padding:4px 8px;border-radius:6px;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);font-size:11px;line-height:1.4;pointer-events:none;box-shadow:0 4px 12px rgba(0,0,0,.18)}
.dshgc-icon-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshgc-icon-button:disabled{opacity:.4;cursor:default}
/* One line above the toolbar: project picker, then the selected project's
   branch and change count, with the refresh action pushed to the right. */
.dshgc-top{display:flex;align-items:center;gap:8px;padding:10px 14px 4px;min-width:0}
.dshgc-top-grow{flex:1 1 auto;min-width:0}
.dshgc-top-label{flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px;white-space:nowrap}
.dshgc-top-sep{flex:none;width:1px;height:14px;background:var(--dsw-alias-border-l1);margin:0 2px}
.dshgc-toolbar-label{flex:none;margin-right:4px;color:var(--dsw-alias-label-tertiary);font-size:12px;white-space:nowrap}
.dshgc-toolbar{display:flex;align-items:center;gap:2px;padding:0 12px 8px 14px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:4px}
.dshgc-toolbar-sep{width:1px;height:16px;background:var(--dsw-alias-border-l1);margin:0 6px}
.dshgc-icon-button-on{color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-interactive-bg-active)}
.dshgc-settings-wrap{position:relative;display:inline-flex}
/* In the header the wrap sits at the right edge, so the popover opens leftward. */
.dshgc-settings-top .dshgc-popover{left:auto;right:0}
.dshgc-popover{position:absolute;top:30px;left:0;z-index:20;display:flex;flex-direction:column;gap:8px;width:220px;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 6px 18px rgba(0,0,0,.25)}
.dshgc-pref{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dshgc-pref input{accent-color:var(--dsw-alias-brand-primary)}
.dshgc-pref-row{justify-content:space-between;width:100%;gap:10px}
.dshgc-select-tight{min-width:0;width:120px;height:24px;font-size:11px;flex:none}
.dshgc-section{display:flex;flex-direction:column;margin-bottom:6px}
.dshgc-section-head{display:flex;align-items:center;gap:8px;padding:6px 10px;border-radius:6px;background:var(--dsw-alias-bg-layer-1);font-weight:600;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshgc-section-check{flex:none;width:13px;height:13px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dshgc-section-toggle{display:flex;align-items:center;gap:6px;flex:1 1 auto;min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dshgc-section-toggle:hover .dshgc-section-title{color:var(--dsw-alias-label-primary)}
.dshgc-dirrow{display:flex;align-items:center;gap:8px;padding:4px 6px;border-radius:6px;cursor:pointer;min-width:0;color:var(--dsw-alias-label-secondary)}
.dshgc-dirrow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-dirname{color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500}
.dshgc-dircount{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dshgc-modal-mask{position:absolute;inset:0;z-index:40;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-scrim)}
/* The conversation view adds its content-width drag handles after the views slot:
   absolute, full height, z-index 0, sitting right on top of this panel, so every
   click and wheel that landed on those two bands went to the handle instead.
   One step above them keeps the panel clickable; the handles still answer on the
   conversation tab, where this panel is not mounted. */
.dshgc-root{position:relative;z-index:1}
.dshgc-modal{width:min(360px,90%);max-height:80%;box-sizing:border-box;overflow-y:auto;overflow-x:hidden;padding:16px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);box-shadow:0 12px 32px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:10px}
.dshgc-modal-title{font-weight:600;font-size:14px}
.dshgc-modal-body{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.dshgc-modal-list{margin:0;padding-left:18px;font-size:12px;color:var(--dsw-alias-label-tertiary);max-height:160px;overflow:auto}
.dshgc-modal-more{list-style:none;color:var(--dsw-alias-label-tertiary)}
.dshgc-modal-actions{display:flex;justify-content:flex-end;gap:8px}
.dshgc-modal-field{display:flex;flex-direction:column;gap:4px;font-size:12px}
.dshgc-modal-label{color:var(--dsw-alias-label-secondary)}
.dshgc-modal-check{display:flex;align-items:center;gap:6px;font-size:12px}
/* The branch pill opens the IDEA-style popup: search, commands, branch table. */
/* The wrap stays unpositioned so the popup anchors to the panel itself: a
   narrow panel then narrows the popup instead of clipping it. */
.dshgc-branch-wrap{display:inline-flex;align-items:center;min-width:0}
.dshgc-pill-button{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:220px;padding:1px 8px;border:1px solid transparent;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}
.dshgc-pill-button:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.dshgc-pill-button:disabled{opacity:.5;cursor:default}
.dshgc-pill-open{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}
.dshgc-pill-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshgc-branch-mark{display:inline-flex;flex:none;align-items:center}
.dshgc-branch-pop{position:absolute;top:44px;left:var(--dshgc-pop-left,14px);z-index:35;display:flex;flex-direction:column;gap:1px;width:var(--dshgc-pop-width,min(460px,calc(100% - 28px)));max-height:min(440px,62%);overflow:auto;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 10px 28px rgba(0,0,0,.28)}
.dshgc-branch-pop-filter{top:var(--dshgc-pop-top,76px);width:var(--dshgc-pop-width,260px);max-height:min(360px,52%)}
.dshgc-branch-search{width:100%;box-sizing:border-box;height:28px;margin-bottom:4px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.dshgc-branch-search:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dshgc-branch-group{display:flex;flex-direction:column;gap:1px;padding-top:5px;margin-top:5px;border-top:1px solid var(--dsw-alias-border-l1)}
.dshgc-branch-group-top{padding-top:0;margin-top:0;border-top:0}
.dshgc-branch-title{padding:2px 6px;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dshgc-branch-row{display:flex;align-items:center;gap:6px;width:100%;min-width:0;box-sizing:border-box;padding:4px 6px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer}
/* Remote branches nest under a foldable remote-name folder, IDEA-style. */
.dshgc-branch-row-nested{padding-left:26px}
.dshgc-branch-remote-head{color:var(--dsw-alias-label-secondary);font-weight:500}
.dshgc-branch-remote-head .dshgc-chevron{flex:none}
.dshgc-branch-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-branch-row-open{background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-branch-row-on{color:var(--dsw-alias-brand-primary)}
.dshgc-branch-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshgc-branch-sub{flex:none;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:11px}
.dshgc-branch-badge{flex:none;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-tertiary);font-size:11px}
.dshgc-branch-badge-on{color:var(--dsw-alias-brand-primary)}
.dshgc-branch-gone{color:var(--dsw-alias-state-error-primary)}
.dshgc-branch-note{padding:6px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
/* The row's operations float in a second menu beside the list, as in IDEA. */
.dshgc-branch-more{display:inline-flex;flex:none;color:var(--dsw-alias-label-tertiary)}
.dshgc-branch-submenu{position:absolute;top:var(--dshgc-sub-top,44px);left:var(--dshgc-sub-left,100%);z-index:36;display:flex;flex-direction:column;gap:1px;min-width:220px;max-width:min(420px,calc(100% - 28px));max-height:min(440px,62%);overflow:auto;padding:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 10px 28px rgba(0,0,0,.28)}
.dshgc-branch-op{padding:4px 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;text-align:left;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshgc-branch-op:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshgc-branch-op:disabled{opacity:.45;cursor:default}
.dshgc-branch-op-danger{color:var(--dsw-alias-state-error-primary)}
/* The history row's context menu floats at the pointer, above the log. */
.dshgc-commit-menu{position:absolute;z-index:37;display:flex;flex-direction:column;gap:1px;min-width:190px;max-width:min(320px,calc(100% - 16px));max-height:min(420px,calc(100% - 16px));overflow:auto;padding:5px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 10px 28px rgba(0,0,0,.28)}
.dshgc-commit-menu-item{padding:5px 10px}
.dshgc-commit-menu-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l1)}
/* A merge or rebase that stopped halfway must be visible, not guessed at. */
.dshgc-banner-warn{display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-label-primary)}
.dshgc-banner-text{flex:1 1 220px;min-width:0}
.dshgc-modal-wide{width:min(560px,94%)}
.dshgc-modal-form{width:min(420px,92%)}
.dshgc-modal-actions-between{justify-content:space-between;width:100%}
.dshgc-dialog-input{width:100%;box-sizing:border-box;height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}
.dshgc-select.dshgc-dialog-input{max-width:none;width:100%}
.dshgc-dialog-input:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
/* The remote table: name, URL, and one remove control per row. */
.dshgc-remote-head,.dshgc-remote-row{display:grid;grid-template-columns:120px minmax(0,1fr) 30px 30px;gap:6px;align-items:center}
.dshgc-remote-head{padding:0 2px;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dshgc-remote-name,.dshgc-remote-url{height:28px;min-width:0;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.dshgc-remote-name:disabled{opacity:.6}
.dshgc-remote-name:focus,.dshgc-remote-url:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dshgc-compare-summary{display:flex;flex-direction:column;gap:2px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshgc-compare-commits,.dshgc-compare-files{display:flex;flex-direction:column;gap:2px;max-height:170px;overflow:auto;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1)}
.dshgc-compare-commit,.dshgc-compare-file{display:flex;align-items:center;gap:8px;min-width:0;font-size:12px}
.dshgc-compare-hash{flex:none;font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);color:var(--dsw-alias-brand-primary)}
/* The stash list: one row per stash, its actions, and the patch it unfolds. */
.dshgc-stash-list{display:flex;flex-direction:column;gap:6px;max-height:min(420px,60vh);overflow:auto;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1)}
.dshgc-stash-row{display:flex;flex-direction:column;gap:4px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.dshgc-stash-line{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:12px}
.dshgc-stash-ref{flex:none;font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);color:var(--dsw-alias-brand-primary)}
.dshgc-stash-message{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}
.dshgc-stash-meta{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dshgc-stash-ops{display:flex;flex-wrap:wrap;gap:4px}
.dshgc-stash-op{padding:3px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}
.dshgc-stash-op:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshgc-stash-op:disabled{opacity:.45;cursor:default}
.dshgc-stash-op-danger{color:var(--dsw-alias-state-error-primary)}
.dshgc-stash-diff-wrap{min-width:0}
.dshgc-stash-diff{margin:0;max-height:240px;overflow:auto;padding:8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;line-height:1.5;white-space:pre;tab-size:4}
/* History view: commit rows, the commit detail, and the way back from a file diff. */
.dshgc-history-row{cursor:pointer;height:26px;box-sizing:border-box}
.dshgc-graph{flex:none;display:block}
.dshgc-toolbar-history{flex-wrap:wrap;row-gap:4px}
.dshgc-filter-input{height:26px;min-width:0;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.dshgc-filter-input:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dshgc-filter-search{flex:0 1 150px}
.dshgc-filter{display:inline-flex;align-items:center;gap:2px;min-width:0}
.dshgc-filter-clear{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;padding:0;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.dshgc-filter-clear:hover{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.dshgc-filter-search::-webkit-search-cancel-button{display:none}
.dshgc-select-placeholder{color:var(--dsw-alias-label-tertiary)}
.dshgc-select-button{display:inline-flex;align-items:center;gap:6px;justify-content:space-between;cursor:pointer;text-align:left}
.dshgc-select-button-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshgc-select-button-open{border-color:var(--dsw-alias-brand-primary)}
.dshgc-select-arrow{flex:none;width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid currentColor}
.dshgc-toolbar-history .dshgc-select-tight{flex:0 1 auto;max-width:130px}
.dshgc-toolbar-history .dshgc-filter-input:not(.dshgc-filter-search){flex:0 1 110px}
.dshgc-history-hash{flex:none;font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;color:var(--dsw-alias-brand-primary)}
.dshgc-history-subject{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-primary)}
.dshgc-history-meta{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dshgc-history-note{padding:8px 10px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshgc-history-error{color:var(--dsw-alias-state-error-primary)}
.dshgc-history-more{margin:6px 10px}
.dshgc-history-back{flex:none;align-self:flex-start;margin:4px 8px 0;padding:2px 6px;border:0;background:transparent;color:var(--dsw-alias-brand-primary);font-size:12px;cursor:pointer}
.dshgc-history-back:hover{text-decoration:underline}
.dshgc-commitdetail{display:flex;flex-direction:column;gap:8px;padding:10px 12px;overflow:auto;min-height:0}
.dshgc-commitdetail-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshgc-detail-actions{margin-left:auto;display:flex;gap:6px;flex:none}
.dshgc-commitdetail-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dshgc-commitdetail-subject{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dshgc-commitdetail-body{margin:0;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap}
.dshgc-commitdetail-files{display:flex;flex-direction:column;gap:2px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1)}
.dshgc-commitfile{display:flex;align-items:center;gap:8px;min-width:0;padding:3px 6px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;text-align:left;cursor:pointer}
.dshgc-commitfile:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-commitfile .dshgc-path{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshgc-danger{height:28px;padding:0 14px;border:0;border-radius:7px;background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-foreground);font-size:13px;cursor:pointer}
.dshgc-secondary{height:28px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font-size:13px;cursor:pointer}
.dshgc-secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-secondary:disabled{opacity:.45;cursor:default}
.dshgc-select{flex:0 1 auto;min-width:120px;max-width:260px;height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px}
.dshgc-select:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dshgc-body{flex:1 1 0;min-height:0;display:flex;overflow:hidden}
.dshgc-split{display:flex;flex:1 1 0;min-height:0;min-width:0;height:100%;overflow:hidden}
.dshgc-listcol{width:var(--dshgc-list-width,clamp(240px,42%,420px));min-width:200px;min-height:0;height:100%;overflow:auto;padding:0 8px 8px;box-sizing:border-box}
.dshgc-previewcol{flex:1 1 0;min-width:0;min-height:0;height:100%;display:flex;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-base)}
/* Narrow seat (the right sidebar): the file list rides over the diff instead of beside it. */
.dshgc-narrow .dshgc-split{flex-direction:column}
.dshgc-narrow .dshgc-listcol{width:auto;min-width:0;flex:0 0 40%;height:auto;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dshgc-narrow .dshgc-list-split{display:none}
.dshgc-narrow .dshgc-previewcol{flex:1 1 0;min-height:0}
/* The diff lives in an external seat: the list owns the whole body. */
.dshgc-solo .dshgc-listcol{width:auto;min-width:0;flex:1 1 auto}
.dshgc-narrow .dshgc-solo .dshgc-listcol{flex:1 1 auto;height:auto;border-bottom:0}
/* The external diff tab: the same preview machinery in a sidebar body. */
.dshgc-difftab-body{flex:1 1 0;min-height:0;display:flex;flex-direction:column}
.dshgc-difftab-scroll{flex:1 1 0;min-height:0;overflow:auto}
.dshgc-list{display:flex;flex-direction:column;gap:1px}
.dshgc-row{display:flex;align-items:center;gap:8px;padding:3px 6px 3px 8px;border-radius:6px;min-width:0}
.dshgc-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-row-main{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:2px 2px;border:0;border-radius:4px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dshgc-row-main:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dshgc-row-open{background:var(--dsw-alias-interactive-bg-active)}
.dshgc-row-check{flex:none;width:13px;height:13px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dshgc-code{flex:none;width:14px;text-align:center;font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px;font-weight:600}
.dshgc-code-modified{color:var(--dsw-alias-state-warn-primary)}
.dshgc-code-added,.dshgc-code-untracked{color:var(--dsw-alias-state-success-primary)}
.dshgc-code-deleted,.dshgc-code-conflict{color:var(--dsw-alias-state-error-primary)}
.dshgc-code-renamed{color:var(--dsw-alias-state-business-primary)}
.dshgc-path{display:flex;align-items:center;gap:6px;min-width:0;flex:1}
.dshgc-path-dir{color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none;max-width:55%}
.dshgc-path-name{color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:0 1 auto;min-width:0}
/* The part of a committed path that the history file filter matched. The tint
   carries the signal (same shape as the word-level diff marks), the weight and
   the untouched label colour keep it readable on top of it. */
.dshgc-path-hit{font-weight:700;border-radius:3px;padding:0 2px;background:rgba(0,122,255,.3);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 34%,transparent)}
.dshgc-partial{flex:none;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary);font-size:10px;white-space:nowrap}
.dshgc-touched{flex:none;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary);font-size:10px;white-space:nowrap}
.dshgc-stat{flex:none;display:flex;gap:5px;font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11px}
.dshgc-add-stat{color:var(--dsw-alias-state-success-primary)}
.dshgc-del-stat{color:var(--dsw-alias-state-error-primary)}
.dshgc-chevron{flex:none;width:14px;height:14px;color:var(--dsw-alias-label-secondary);transition:transform .15s ease}
.dshgc-chevron-open{transform:rotate(90deg)}
.dshgc-chevron-spacer{flex:none;width:14px;height:14px}
.dshgc-preview{display:flex;flex-direction:column;flex:1 1 0;min-height:0;overflow:hidden}
.dshgc-preview-head{flex:none;display:flex;align-items:center;gap:10px;padding:6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px}
.dshgc-preview-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace)}
.dshgc-preview-stats{flex:none;display:flex;gap:6px;font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace)}
.dshgc-preview-note{flex:none;color:var(--dsw-alias-label-tertiary)}
.dshgc-preview-body{flex:1 1 0;min-height:0;overflow:auto;padding-bottom:12px}
.dshgc-preview-empty{display:flex;align-items:center;justify-content:center;height:100%;min-height:120px;padding:24px;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dshgc-preview-error{color:var(--dsw-alias-state-error-primary)}
/* Content sets the width: a long line widens the table and the pane scrolls
   sideways, the way an IDE shows a diff. */
/* Two versions side by side. The box is fixed to the pane width, so each side
   scrolls on its own and the page never scrolls sideways. */
.dshgc-diff-box{--dshgc-head-h:26px;display:flex;flex:1 1 0;min-height:0;min-width:0;width:100%;overflow:hidden}
.dshgc-pane{position:relative;display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-base)}
.dshgc-pane-scroll{flex:1 1 0;min-height:0;overflow:auto}
.dshgc-marks{position:absolute;top:var(--dshgc-head-h);bottom:8px;right:1px;width:9px;pointer-events:none;z-index:2}
.dshgc-mark{position:absolute;right:0;width:9px;height:3px;border-radius:2px;pointer-events:auto;cursor:pointer}
.dshgc-mark-add{background:var(--dsw-alias-brand-primary);opacity:.8}
.dshgc-mark-del{background:var(--dsw-alias-state-error-primary);opacity:.8}
.dshgc-mark:hover{opacity:1;height:4px}
.dshgc-pane-single{flex:1 1 0}
.dshgc-pane-head{position:relative;z-index:1;flex:none;display:flex;align-items:center;gap:8px;padding:4px 10px;font-size:11px;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap;overflow:hidden}
.dshgc-pane-title{font-weight:600;color:var(--dsw-alias-label-primary)}
.dshgc-pane-ref{min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-tertiary);font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace)}
.dshgc-pane-note{padding:12px;color:var(--dsw-alias-label-tertiary);font-size:12px}
.dshgc-pane-head-grow{flex:1 1 auto;min-width:0}
.dshgc-pane-action{flex:none;padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11px;cursor:pointer}
.dshgc-pane-action:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-pane-action:disabled{opacity:.5;cursor:default}
.dshgc-pane-action-primary{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary)}
/* The working-tree side is one contenteditable body: a block per file line
   with the diff colours on the block, and a gutter column whose numbers are
   re-painted from the body after every structural edit. */
.dshgc-edit-wrap{display:flex;align-items:flex-start;min-width:max-content}
.dshgc-gutter{flex:none;width:56px;box-sizing:border-box}
.dshgc-gutter-cell{height:18px;line-height:18px;padding-right:8px;text-align:right;color:var(--dsw-alias-label-tertiary);font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;user-select:none}
.dshgc-editbody{flex:1 1 auto;min-width:max-content;padding-bottom:12px;font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:18px;white-space:pre;outline:none;color:var(--dsw-alias-label-primary);caret-color:var(--dsw-alias-brand-primary)}
.dshgc-editline{min-height:18px;padding-right:12px}
.dshgc-editline-add{background:var(--dsw-alias-file-diff-added-bg)}
.dshgc-editline-void{background:var(--dsw-alias-bg-layer-1)}
.dshgc-editline-hunk{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary)}
.dshgc-pane-body{min-width:max-content;padding-bottom:12px;font-family:var(--dsh-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:18px}
.dshgc-line{display:flex;min-height:18px;white-space:pre;line-height:18px}
.dshgc-line-no{flex:none;width:48px;text-align:right;padding-right:8px;color:var(--dsw-alias-label-tertiary);user-select:none}
.dshgc-line-code{padding-right:12px;white-space:pre}
.dshgc-line-ctx{color:var(--dsw-alias-label-primary)}
.dshgc-line-add{background:var(--dsw-alias-file-diff-added-bg);color:var(--dsw-alias-label-primary)}
.dshgc-line-del{background:var(--dsw-alias-file-diff-deleted-bg);color:var(--dsw-alias-label-primary)}
.dshgc-line-void{background:var(--dsw-alias-bg-layer-1)}
.dshgc-line-hunk{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary)}
.dshgc-line-meta{color:var(--dsw-alias-label-tertiary)}
/* Block ticks float over the working-tree pane at their block's first row and
   scroll with it, the same way the bridge connector follows the panes. */
/* The box sits in the empty left of the line-number gutter, where a preview
   file never has more than four digits to show. */
.dshgc-hunkrail{position:absolute;left:2px;top:var(--dshgc-head-h);bottom:0;width:16px;height:0;transform:translateY(calc(-1 * var(--dshgc-scroll-y,0px)));z-index:3;pointer-events:none}
.dshgc-hunk-box{position:absolute;left:0;width:14px;height:14px;margin:0;padding:0;pointer-events:auto;cursor:pointer;accent-color:var(--dsw-alias-brand-primary)}
.dshgc-hunk-box:hover{transform:scale(1.18)}
.dshgc-splitter{position:relative;flex:none;width:8px;overflow:hidden;cursor:col-resize;background:var(--dsw-alias-border-l1);transition:background .12s ease}
.dshgc-splitter:hover{background:var(--dsw-alias-brand-primary)}
.dshgc-bridge{position:absolute;left:0;right:0;top:var(--dshgc-head-h);height:0;transform:translateY(calc(-1 * var(--dshgc-scroll-y,0px)))}
.dshgc-bridge-mark{position:absolute;left:0;right:0;background:var(--dsw-alias-brand-primary);opacity:.5;clip-path:polygon(0 0,100% 0,50% 50%,100% 100%,0 100%,50% 50%)}
.dshgc-word-del{background:rgba(229,57,53,.4);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent)}
.dshgc-word-add{background:rgba(46,160,67,.45);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent)}
/* Vertical padding only: it grows the painted box to the full 18px row
   without moving the baseline, the way an IDE tints a changed word. */
.dshgc-word{padding:2px 0}
.dshgc-empty{display:flex;flex:1 1 auto;flex-direction:column;align-items:center;justify-content:center;gap:6px;width:100%;height:100%;min-height:180px;padding:24px;text-align:center;color:var(--dsw-alias-label-tertiary)}
.dshgc-empty-mark{display:flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:12px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);margin-bottom:4px}
.dshgc-empty-title{color:var(--dsw-alias-label-primary);font-weight:600}
.dshgc-empty-body{max-width:340px;font-size:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word}
.dshgc-retry{margin-top:8px;height:26px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}
.dshgc-retry:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-loading{display:flex;flex:1 1 auto;align-items:center;justify-content:center;width:100%;height:100%;min-height:160px}
.dshgc-spinner{width:18px;height:18px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:dshgc-spin .8s linear infinite}
@keyframes dshgc-spin{to{transform:rotate(360deg)}}
.dshgc-banner{margin:0 16px 8px;padding:8px 10px;border-radius:6px;font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
.dshgc-banner-error{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);border:1px solid var(--dsw-alias-border-l2)}
.dshgc-commit{flex:none;display:flex;flex-direction:column;gap:8px;padding:10px 16px 12px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.dshgc-commit-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dshgc-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dshgc-check input{width:13px;height:13px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dshgc-commit-count{font-size:11px;color:var(--dsw-alias-label-tertiary);margin-right:auto}
.dshgc-textarea{width:100%;box-sizing:border-box;resize:vertical;min-height:60px;max-height:180px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.5}
.dshgc-textarea:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dshgc-textarea::placeholder{color:var(--dsw-alias-label-tertiary)}
.dshgc-commit-actions{display:flex;justify-content:flex-end;gap:8px}
.dshgc-ghost{height:30px;padding:0 12px;display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;cursor:pointer}
.dshgc-ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshgc-ghost:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dshgc-ghost:disabled{opacity:.45;cursor:default}
/* While the model is still writing, the sparkle breathes so the button reads as busy. */
.dshgc-generate-dot{display:inline-flex;animation:dshgc-pulse 1.1s ease-in-out infinite}
@keyframes dshgc-pulse{50%{opacity:.35}}
.dshgc-msg-wrap{position:relative;display:inline-flex}
.dshgc-msg-menu{bottom:calc(100% + 6px);right:0;left:auto;max-height:280px}
.dshgc-msg-history-item{max-width:260px;white-space:normal;line-height:1.4}
.dshgc-msg-history-empty{padding:5px 10px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dshgc-primary{min-width:132px;height:30px;padding:0 14px;border:0;border-radius:7px;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);font-size:13px;font-weight:500;cursor:pointer}
.dshgc-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.dshgc-primary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dshgc-primary:disabled{opacity:.45;cursor:default}
.dshgc-notice-bar{padding:0 16px 8px;font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
.dshgc-notice-ok{color:var(--dsw-alias-state-success-primary)}
.dshgc-notice-error{color:var(--dsw-alias-state-error-primary)}
.dshgc-notice-info{color:var(--dsw-alias-label-secondary)}
.dshgc-progress{flex:none;display:flex;align-items:center;gap:10px;padding:0 16px 10px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.dshgc-progress-label{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshgc-progress-track{position:relative;flex:1 1 auto;min-width:48px;height:2px;border-radius:2px;overflow:hidden;background:var(--dsw-alias-bg-layer-2)}
.dshgc-progress-bar{position:absolute;top:0;bottom:0;left:-35%;width:35%;border-radius:2px;background:var(--dsw-alias-brand-primary);animation:dshgc-progress 1.2s ease-in-out infinite}
/* The cancel button sits a hair smaller than the toolbar's, so the band stays one line tall. */
.dshgc-progress-cancel{flex:none;width:22px;height:22px;border-radius:5px}
@keyframes dshgc-progress{to{left:100%}}
.dshgc-hint{margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
/* The plugin's own configuration section on its 插件 page. The host wraps it in
   a bare flex section with no chrome of its own, so this brings all of it. */
.dshgc-card{display:flex;flex-direction:column;gap:10px;list-style:none;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.dshgc-card-head{display:flex;flex-direction:column;gap:2px}
.dshgc-card-title{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dshgc-card-desc{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dshgc-card-field{display:flex;flex-direction:column;gap:6px}
.dshgc-card-labelrow{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dshgc-card-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dshgc-card-hint{margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dshgc-card-notice{margin:0;padding:6px 8px;border-radius:6px;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.dshgc-card-reset{padding:0;border:0;background:transparent;color:var(--dsw-alias-brand-primary);font-size:11px;cursor:pointer}
.dshgc-card-reset:hover:not(:disabled){text-decoration:underline}
.dshgc-card-reset:disabled{opacity:.5;cursor:default}
/* Segmented control: the two seats side by side, the chosen one raised. */
.dshgc-seg{display:inline-flex;align-self:flex-start;max-width:100%;padding:2px;gap:2px;border-radius:7px;background:var(--dsw-alias-bg-layer-2)}
.dshgc-seg-btn{padding:5px 12px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;white-space:nowrap}
.dshgc-seg-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.dshgc-seg-btn:disabled{cursor:default;opacity:.6}
.dshgc-seg-btn-on{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:500;box-shadow:0 1px 3px rgba(0,0,0,.12)}
/* Comparison-area head row: the seat switcher sits at its right end. */
.dshgc-colhead{flex:none;display:flex;align-items:center;gap:8px;padding:4px 8px 0}
.dshgc-colhead .dshgc-history-back{margin:0}
/* The float header's own dock button duplicates the switcher's sidebar seat;
   hide it only on floats that carry this plugin's diff body. */
[data-dockkit-float]:has(.dshgc-difftab) [data-dockkit-float-dock]{display:none}
/* In a float, lift the seat switcher into the host header beside the close
   button. The host header is a 28px strip under 10px top padding, with 28px
   icon buttons and 6px inline-end padding (so the close button's left edge sits
   38px from the panel's right). The host wraps the tab body in a position:relative
   scroll container that starts below that header; left positioned it would anchor
   the switcher a header-height too low and clip it. Both that wrapper and the diff
   root go static so the switcher anchors to the fixed float panel itself. */
[data-dockkit-float] > div:has(.dshgc-difftab-floating){position:static}
.dshgc-root.dshgc-difftab-floating{position:static}
.dshgc-difftab-floating .dshgc-colhead{padding:0}
.dshgc-difftab-floating .dshgc-seatseg{position:absolute;top:10px;right:38px;height:28px;margin:0;padding:0;background:transparent;pointer-events:none;z-index:5}
.dshgc-difftab-floating .dshgc-seatseg-btn{pointer-events:auto}
.dshgc-seatseg{display:flex;gap:2px;align-items:center;margin-left:auto;padding:2px;border-radius:7px;background:var(--dsw-alias-bg-layer-2)}
.dshgc-seatseg-btn{display:inline-flex;align-items:center;justify-content:center;position:relative;padding:3px 6px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap}
.dshgc-seatseg-btn:hover:not(:disabled):not(.dshgc-seatseg-btn-on){color:var(--dsw-alias-label-primary)}
.dshgc-seatseg-btn:disabled{cursor:default;opacity:.6}
.dshgc-seatseg-btn-on{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-brand-primary)}
/* AI split dialog: batches, editable messages, unit move pickers. */
.dshgc-split-glyph{display:inline-flex;align-items:center}
.dshgc-commit-actions{flex-wrap:wrap}
.dshgc-split-dialog{width:min(780px,94%);height:min(680px,82%);max-height:82%;padding:14px;overflow:hidden}
.dshgc-split-head{flex:none;display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap}
.dshgc-split-heading{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
.dshgc-split-title{font-weight:600;font-size:14px}
.dshgc-split-model{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshgc-split-granularity{display:flex;align-items:center;gap:4px;margin-left:auto}
.dshgc-split-label{font-size:11px;color:var(--dsw-alias-label-tertiary);margin-right:2px}
.dshgc-split-gran{height:26px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer;white-space:nowrap}
.dshgc-split-gran:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-split-gran-on{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-interactive-bg-active)}
.dshgc-split-gran:disabled{opacity:.5;cursor:default}
.dshgc-split-body{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;padding-right:2px}
.dshgc-split-batch{flex:none;display:flex;flex-direction:column;gap:6px;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.dshgc-split-batch-head{display:flex;align-items:center;gap:8px}
.dshgc-split-batch-no{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px}
.dshgc-split-title-input{flex:1 1 auto;min-width:0;height:26px;padding:0 7px;border:1px solid transparent;border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:500}
.dshgc-split-title-input:hover:not(:disabled){border-color:var(--dsw-alias-border-l2)}
.dshgc-split-title-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-base)}
.dshgc-split-title-input:disabled{opacity:.8}
.dshgc-split-batch-count{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dshgc-split-remove{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-tertiary);font-size:15px;line-height:1;cursor:pointer}
.dshgc-split-remove:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-error-primary)}
.dshgc-split-remove:disabled{opacity:.4;cursor:default}
.dshgc-split-message{width:100%;box-sizing:border-box;min-height:44px;resize:vertical;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.45}
.dshgc-split-message:disabled{opacity:.85}
.dshgc-split-reason{font-size:11px;color:var(--dsw-alias-label-tertiary);padding:0 2px}
.dshgc-split-units{display:flex;flex-direction:column;gap:2px}
.dshgc-split-unit{display:flex;align-items:center;gap:6px;min-width:0}
.dshgc-split-unit-main{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:7px;padding:3px 6px;border:0;border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;text-align:left;cursor:pointer}
.dshgc-split-unit-main:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshgc-split-unit-main:disabled{cursor:default}
.dshgc-split-unit-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshgc-split-unit-block{flex:none;font-size:11px;color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-interactive-bg-active);padding:1px 5px;border-radius:4px;white-space:nowrap}
.dshgc-split-unit-stat{flex:none;margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.dshgc-split-unit-move{flex:none;max-width:150px;height:24px;padding:0 4px;border:1px solid var(--dsw-alias-border-l2);border-radius:5px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:11px}
.dshgc-split-empty{font-size:11px;color:var(--dsw-alias-label-tertiary);padding:4px 6px}
.dshgc-split-add{align-self:flex-start;padding:4px 10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;cursor:pointer}
.dshgc-split-add:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary)}
.dshgc-split-add:disabled{opacity:.45;cursor:default}
.dshgc-split-unassigned{flex:none;display:flex;flex-direction:column;gap:2px;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px}
.dshgc-split-unassigned-head{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dshgc-split-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1.5}
.dshgc-split-warnings{font-size:11px;color:var(--dsw-alias-label-tertiary);flex:none}
.dshgc-split-warnings summary{cursor:pointer}
.dshgc-split-warning{padding:2px 0 2px 10px}
.dshgc-split-actions{flex:none;display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding-top:2px}
.dshgc-split-error{font-size:12px;color:var(--dsw-alias-state-error-primary);line-height:1.5;flex:none}
.dshgc-split-loading,.dshgc-split-running{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary);padding:10px 2px}
.dshgc-split-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-brand-primary);animation:dshgc-split-pulse 1s ease-in-out infinite}
@keyframes dshgc-split-pulse{0%,100%{opacity:.35;transform:scale(.8)}50%{opacity:1;transform:scale(1)}}
.dshgc-split-stop{flex:none;padding:8px 10px;border-radius:7px;border:1px solid var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2)}
.dshgc-split-stop-title{font-size:12px;color:var(--dsw-alias-state-error-primary);font-weight:500}
.dshgc-split-stop-hint{font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:3px}
.dshgc-narrow .dshgc-split-unit-move{max-width:96px}
`

    return {
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
