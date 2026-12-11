# activity — todo-completed-page

### [2026-12-11 10:39] Gate — 起草完成，呈 Gate: Plan Approval
- **结论/动作**：穷尽追问锁定五件事：两栏的「已完成 N」目录都删；单独页收 `done`+`cancelled`（含已归档，归档不再决定该页筛选）；「彻底删除归档功能」按用户选定的切法另开 plan；按需加载＝打开才读 + `v_virtual_list` 只画可见行；不提 MR。起草期实测 `v_virtual_list`/`on_item_click` 的 d.ts 契约、`openOverlay` 的 key 语义、归档共 119 处引用/18 个文件，基线 `npm test` 235/235。
- **证据**：`.agent/todo-completed-page/plan.md`「现状与目标」「改动」「验证」

### [2026-12-11 10:41] Gate — Plan Approval 获批
- **结论/动作**：用户明确「批准」，按合同连续执行至 Gate: Final Review，中途不汇报阶段进展；不提 MR，故不创建开发分支。
- **证据**：`.agent/todo-completed-page/plan.md`「质量门禁」「步骤」

### [2026-12-11 10:52] Result — 实现与验证完成，246/246 绿，六处变异全捕获
- **结论/动作**：`mod/completed-view.js` 成为「已完成/开放行」口径的唯一事实源，三份同目录副本由 `sync-core.sh` 生成；两栏删掉目录与 `todoExpanded`，侧栏 `pre` 新增 `todo-completed-head`，`mod/main.js` 扩成三形态并新增 `v_virtual_list` 页面。`npm test` 246/246（基线 235）、5 个 mod `herdr-app check` 全 passed、八个安装件 `cmp` SAME。六处变异全部被捕获；初版「开窗前就读账本」漏检，补上 capture 实例不读账本的断言后转红。
- **证据**：`.agent/todo-completed-page/plan.md`「验证」「步骤」；`tests/sidebar.test.js`、`tests/mod-runtime.test.js`、`tests/sync.test.js`

### [2026-12-11 11:20] Pivot — 独立评审发现阻塞项，按根因收敛排序口径
- **结论/动作**：`tdsql-cr` 首轮判 NEEDS_CHANGES：已完成页列表区没拦按下，`kind:"window"` 会把行点击当拖窗口，核心交互不可靠。在 `completed-scroll` 加 `stop_propagation` 并补变异捕获用例。另一项「按最近结束排序」原本依赖 `closedAt`，但派生缓存的 `normalizeState` 白名单与 `itemToCache` 都不带该字段——原假设 → 真实数据里永远走 0/updated → 改为只按 `updated` 并同步注释/README/测试，不扩缓存格式。同时清掉死 re-export、测试死代码与文档口径矛盾。
- **证据**：`mod/main.js` `completed-scroll`、`mod/completed-view.js` `byClosedDesc`、`tests/mod-runtime.test.js`「列表区按下被拦住」用例；八处变异全捕获，最终 `npm test` 249/249

### [2026-12-11 11:40] Result — 复核 PASS，最终状态全绿
- **结论/动作**：原 reviewer 复核判 PASS，首轮阻塞项已消除、修复未引入新缺陷。按减法删掉虚拟列表 renderer 内的 `hover`（仓内唯一真实先例不挂、d.ts 未保证可用），消掉最后一条未决风险；同步修正测试注释与用例标题。最终 `npm test` 249/249、`install.sh` 后 5 个 mod `herdr-app check` 全 passed、八个安装件 `cmp` SAME。
- **证据**：`.agent/todo-completed-page/plan.md`「验证」「步骤」；`mod/main.js` `completed-scroll` 与 `renderCompletedWindow`

### [2026-12-11 11:45] Gate — Final Review 获批，已提交并推送
- **结论/动作**：用户「批准，直接提交并push」；提交 `d67c2f6`（17 个文件，993 插入 / 254 删除）并推送 `origin/main`，工作区干净。任务关闭。
- **证据**：`git show --stat d67c2f6`；`.agent/todo-completed-page/plan.md`「质量门禁」「当前状态」
