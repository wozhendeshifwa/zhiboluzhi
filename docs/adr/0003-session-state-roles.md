# 场次状态角色集中定义

**场次**的状态此前被三处代码各自解释成三个集合（`ACTIVE_STATES`、`ATTENTION_STATES`、`RECOVERABLE_STATES`），于是"这个房间是否仍被占用"、"是否需要人工关注"、"能否被收尾扫描重试"有了三个互不一致的答案，而且新增状态时很容易只更新其中一处。

我们决定由 `src/session.mjs` 的一张 `SESSION_STATE_ROLES` 表独占这份解释权，对外只暴露 `role`（`active` / `attention` / `recoverable`）与 `listSessions(outputRoot, { canonicalRoomId, role })` 一次扫描。两条不变量随之固定：**未知状态不匹配任何角色**（失败即关闭，而不是默认放行）；**`finalize_failed` 需要关注但不可被自动重试**，否则损坏场次会在每轮收尾中反复调用 FFmpeg。

代价是 `repairing`、`published`、`preserved_no_space` 等状态同时承担多个角色，表本身成为必须同步维护的单点。
