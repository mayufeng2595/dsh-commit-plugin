# 里程碑

> 本文件是功能迭代的唯一计划源：新任务先归入对应里程碑，完成后勾选复选框，并在
> `CHANGELOG.md` 的 `## [未发布]` 追加一条用户能感知的说明。里程碑内任务全部完成后发版：
> 把 changelog 该段改名为 `## [x.y.z] - YYYY-MM-DD`，`package.json` 的 `version` 对齐，
> 并把下面的里程碑标题标注为已发布。
>
> 缺口来源：2026-12-03 对照 IDEA 提交视图的功能排查（基于 0.2.0）。

**每个任务的通用验收**：提交类改动跑 `npm test`（admission → smoke → client-smoke → render）；
新增 Host 接口在 `test/smoke.mjs` 补场景，新交互在 `test/client-smoke.mjs` / `test/render.mjs`
补断言；新文案同步 `client.js` 的 zh/en 两张 i18n 表；新接口同步两份 README 的路径列表。

## 0.3.0 — 历史与提交增强（已发布 2026-12-07）

目标：补齐 README「限制」承认缺失的主干能力，并把 Host 已支持、UI 未暴露的参数接出来。

- [x] **历史视图（log）**：提交历史面板，列出当前分支的提交（复用 Host `logRange`，
      index.js:2341），点提交看说明与文件差异。验收：smoke 新增 `log` 接口场景；
      render 断言历史列表与提交详情渲染。（2026-12-03 完成：`log`/`show` 接口 + `preview` 带
      `rev` 的只读提交 diff，SMOKE9 与 render 历史断言全绿；已随 0.2.1 提前发布）
- [x] **amend（修改上次提交）**：提交框加「修改上次提交」勾选，`commitOf` 增加 amend
      参数（`git commit --amend`），amend 时允许沿用上次说明。验收：smoke 覆盖
      amend 后 HEAD 变化且工作区勾选逻辑不变。（2026-12-07 完成：SMOKE10 amend 段）
- [x] **cherry-pick / revert**：从历史视图的提交行发起，冲突时走现有横幅的继续/中止。
      验收：smoke 覆盖干净拣选与冲突两条路径。（2026-12-07 完成：`cherryPick`/`revert` 接口 +
      提交详情操作排；SMOKE10 覆盖干净、冲突、abort 三态）
- [x] **reset 到提交**：历史视图提交行提供 soft / mixed / hard 重置，hard 必须二次确认。
      验收：smoke 覆盖三种模式对索引与工作区的影响。（2026-12-07 完成：`reset` 接口 +
      模式下拉与 hard 二次确认；SMOKE10 覆盖三模式与非法参数）
- [x] **暴露 force push**：`pushOf` 已支持 `force`（--force-with-lease）与指定 `remote`
      （index.js:1758-1787），UI 加推送对话框：列出将推送的提交、目标远程、强推开关。
      验收：client-smoke 断言参数传递；smoke 覆盖 force-with-lease 被拒场景。（2026-12-07 完成：
      `push` 带 `preview` 只读预览；render 断言对话框参数回写；SMOKE7 既有 lease 被拒场景仍绿）
- [x] **暴露 squash merge**：`mergeOf` 已支持 `squash`（index.js:2266），合并入口加选项。
      验收：smoke 覆盖 squash 合并后不产生提交、改动留在暂存区。（2026-12-07 完成：合并改为
      带 squash 选项的确认框；SMOKE10 覆盖 staged 不落库与 abort 退回工作区）
- [x] **杂项**：排查仓库根 `[object Object]` 空目录的产生原因并清理（疑似对象被字符串化
      当路径用）。不进 changelog。（2026-12-07 完成：空目录已删除；插件源码中未找到把对象
      拼进路径的调用点，疑为早期调试版本遗留，后续如复现再查）

## 0.4.0 — 部分暂存与提交说明辅助（已发布 2026-12-08）

目标：补上与 IDEA 提交视图差距最大的两块。

- [x] **hunk 级部分暂存**：diff 视图按改动块勾选，只提交选中的块，替代现在「部分暂存文件
      按工作区完整内容提交」的行为。验收：smoke 覆盖同文件两块只提交其一；
      render 断言块级勾选交互。（实现决策 2026-12-08：勾选状态不落真实索引——commit 带
      `hunks` 参数时走临时索引（GIT_INDEX_FILE 副本 + `git diff -U0` 选中块 + `git apply
      --cached --unidiff-zero`），无 pathspec 直接提交临时索引，真实索引与工作区全程不动；
      块粒度取「连续改动行」，与 git 的 hunk 边界以行区间重叠对齐。
      2026-12-08 完成：`commitOf` 接 `hunks` + `hunkSelectionOf`/`hunksPatchOf`；面板
      `renderHunkRail`/`toggleHunkBlock`/`hunksPayloadOf`，全块取消报 `nothing-to-commit`、
      块号失效报 `stale-hunks`、与 amend 互斥报 `hunks-amend`；SMOKE12 覆盖两块取其一 +
      既有 staged 不被裹入 + 索引/工作区不动，render 断言 rail 与载荷；两份 README 已同步。）
- [x] **最近提交说明历史**：提交框旁的历史下拉，列出本项目最近用过的说明（按项目存储，
      与现有草稿机制一致）。验收：client-smoke 断言存取与回填。
      （2026-12-08 完成：按项目存 localStorage、去重封顶 20 条；存取与回填断言落在
      `test/render.mjs`——client-smoke 只做挂载/落位，不渲染面板 DOM，纯函数在 render 里测）
- [x] **AI 生成提交说明**：Host 端按选中文件的 diff 调模型生成说明，面板一键填入；
      生成失败不阻塞手动输入。验收：smoke 覆盖生成接口与失败降级；文案进 zh/en 表。
      （与 0.6.0 的「拆分方案接口」共用同一个 llm 调用封装，先做本条可为其铺路。
      2026-12-08 完成：新增 `generate` 接口，走 `ctx.get('llm')`（不注入，逐请求取）+
      `lowestReasoningEffort` + `streamTextOf`；无模型 503 `llm-unavailable`、流失败/无产出
      502 `generate-failed`；面板按钮可重复点击中止（AbortController），填入后仍可手改；
      zh/en 文案齐；SMOKE11 覆盖六条降级路径。llm 封装即 0.6.0 拆分接口的共用底座。）

## 0.5.0 — 文件操作与冲突 / 暂存 / 标签管理（已发布 2026-12-08）

目标：补齐日常高频的周边操作。

- [x] **文件行右键菜单**：加入 `.gitignore`、复制路径、查看该文件历史（依赖 0.3.0 历史视图）。
      验收：render 断言菜单项；smoke 覆盖 gitignore 追加不重复。（2026-12-08 完成：菜单含复制文件名/
      全磁盘路径、回滚、删除、添加到 .gitignore、提交历史，按文件状态给项；新增 `unstage`/`gitignore`
      两个接口，已暂存新增文件的「回滚」走取消暂存；文件历史复用 `log` 的 `path` 筛选并自动打开最新
      一条的该文件 diff；render 断言四种状态的菜单项与 gitignore 转义，SMOKE1 覆盖 unstage/gitignore
      与 400 分支；顺带把路径筛选命中的文件名在提交详情里高亮）
- [x] **冲突解决辅助**：冲突文件提供「采用我方 / 采用对方」一键操作（`git checkout --ours/--theirs`
      + 暂存），三方合并视图视工作量另议。验收：smoke 覆盖两种采纳后状态可提交。（2026-12-08 完成：
      新增 `resolve` 接口，按 `side` 结算一侧；那一侧删除了文件时改走 `git rm` 暂存删除。文件右键菜单
      给冲突文件加两项。顺带修掉合并冲突后无法提交的两处：合并中点提交不再带 pathspec（git 拒绝部分
      提交），横幅「继续」改用 `git commit --no-edit`（原来 `merge --commit` 必然报 MERGE_HEAD）。
      SMOKE3 覆盖我方、对方、modify/delete 与三条错误分支，render 断言菜单项。）
- [x] **stash 列表管理**：列出全部 stash（Host 已返回数量），支持选择性 apply / pop / drop /
      查看内容，替代现在只操作最近一条。验收：smoke 覆盖多条 stash 的选择性恢复。（2026-12-08 完成：
      `stash` 接口加 `list` / `show`，并让 apply / pop / drop 接受 `index`；分支弹层的「恢复暂存…」
      打开列表弹层，行内可查看补丁、应用、弹出、删除（删除先确认）。SMOKE3 覆盖两条暂存按序号
      应用/弹出/删除与非法序号，render 断言列表、展开与忙碌锁。）
- [x] **标签管理**：新建标签（含附注标签）、删除标签、推送标签；分支弹层的标签行加二级菜单。
      验收：smoke 覆盖创建/删除/推送三条路径。（已在 0.3.0 随「远程分支与标签管理」实现：创建含
      附注说明、删除只删本地、按远程推送、标签行二级菜单齐全；smoke 的 tag 段与 render 的
      branchActions 断言已覆盖，本次只是核对并补勾。）

## 0.6.0 — AI 拆分提交（已发布 2026-12-09）

目标：解决「攒了一批改动才提交，一次 commit 说不清」的痛点——AI 分析待提交内容，
拆成多个批次，用户在确认框里核对每批的文件与说明后逐批落库。

已定决策（2026-12-07 评审）：
- AI 走 Host 直调 `ctx.llm`（方案 A），不走 Agent 会话路线；
- 拆分粒度到 hunk 级，同文件混两个主题的改动一并拆开提交；
- 粒度做成配置项，文件级 / hunk 级由用户自选。

- [x] **Spike：llm 通道验证**：Host 侧 `inject: ['webServer', 'llm']`，最小接口喂固定
      diff 调 `ctx.llm.stream`，确认调用契约（provider/model 默认值取法、AbortSignal
      取消、超时行为）与 JSON 输出解析方式。不进 changelog。
      （0.4.0 的 `generate` 已把通道跑通并覆盖在 SMOKE11：`ctx.get('llm')` 逐请求取、
      `agentDefaultModel.currentSelection()` 取默认模型、`resolveModelInfo` 取最低推理档、
      `AbortController` 超时、`text-delta` 拼装；0.6.0 的 JSON 解析在其上做容错提取。）
- [x] **hunk 解析基建**：把现有 unified diff 解析（index.js `parseUnifiedRows`）扩展为可
      回写：按选中块用 `git apply --cached` 生成部分暂存索引，工作区不动。是拆分与
      0.4.0「部分暂存」的共同底座。验收：smoke 覆盖同文件两块只暂存其一、重命名文件
      整块处理。
      （0.4.0 已完成临时索引回写；本次抽出 `zeroHunksOf` 统一 -U0 解析并给每块生成稳定
      `key`，供串行执行器在 HEAD 移动后重新找块；SMOKE12 覆盖两块取其一、重命名整块。
      顺带修掉块级提交后真实索引仍停在旧 blob、面板显示成「已暂存」的问题：现在只把本次
      提交涉及的路径回写成新 HEAD，其它暂存内容和整个工作区不动。）
- [x] **拆分方案接口**：新增 `POST split-plan`：复用 `statusOf` + 逐文件 diff → 组装
      prompt（分级截断：全文 → 头部片段 → 仅文件名+numstat，总预算进配置）→ 调模型 →
      返回 `{ batches: [{ title, message, files | hunks, reason }], warnings }`；解析失败
      降级为单批（等价现在的整体提交）。粒度按配置项取文件级或 hunk 级。
      验收：smoke 覆盖干净拆分、非法 JSON 降级、超大 diff 截断三条路径。
      （2026-12-09 完成：只读接口，返回 `granularity/model/budget/files/batches/unassigned/
      warnings`；模型答案按实际发送的改动集校验，未知路径、越界块号、重复分配进 `warnings`，
      没人认领的进 `unassigned`，无法解析时整批降级；SMOKE13 覆盖文件级、hunk 级、非法
      JSON、模型漏项和 4000 字符预算截断。没走 `inject: ['llm']`，沿用 0.4.0 的逐请求
      `ctx.get('llm')` 以便无模型部署干净返回 503。）
- [x] **批次确认弹层**：提交旁加「AI 拆分提交」按钮 → 调 `split-plan`（loading 可取消，
      走现有 cancel 机制）→ 弹层内批次列表（标题与说明可编辑）+ 文件/hunk 勾选，支持
      批次间移动、移出所有批次、删整批；点文件复用 preview 看 diff。确认是唯一落库入口，
      永不自动提交。验收：client-smoke 断言参数传递；render 断言弹层渲染与移动交互。
      （2026-12-09 完成：面板底部新增按钮与整层弹窗；loading 用 AbortController 取消；
      每批标题/说明可改，每个文件或改动块用下拉在批次间移动或移出到「未分配」，可删整批、
      加空批；点单位复用 `openPreview`。载荷与移动逻辑是纯函数，render 断言弹层结构、
      下拉数量、未分配区、粒度标记和缺说明时禁用提交；client-smoke 只做挂载，参数传递
      断言落在 render 的 `splitPayloadOf`。）
- [x] **串行执行器**：按确认后批次逐个提交——文件级复用 `commit`（pathspec 提交），
      hunk 级走「`git apply --cached` 部分暂存 → `git commit`（不带 pathspec）」。
      每批执行前 re-status，文件状态变了暂停供选择（重新分析/跳过/照常）；任一批失败即停，
      报告进度并可续跑。验收：smoke 覆盖预置 staged 文件不被误提交、中途失败停止后续批。
      （2026-12-09 完成：新增 `split-commit`，逐批 `pendingOf` 复核；hunk 批先用块 `key`
      把计划里的块号翻译成当前 diff 的块号，再走既有 `commitHunksOf`。失败返回
      `{ commits, stopped, remaining, status }` 而不是抛错，弹层据此提供「继续剩余批次 /
      跳过这一批 / 重新分析」。SMOKE14 覆盖预置 staged 不误提交、中途失败不跑后续批、
      续跑、hunk 两批先后落库与过期 key 停下。）
- [x] **配置项**：拆分粒度（文件级 / hunk 级，默认文件级）、分析预算（diff 字符上限）、
      生成语言跟随界面。同步 README / README_en 的设置说明。
      （2026-12-09 完成：`splitGranularity` 默认 `file`、`splitBudgetChars` 默认 24000
      （下限 4000、上限 200000）；弹层可临时切换粒度并重新分析；语言由面板按当前界面
      传给 Host。两份 README 的配置表、接口路径和内部说明已同步。）

## 待排期（Backlog）

暂不承诺版本，按需求热度升入上面的里程碑。

- [ ] 交互式 rebase（squash / 重排 / edit）。
- [ ] blame / annotate（行级归属）。
- [ ] Agent 只读工具：`git_status` / `git_diff`（现在只有 `git_commit`）。
- [ ] Agent 拆分入口：注册 `git_split_preview` 只读工具，让用户在对话里直接说
      「帮我把改动拆成几个提交」，复用 0.6.0 的 split-plan 逻辑，确认后仍走面板弹层。
- [ ] 三方合并视图（若 0.5.0 冲突辅助不够用）。

## 已发布

- **0.6.0**（2026-12-09）：AI 拆分提交（文件级 / 改动块级，确认后逐批提交），以及块级提交后
  索引跟随新 HEAD、拆分块 key 不受行号偏移影响的修复。
- **0.5.0**（2026-12-08）：推送对话框可改远端分支名（改完确认，远端无同名分支或无冲突才放行）、
  冲突文件一键采用我方/对方、stash 按序号应用/弹出/删除；顺带修掉合并冲突后无法提交。
- **0.4.0**（2026-12-08）：按改动块部分提交、最近提交说明历史、AI 生成提交说明，
  外加文件行右键菜单与若干交互修复（该菜单原属 0.5.0，随本版一起发出）。
- **0.3.0**（2026-12-07）：修改上次提交、拣选/还原/重置与提交右键菜单、推送对话框与强推、
  压缩合并、远程分支与标签管理。
- **0.2.1**（2026-12-03）：提交历史视图（分支示意图、日志筛选、只读提交 diff）与弹框交互修复；
  即 0.3.0 里程碑的历史视图任务提前发布，其余任务仍在 0.3.0 内进行。
- **0.2.0**（2026-12-01）：远程操作进度横条与取消、双栏词级 diff 与连接形状。
- **0.1.1**（2026-11-30）：接口准入校验。
- **0.1.0**（2026-11-27）：首个版本，提交面板主干。
