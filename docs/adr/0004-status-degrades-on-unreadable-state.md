# status 在落盘状态不可读时降级

`status` 是诊断命令，最需要它的时刻恰恰是运行环境已经出问题的时候。此前 `state.json` 一旦损坏，`JSON.parse` 的原始异常会直接冒到 CLI 顶层，命令以退出码 1 崩溃：用户拿不到磁盘容量、也拿不到 worker 是否在跑，正是最该有输出的场景。

我们决定 `status` 的三路数据源（worker 控制管道、落盘状态、工作区活跃**场次**）各自独立降级，并且把"合并三路得出 `phase` 与 `stale`"这一唯一的核心知识提成纯函数 `buildStatus`。损坏的 `state.json` 退化为"无落盘状态"，并在 `lastError` 里留下 `state_read_failed`；磁盘探测失败则给出 `availableBytes: null` 与具体 `error`。

代价是 `status` 不再用退出码区分"读到了但环境异常"与"一切正常"，这两者只能靠 `stale`、`lastError` 与 `disk.error` 判别。**有意的例外**：配置文件本身无效仍然退出码 2，因为那是用户必须修的错误。
