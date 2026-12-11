# Plan：herdr-todo — 已完成聚合到单独的按需加载页面

> 协议锚点：继续、恢复或修订本任务时，须加载 `planning`（由其默认加载 `t-mode`）；未经用户本轮明示禁止 commit / push / 提 MR。

- TAPD 工作项：无
- 工蜂 issue：无
- 是否提交 MR：否
- MR 目标分支：无
- 开发分支：无

## 当前状态

- 状态：ready_for_final_review
- 当前步骤：步骤 1–8 全部完成（独立评审 PASS，复核 PASS；消除 hover 未决风险后最终状态重跑全绿）
- 当前在途：无
- 下一步：呈 Gate: Final Review

## 现状与目标

- **现状问题**：已完成/已取消的事项按组收在侧栏目录里——`mod/spaces/main.js:906` `todoLines()` 在每个 space / 未关联 / space 已不存在组末尾画「▸ 已完成 N」，`mod/agents/main.js:813` `todoLinesFor()` 在每个 agent 名下也有一份，各自的 `this.todoExpanded` 控制展开。数据来自 `mod/spaces/todo-view.js` 的 `deriveSidebar` / `deriveAgents`，`push()` 按 `CLOSED_STATUSES = ["done","cancelled"]` 分到每组 `closed` 桶。已完成的会随时间越来越多，这些目录既让侧栏不断变长，又得先找对组、再展开才能看到；用户要的是「所有已完成（不管哪个 space）在同一个地方」。
- **目标结果**：
  - Spaces 侧栏顶部多一个与「未关联」同级的「已完成」入口行，**不显示数量**，不与任何 space / agent 分组挂钩；点击打开一个单独窗口（新 key `herdr-todo-completed`），列出全库 `done` + `cancelled` 的事项（不同 space、未关联、孤儿、agent 关联、已归档的一律收在同一个列表里，行上标出完成/取消）。
  - Spaces 侧栏与 Agents 栏都不再有「▸ 已完成 N」可展开目录；侧栏与 Agents 栏的派生层不再产出 `closed` 桶，`todoExpanded` 一并删除。
  - 「按需加载」= 点入口才读账本开窗；窗口用 `gpui-base` 的 `v_virtual_list` 只渲染可见行（`on_item_click` 打开既有详情窗），窗口内沿用现有的 `watchFolder` + 10 秒兜底重读保持新鲜。
  - 点击已完成页里的一行仍能打开详情窗改状态/reopen，侧栏不显示任何已完成数量。
- **价值排序**：**所有已完成都能在一个页面找到且不丢数据 > 侧栏不再随完成量膨胀 > 常数级渲染开销 > 少写代码 > 归档机制的现状**（归档删除是延期项）。

### 已实测的技术事实（起草期关闭的假设）

| 事实 | 证据 |
|---|---|
| `v_virtual_list(id, item_count, item_sizes, get_key, render)` 从 `gpui-base` 导出，`render(range)` 只拿可见区间；行内禁止挂 handler，点击必须用 `on_item_click(key, cx)`，key 由 `get_key(index)` 给 | `mod/gpui-kit.d.ts:21364`、`:860`；仓内 mods 尚无使用先例 |
| `openOverlay` 的 `key` 是窗口身份，同 key 再开会替换已开的那个；`kind:"window"` 不自动拿键盘，Esc 由 mod 自己接 | `mod/gpui-kit.d.ts:22652`–`:22676`；`mod/main.js` 的 `detailFrame` 已实现 `track_focus` + Esc |
| 详情窗 / 快速记录窗由 `mod/main.js` 的 `Todo.init` 按 `props().detail` / `capture` 分流；`props` 只在实例创建时给定，同 mod 再开新实例不送新 props | `mod/main.js:133`–`139`、文件头说明；上次 plan 的 probe6 实测 |
| 侧栏的 `grouped()` 包装在返回给宿主的 direct children 前插入 `errorLine + head + orphanHead`，并用 `this.activeAt += pre.length` 补偿滚动下标 | `mod/spaces/main.js:1274`–`1285` |
| `mod/store.js:read()` 有 1 MiB 上限；CLI `list --all` 走 MySQL（`store.listItems`），不经过该缓存 | `mod/store.js:21`–`60`、`src/cli.js:392`–`416`、`src/store/mysql.js:188` |
| 归档是独立时间戳字段 `archived`：`applyArchive` 顺带把未完成项置为 cancelled，`deriveSidebar`/`deriveAgents` 都 `if (it.archived != null) continue`；彻底删除要动 DB `archived_at` 列、CLI、导入、同步事件等 119 处引用 | `src/rules.js:292`、`mod/spaces/todo-view.js`、`db/schema.sql:55`、`grep -rl archiv` 共 18 个文件 |
| 基线：`npm test` 235/235；`sh install.sh` + 5 个 mod 的 `herdr-app check` 是仓内真实产物验证入口 | 本会话起草期实跑；`README.md:58`–`62` |

## 改动

1. **`mod/spaces/todo-view.js`（及 `scripts/sync-core.sh` 生成的 `mod/agents/todo-view.js` 副本）**
   - 现状：`bucket()` 产出 `{open, closed}`、`push()` 按 `CLOSED_STATUSES` 分桶、`finish()` 各自 `sortItems`；`deriveSidebar` 返回 `unlinked/orphans/spaces` 三类桶，`deriveAgents` 返回每 agent 的桶。
   - 改为：桶直接是 `Array`，只收**未关闭且未归档**的事项（`!CLOSED_STATUSES.includes(it.status)`，归档项继续 `continue`）；派生出口新增 `deriveCompleted(state)` → 单个已排序数组，收 `CLOSED_STATUSES.includes(it.status)` 的**所有**事项（含已归档的，归档不再决定已完成页的筛选），按 `updated`/`closedAt` 倒序，`items` 非数组时返回 `[]`。`isDropBackToSelf` 不变。
   - `CLOSED_STATUSES` 仍是唯一口径来源；`sortItems` 用于开放桶，已完成页的排序单独按「最近关闭/更新」推导，写进该模块的注释。

2. **`mod/spaces/main.js`**
   - 删 `init` 里的 `this.todoExpanded`，删 `todoLines()` 里的「已完成 N」展开分支（改为只返回开放行的函数，或就地收窄为 `open` 数组渲染）；`todoRow` 不再需要 `src` 里为 closed 行准备的口径。
   - `grouped()` 的 `pre` 段在「未关联」之前（与「未关联」同级的顶部区）插入一行 `todo-completed-head`，文字只有「已完成」、无数量、无 ＋：`on_click` → `openOverlay({ mod: "herdr-todo", kind: "window", key: "herdr-todo-completed", width: 560, height: 620, props: { completed: true } })`。`this.activeAt += pre.length` 的补偿随之自动覆盖新插入行。
   - 孤儿组判空、`todoDropUnlinked` 投放目标、`render()` 拖拽包装都不变；新入口行**不是**投放目标（已完成页里不做拖拽改归属）。

3. **`mod/agents/main.js`**
   - 删 `todoExpanded`、`todoLinesFor()` 的「已完成 N」展开分支，只画开放行；`todoCountFor`/`todoFoldedHint` 的「还有 N 条」改为按新的开放桶计数（口径不变，只换数据结构）。

4. **`mod/main.js`（`herdr-todo` mod，第三种窗口形态）**
   - `init` 的 `mode` 从二值扩成 `capture | detail | completed`（`props().completed` 优先于 `detail` 判定）；`render` 三路分发到 `renderCompletedWindow(cx)`。
   - `completed` 形态：`focusHandle`、`load()`（读同一份 `read()`）、`watch(cx)` + 10 秒兜底、`takeFocus()` 复用既有实现；**只有这个实例在读账本**，即「打开才读」。
   - `renderCompletedWindow(t)`：`detailFrame` 同款外框（Esc 关窗、✕ 关闭、`track_focus`），头部一行「已完成」+ ✕，主体 `v_virtual_list("completed-rows", items.length, 26, (i)=>items[i].id, (range)=>…)`，`on_item_click((key)=> openOverlay(既有详情窗 props:{detail:key}))`；行画状态字形 + 完成/取消标签 + 优先级 + 标题 + 相对时间（与侧栏行同视觉语言）。载入中 / 读失败 / 空列表三个分支各自可聚焦、可关窗；读失败提示沿用 `errorText()`。
   - 已完成页只读：不复用 `mutate()`，改状态仍走既有详情窗；`spawn`/`writeError` 不为它新增路径。

5. **`tests/sidebar.test.js`**：把 `closed` 桶断言整体改写为「开放桶不含 closed、归档项不进任何桶」，并新增 `deriveCompleted` 用例：跨 space / 未关联 / 孤儿 / agent / 已归档、各 status、排序、坏输入不炸；两视图派生结果互相独立。既有 `isDropBackToSelf` 用例全保留。

6. **`tests/mod-runtime.test.js`**：新增可观察行为用例——`grouped()` 的顶部 children 里有 `todo-completed-head` 且排在「未关联」之前/同级、不含任何「已完成 N」子行；真的触发入口行的 `on_click` 断言 `s.overlays` 里 `key === "herdr-todo-completed"` 且 `props.completed === true`；`mod/main.js` 的 `completed` 形态实例化后**只在开窗时读账本**、`v_virtual_list` 的 `item_count` 等于 `deriveCompleted` 结果长度、`render(range)` 只被问可见区间、`on_item_click` 打开详情窗。两栏 `todoExpanded`/`todoLines` 的旧断言按新数据结构更新。

7. **`README.md`**：侧栏一节把「▸ 已完成 N」改为顶部「已完成」入口 + 单独窗口（不显示数量、按需加载、点行进详情窗）；Agents 栏一节删掉已完成目录的说明；「用法」补一段已完成页。归档一节的措辞补一句「已完成页会列出已归档的完成/取消事项」，与本次口径一致。

8. **`scripts/sync-core.sh`** 只在 `todo-view.js` 已列的同步链路上生效，不改脚本；`tests/sync.test.js` 的副本一致性断言继续守着 `mod/agents/todo-view.js`。`install.sh` 的 `MOD_MANIFEST` 文件清单不变（没有新文件），说明文字按需更新。

## 验证

- [x] **全库 completed 聚合口径** → `tests/sidebar.test.js` 的 `deriveCompleted` 用例：跨 space/未关联/孤儿/agent/已归档的 `done`+`cancelled` 全部出现且只出现一次，`todo`/`doing`/`blocked` 不出现；变异「漏掉已归档」「漏掉 agent 关联」「按 space 分组返回」各能捕获红。
- [x] **两栏不再有目录形式、侧栏入口存在且不显示数量** → `tests/mod-runtime.test.js` 真跑 `grouped()` / `todoLinesFor()`：children 中无 `todo-done-*` / `atodo-done-*` 与「已完成 N」文本，有 `todo-completed-head`，且它排在第一个 space 行之前；点击真的发出 `openOverlay` 的 spec。
- [x] **按需加载与虚拟列表** → `tests/mod-runtime.test.js`：`completed` 实例在开窗前不调 `read()`；开窗后喂 1000 条，断言 `v_virtual_list` 的 `item_count` 与 `get_key` 正确、`render(range)` 只返回可见区间那么多个元素、`on_item_click` 打开 `props.detail` 为对应 id 的详情窗。
- [x] **回归与真实产物** → `npm test` 全绿（最终 249/249，基线 235/235，受影响既有断言只准加强或按新口径改写，不得靠删除/放宽达成）；`sh scripts/sync-core.sh` 后副本一致；`sh install.sh` 后 5 个 mod 的 `herdr-app check` 全 passed，安装件与仓库 `cmp` 一致。
- [x] **改动后的最终代码状态**上重跑上述全部检查 → 249/249、5 个 mod `herdr-app check` 全 passed、八个安装件 `cmp` SAME；八处变异全捕获。

## 范围外与风险

- **范围外与延期项**：
  - **彻底删除归档功能**（用户已明确要，本次按人的切法另开 plan）：要动 `db/schema.sql` 的 `archived_at`、`src/store/mysql.js`、`src/cli.js` 的 `archive`/`unarchive`/`--all`、`src/import.js`、`src/sync.js` 事件、`mod/main.js` 详情窗「收起」按钮、`README.md` 与既有回归，并定已有归档项的迁移动作，共 119 处引用 / 18 个文件。不交付的影响：归档机制继续存在，已完成页不再用它筛选（原归档项会出现在已完成页），直到下一次交付删除。【本任务新增边界】
  - 不做已完成页里的搜索/筛选/分组、分页按钮、导出、拖拽改归属、快捷键入口。【维持现状 / 本任务新增边界】
  - 不做 CLI 的 `list --all` / `export` 口径改动，不动 DB 与持久化格式。【维持现状】
  - 不做本机真实点击与截图（与最近几次交付的验证范围一致），用 `tests/mod-runtime.test.js` 的真实 mod 实例 + `herdr-app check` 覆盖同一个可观察行为。【本任务新增边界】
- **关键约束**：「已完成」入口与「未关联」同级别、不显示数量；Spaces 与 Agents 两栏都不再有目录形式；点入口用单独页面，打开才读且只画可见行。
- **主要风险与应对**：
  1. **`v_virtual_list` 在仓内没有使用先例**，且行内禁挂 handler、需要容器确定高度。缓解：`on_item_click` 按 d.ts 契约用（key = item id）、外层 `flex_1().min_h(0)` 定高；`herdr-app check` 与 mod-runtime 替身断言先行验证，不靠静态走读。
  2. **同 mod 三种窗口形态共用 `props()` 分流**，`mod.json` 的 `overlay` 默认尺寸只服务 dialog；`openOverlay` 必须带 `width/height/key`。缓解：新增用例断言 spec 形状；`detailFrame` 的焦点与 Esc 口径复用而非另写一份。
  3. **`todo-view.js` 两个 mod 各一份副本**，派生数据结构改动一旦只改一边，会出现「侧栏没有已完成目录、Agents 栏还有」的半边坏。缓解：`scripts/sync-core.sh` 同步 + `tests/sync.test.js` 一致性断言 + `npm test` 全绿。

## 质量门禁

- [x] Gate: Plan Approval — 用户「批准」（2026-12-11）。
- [ ] Gate: Final Review — 批准最终结果、对照已签验证标准呈最终审查。
- [x] Gate: Code Review — 理由：改动同时触及对外可见的 UI 契约（三形态 props 分流）与已有正确性守卫（归档/closed 口径、派生层数据结构），且落在长期维护的产品代码上；由 `tdsql-cr` 独立评审，证据并入 Final Review。

## 步骤

1. [x] 派生层：`mod/completed-view.js` 为唯一口径源，`todo-view.js` 两栏副本改为开放数组 + re-export `deriveCompleted`；`sync-core.sh` 生成三份副本 → `cmp` SAME（加 `install.sh` 清单联动）。
2. [x] `mod/spaces/main.js`：删 `todoExpanded`/`STATUS_LABEL` 与目录分支，`grouped()` 的 `pre` 插入 `todo-completed-head`（无数量、非投放目标）→ 入口在「未关联」之前、activeAt 补 2 行均有运行时断言。
3. [x] `mod/agents/main.js`：删 `todoExpanded` 与目录分支，`todoCountFor` 按开放数组计数。
4. [x] `mod/main.js`：三形态分流 + `renderCompletedWindow()`（1000 条只画 4 行、`on_item_click` 开详情窗、Esc/✕/载入态/读失败/空态）。
5. [x] 测试与变异：`sidebar.test.js` 25 条、`mod-runtime.test.js` 44 条；六处变异全部被捕获（5/10/1/2/1/1 红），「开窗前就读账本」初版漏检后加强了 capture 实例不读账本的断言。
6. [x] `README.md` 侧栏 / Agents 栏 / 已完成页 / 克隆件四节同步口径；`install.sh` 清单与说明文字更新。
7. [x] `npm test` 246/246（基线 235）；`sync-core.sh` 同步；`install.sh` 后 5 个 mod `herdr-app check` 全 passed、八个安装件与仓库 `cmp` SAME。
8. [x] Gate: Code Review（`tdsql-cr`）：独立评审发现 1 项阻塞（列表区按下未 stop_propagation，window 拖动吞掉行点击）与 4 类非阻塞问题，全部修复；原 reviewer 复核结论 PASS，未决风险只剩 renderer 内 hover（已按减法删掉，与仓内唯一真实虚拟列表先例一致）。最终状态 `npm test` 249/249、5 个 mod `herdr-app check` 全 passed、八个安装件 `cmp` SAME；八处变异全捕获。
9. [x] 呈 Gate: Final Review。
