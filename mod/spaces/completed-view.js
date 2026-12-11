// 单独「已完成」页的唯一数据源：全库 done + cancelled，不按 space / agent 分组。
//
// 放在 mod 根目录而不放进 spaces/：那个页面由 herdr-todo mod 渲染，mod 沙箱禁止
// import 自己目录之外的文件。两栏的 todo-view.js 副本由 scripts/sync-core.sh 把
// 本文件连同派生逻辑一起生成，避免「已完成」口径出现第二份手写实现。
//
// 只做数据整形，不碰宿主 API，所以在 Node 里可直接被测试。

import { CLOSED_STATUSES, sortItems } from "./core.js";

/**
 * 两栏的开放行只有一种状态：未关闭且未归档。收成数组而不是 `{open, closed}`
 * 双桶——已完成的目录形式已删除，留着第二个桶只会诱导渲染层再长出一棵树。
 */
export function pushOpen(b, it) {
  if (it.archived != null || CLOSED_STATUSES.includes(it.status)) return;
  b.push(it);
}

export function finishOpen(items) {
  return sortItems(items);
}

/**
 * 单独「已完成」页的排序：最近动过的在上。
 *
 * 派生缓存只保留 `updated`（`normalizeState` 的字段白名单与 `src/sync.js` 的
 * `itemToCache` 都不带 `closedAt`），所以 `updated` 是这条链路上唯一可信的时间。
 * 用 `sortItems` 会把优先级排在时间前面，与「按时间翻旧账」的用法相反。
 */
export function byClosedDesc(a, b) {
  return (Number(b.updated) || 0) - (Number(a.updated) || 0);
}

/**
 * 全库已完成，刻意**不**过滤 `archived`：归档描述的是「要不要在列表里烦我」，
 * 而这个页面就是用来翻已结束的旧账的，不该让归档把其中一批事藏到只有 CLI
 * `--all` 才能找到。
 *
 * 一条事项只出现一次，与它在侧栏会出现几次（多 space）无关——这里直接遍历账本，
 * 不走 placeOf/spaceIdsOf 那条按组复制的路径。返回数组已排好序，调用方拿去当
 * `v_virtual_list` 的 item_count 与 get_key(index) 的索引表，不再做第二次排序。
 */
export function deriveCompleted(state) {
  const items = Array.isArray(state?.items) ? state.items : [];
  return items.filter((it) => it && CLOSED_STATUSES.includes(it.status)).sort(byClosedDesc);
}
