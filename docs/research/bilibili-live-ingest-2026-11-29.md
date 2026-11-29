# B 站直播发现、匿名取流与平台限制

研究日期：2026-11-29  
唯一真实验收目标：https://live.bilibili.com/59907

## 结论

MVP 推荐由 Node.js 自己调用 B 站公开页面/接口完成发现和播放地址解析，再由 FFmpeg 录制，不把 yt-dlp 或 Streamlink 作为运行时必需依赖。

原因：

- 房态与播放地址已经可由公开接口取得；目标 `59907` 的页面和接口都可匿名访问。
- yt-dlp 的 B 站直播实现也调用这两个公开接口，因此直接实现不会额外降低一层已证实的能力。
- Streamlink 当前插件也依赖公开页面或播放信息接口，并把 HLS 限制为 AVC；它适合作为对照工具，但不是本项目唯一目标所必需。
- 自己实现可以明确控制轮询频率、URL 刷新、片段边界、状态持久化和错误分类，并与本项目的恢复规则直接对齐。

实现应把“发现”和“取流”分开：

1. 监听阶段每 15 秒请求房态；目标最多两个，采用固定间隔和指数退避处理网络错误。
2. 从离线变为开播时，重新获取一次房间信息和主播信息，再请求播放信息。
3. 每次取流或重连都重新请求播放信息，不能长期复用可能过期或受限的临时 URL。
4. 优先选择实际返回的最高 AVC 档位；没有 AVC 时允许 AVC+HEVC 中的可用档位，但必须交给录制原型验证 HEVC 到 MP4 的兼容性。
5. 首选 HTTP-FLV，HLS 作为回退。FFmpeg 输出中间片段，而不是让临时 MP4 直接成为成品；结束后再无损转封装、校验和原子发布。

## 唯一目标实测

2026-11-29 16:52-17:00（Asia/Shanghai）对用户补充的直播间执行了只读采样：

| 项目 | 结果 |
|---|---|
| 用户链接 | https://live.bilibili.com/59907 |
| canonical room id | `4817762` |
| short id | `59907` |
| 主播 UID | `10850097` |
| 主播 | 独夫之心 |
| 页面标题 | `观选9合1 - 独夫之心` |
| 分区 | 知识 / 历史·人文·综合 |
| 页面响应 | HTTP 200，无需登录 |
| 采样房态 | `live_status=0`，当前离线 |
| 播放信息 | `playurl_info=null`，符合离线表现 |

可复核接口：

- 房态：https://api.live.bilibili.com/room/v1/Room/get_info?room_id=59907
- 房间初始化/短号解析：https://api.live.bilibili.com/room/v1/Room/room_init?id=59907
- 播放信息：https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=59907&protocol=0,1&format=0,1,2&codec=0,1&qn=10000&platform=web&ptype=8&dolby=5&panorama=1

以上接口不是 B 站公开承诺稳定的 SDK/API 合同；实测成功只证明当时可用。

## 方案比较

| 方案 | 发现 | 匿名取流 | URL 刷新/恢复 | 依赖与风险 | MVP 结论 |
|---|---|---|---|---|---|
| 直接调用公开页面/接口 + FFmpeg | `get_info` 返回 `live_status` 和 `live_time` | `getRoomPlayInfo` 返回 FLV/HLS、编码和实际 `current_qn` | 由本项目每次重连重新解析 | 无第三方运行时；接口是未文档化网页接口 | **首选** |
| yt-dlp | `BiliLiveIE` 先查房态 | 请求多个 qn，组合可用格式 | 可从新一轮 extract 获取新 URL | 额外可执行文件/更新渠道；仍需 FFmpeg 和本项目状态管理 | 可作诊断/后备，不设为首版必需 |
| Streamlink | 读取公开页面，回退播放信息接口 | 尝试 HTTP 流并解析 HLS，HLS 仅保留 AVC | 适合单次 stream session | Windows 分发和插件行为另需维护；当前不是直接 Windows 可执行包 | 不设为 MVP 依赖 |
| 直接手工拼接流 URL | 无 | 可单次播放 | 临时签名 URL 易失效，难以恢复 | 缺少刷新和错误分类，不适合无人值守 | 不采用 |

## 一手来源发现

### yt-dlp

当前稳定版 `2026.11.23` 的 `BiliLiveIE`：

- 把 `live_status == 0` 作为“未开播”的预期结束状态。
- 使用 `room/v1/Room/get_info` 读取标题、房间信息与开播状态。
- 使用 `xlive/web-room/v2/index/getRoomPlayInfo` 获取播放信息。
- 对多个 `qn` 请求格式，并解析 `url_info` 中的 host、base URL 和 extra 参数。
- 返回 `Referer` HTTP header。

来源：[yt-dlp BiliLiveIE](https://github.com/yt-dlp/yt-dlp/blob/2026.11.23/yt_dlp/extractor/bilibili.py#L2585-L2672)

这说明 yt-dlp 的价值主要是持续维护和现成的格式选择，不是秘密取流能力；本项目仍可直接使用同一类公开信息。

### Streamlink

当前 `master` 提交 `fb90fa321f1d285001b3a4564ff82f45d4f2ead9` 的 Bilibili 插件：

- 尝试 v1 `Room/playUrl` 的 HTTP 流。
- 从页面内嵌数据读取 HLS，失败时回退到 `getRoomPlayInfo`。
- 其 HLS schema 只保留 `codec_name == "avc"`。

来源：[Streamlink Bilibili 插件](https://github.com/streamlink/streamlink/blob/fb90fa321f1d285001b3a4564ff82f45d4f2ead9/src/streamlink/plugins/bilibili.py#L20-L231)

Streamlink 的最新 GitHub Release 为 `8.6.3`，当前发布页只列源码包，没有 Windows 二进制；因此首版直接嵌入它需要额外解决 Python/打包链路。

### FFmpeg

FFmpeg 官方协议文档确认：

- 所有网络协议可设置 `rw_timeout`，限制读写等待时间。
- HTTP 支持自定义 `headers` 与 `referer`。
- `reconnect` 可在遇到 EOF 前断线时重连。
- `reconnect_at_eof` 可把无限直播流的 EOF 当作可重连错误。

来源：

- [FFmpeg protocol options：rw_timeout](https://github.com/FFmpeg/FFmpeg/blob/fd87ea0c4c26f2fa6d178c2c9654440a135019ac/doc/protocols.texi#L47-L50)
- [FFmpeg HTTP headers / referer](https://github.com/FFmpeg/FFmpeg/blob/fd87ea0c4c26f2fa6d178c2c9654440a135019ac/doc/protocols.texi#L475-L486)
- [FFmpeg HTTP reconnect options](https://github.com/FFmpeg/FFmpeg/blob/fd87ea0c4c26f2fa6d178c2c9654440a135019ac/doc/protocols.texi#L597-L603)

即使启用 FFmpeg 自动重连，也不能依赖它复用已经失效的签名 URL。本项目仍由外层 supervisor 终止失败进程、重新获取 URL，并新建同场片段。

## 推荐实现接口

### 监听与发现

```text
poll every 15s:
  room_info = GET room/v1/Room/get_info?room_id=<canonical-or-short-id>
  if live_status == 0:
    record offline / last_poll_at
  if live_status == 1:
    GET room/v1/Room/room_init?id=<input-id> when canonical id or short id is unresolved
    GET live_user/v1/Master/info?uid=<uid> for anchor display name
    GET getRoomPlayInfo for fresh playback candidates
```

低层网络失败不应改变直播场次身份：先保留当前阶段并退避重试。连续失败超过阈值时只标记错误和状态，不能删除已录片段。

### 播放候选选择

1. 过滤无 host、base URL 或签名参数的无效项。
2. 优先 `http_stream/flv/avc`，再 `http_hls/ts/avc` 或 `fmp4/avc`。
3. HEVC 仅在 AVC 不可用时选择，并记录编码事实。
4. 使用接口实际返回的 `current_qn` 作为质量事实；请求 `qn=10000` 不能证明匿名实际取得原画。
5. 对候选 URL 做小范围 GET 或 FFmpeg 探测；403/404 时重新解析，不绕过访问控制。

### 录制与重连

- 每个连接写一个中间片段，例如 `.work/<session-id>/fragments/0001.flv`。
- FFmpeg 使用 stream copy，不重新编码。
- 设置 `rw_timeout`、输入超时和可观测的 `-reconnect` 选项。
- 连接失败后：
  1. 结束当前 FFmpeg 进程；
  2. 重新查房态；
  3. 若 `room_id` 和 `live_time` 仍属于同场，重新请求播放信息并开始下一片段；
  4. 若已离线，结束场次并收尾；
  5. 若 `live_time` 改变，结束旧场次并按新场次处理。
- 不得把仍然活跃的同一场直播静默切成多个最终成品。
- 不得把 `.partial.mp4`、中间 FLV 或未完成 concat 视为成品。

### 轮询与重试边界

- 常规房态轮询：15 秒。
- 连续网络错误：15、30、60、120 秒退避，封顶 5 分钟。
- 同一场连接刷新：立即一次，再按 2、5、15、30 秒退避。
- 403、签名过期和网络 EOF 都通过重新获取播放信息恢复。
- 验证码、登录要求、付费/地区限制、加密房间或风控挑战：停止该目标录制并记录真实错误，不绕过。

## 限制与风险

- B 站接口是网页使用接口，没有面向本项目的稳定合同；字段、风控或匿名清晰度可能变化。
- 临时播放 URL 有签名和时效，无法保证跨重启继续使用。
- 空闲时 `getRoomPlayInfo` 返回 `playurl_info=null` 是正常离线表现，不是解析器故障。
- 匿名观看不等于匿名原画；必须在开播时读取实际 `current_qn`。
- 公开页面/API 使用仍需遵守用户授权、平台条款和合理频率；首版只监听用户指定的一路，不做批量房间扫描或绕过访问控制。
- HTTP-FLV 更适合低延迟连续取流；HLS 需要正确处理分片和断线。两种都需要由真实开播验证。
- FFmpeg 自动重连可以提高单次连接韧性，但不能替代外层状态机和 URL 刷新。

## 对下游票的影响

- 「验证 B 站录制、MP4 转封装与同场合并管线」应使用直接 API + FFmpeg 作为主路径；yt-dlp/Streamlink 只作对照或后备。
- 「确定多路监听、场次边界与断线恢复规则」应以 canonical room id、`live_status`、`live_time`、session id 和片段序号共同建立场次身份；房间短号只用于用户输入。
- 当前目标 `59907` 离线，因此已经可以验收监听、短号解析、离线状态与错误分类；真实开播检测、取流、断线重连和文件产出仍必须等待同一个直播间实际开播。
- 没有用其他直播间替代真实验收，也没有下载完整直播或声称成品已验证。

