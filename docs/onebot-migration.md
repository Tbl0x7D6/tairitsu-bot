# Milky → OneBot v11 迁移说明

本文记录把项目对外通信协议从 Milky（`https://milky.ntqqrev.org/`）整体迁移到
OneBot v11（`https://github.com/botuniverse/onebot-11`）的完整改动、映射关系、配置项变更、
验证方式与已知边界。传输层为项目内自研实现（`src/onebot/transport.ts`），不依赖任何第三方 OneBot SDK。

## 1. 迁移结论与分层

```
QQ
 │  OneBot v11（自研传输：单一正向 WebSocket，动作靠 echo 关联）
 ▼
src/onebot/transport.ts      ← 传输：自研 WebSocket 客户端（连接、动作、事件分发）
src/onebot/{inbound,actions,outbound,cq}.ts
 │  内部事件/端点模型（fraq kernel 的既有契约）
 ▼
src/app.ts / tools / preprocess / memory / obs ...
```

- **对外线路协议已整体切换为 OneBot v11**：进程不再连接 Milky 的 `/api/<endpoint>` 与
  `/event`，而是连接 OneBot v11 实现的正向 WebSocket；动作（`{action, params, echo}`）与事件
  共用这一条连接，实现侧无需开启 HTTP API。
- **传输层为自研实现**：`src/onebot/transport.ts` 自己实现握手等待、echo 关联、每次动作超时、
  事件串行分发与关闭语义，不引入任何 OneBot SDK；`package.json` 只有 `ws`、`@types/ws`
  作为**测试**依赖（用于起本地 WebSocket 服务端）。
- **未修改 node_modules**：项目内没有任何 patch/override；`git ls-files node_modules` 为空、
  无 `patches` 配置。

- **框架内核未替换**：`@fraqjs/fraq` 0.14.0 是 Milky-native 框架（`Context`、插件、`Session`、
  `Router`、`plugin-ai` 的 XML 渲染、`plugin-message-store`、`plugin-mock` 全部以 Milky 数据模型
  为类型），其 `MilkyClient` / `MilkyEventSource` 是可注入接口，迁移以「替换传输层」实现：
  `Context.fromClient(client)` + client 自带 `start()` 作为事件源。
- 适配层是**唯一**的协议翻译点，业务代码（门控、prompt 渲染、工具、记忆、观测）零改动，
  这也是「功能行为不变」的可验证前提：原有 111 个测试全部原样通过。

## 2. 受影响文件清单

新增（协议层）：

| 文件                      | 作用                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `src/onebot/transport.ts` | `WebSocketTransport`：自研 OneBot v11 传输（连接守卫、`{action, params, echo}` 关联与超时、事件串行分发、失败归一化、`closed` 语义） |
| `src/onebot/types.ts`     | OneBot v11 线路类型：事件、动作响应信封、消息段、动作参数                                                                            |
| `src/onebot/cq.ts`        | CQ 码解析/序列化（历史消息响应仍可能是 CQ 字符串）                                                                                   |
| `src/onebot/util.ts`      | ID 归一化（number/string 兼容）、TTL 缓存                                                                                            |
| `src/onebot/inbound.ts`   | OneBot v11 事件 → 内核事件（`message_receive` / `message_recall` / `group_nudge` …）                                                 |
| `src/onebot/outbound.ts`  | 内核出站消息段 → OneBot v11 消息段 / 合并转发 node；`file://` → `base64://`                                                          |
| `src/onebot/actions.ts`   | 端点映射表：内核 endpoint 名 → OneBot v11 action + 参数/响应字段转换                                                                 |
| `src/onebot/client.ts`    | `callApi`/`start` 桥接（endpoint → action，事件 → 内核事件）                                                                         |
| `src/onebot/index.ts`     | `createOneBotContext()`，把适配层装进 `Context`                                                                                      |

修改（入口、配置与依赖）：

| 文件                              | 变更                                                                                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json` / `pnpm-lock.yaml` | devDependencies 新增 `ws`、`@types/ws`（仅传输层集成测试用）；无第三方 OneBot SDK 运行时依赖                                                                                                      |
| `src/index.ts`                    | `Context.fromUrl(baseUrl, { accessToken })` → `createOneBotContext(config.onebot, { reconnect })`                                                                                                 |
| `src/config.ts`                   | 新增 `OneBotConfig` / `RawOneBotConfig`；`onebot.wsUrl/accessToken/timeoutMs/connectTimeoutMs/groupInfoTtlMs/reconnect`；旧字段（`baseUrl`/`accessToken`/`onebot.httpUrl`）显式报错并给出迁移提示 |
| `config.example.json`             | 顶层 `baseUrl`/`accessToken` → `onebot` 配置块（仅 WebSocket）                                                                                                                                    |
| `README.md`                       | 协议描述、架构图、配置示例、「Protocol (OneBot v11)」小节                                                                                                                                         |

新增测试：

| 文件                            | 覆盖                                                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/onebot-transport.test.ts` | 真实 `ws` 服务端 + 自研传输：连接与 access_token、echo 动作关联、事件透传、动作超时、失败信封 → 错误、不可达时 `start()` 拒绝、`stop()` 关闭并拒绝挂起动作                     |
| `test/onebot-client.test.ts`    | 注入假传输：endpoint→action 映射、错误传播、事件转换、`Context` 端到端接线                                                                                                     |
| `test/onebot-actions.test.ts`   | 发送、合并转发（`message` 键 + `messages` 回退）、历史、撤回、群管理、成员信息、文件上传/下载、资源刷新、poke 回退、转发消息两种返回形状、NapCat stranger 字段、未实现端点报错 |
| `test/onebot-inbound.test.ts`   | 群/私聊/临时会话事件、引用解析、群资料缓存与降级、戳一戳、撤回、全员禁言、心跳/自身回显过滤                                                                                    |
| `test/onebot-cq.test.ts`        | CQ 码解析/转义/非法码/序列化回环                                                                                                                                               |
| `test/onebot-config.test.ts`    | 新配置默认值、合并、token 规整、旧字段拒绝、非法值校验                                                                                                                         |

未改动（行为保持）：`src/app.ts`、`src/tools/**`、`src/preprocess/**`、`src/memory/**`、
`src/obs/**`、`src/commands/**`、`src/message-store/**` 全部保持原实现与原先的端点调用名。

## 3. 事件对应关系

| Milky 事件（内核 `event_type`）                   | OneBot v11 来源                                               | 字段映射                                                                                                                                                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `message_receive`（群）                           | `post_type=message` + `message_type=group`                    | `peer_id←group_id`、`sender_id←sender.user_id`、`message_seq←message_seq ?? message_id`、`time←time`、`segments←message`、`group_member←sender{user_id,nickname,card,role,title}`、`group←get_group_info(group_id)`（带 TTL 缓存） |
| `message_receive`（好友）                         | `message_type=private` + `sub_type=friend/other`              | `peer_id←user_id`、`friend{nickname←sender.nickname, sex←sender.sex}`                                                                                                                                                              |
| `message_receive`（临时会话）                     | `message_type=private` + `sub_type=group`                     | `message_scene="temp"`（`App.handle` 原本就丢弃该场景，行为不变）                                                                                                                                                                  |
| `message_recall`                                  | `post_type=notice` + `notice_type=group_recall/friend_recall` | `message_scene`、`peer_id←group_id 或 user_id`、`message_seq←message_id`、`operator_id`                                                                                                                                            |
| `group_nudge`                                     | `notice_type=notify` + `sub_type=poke` 且带 `group_id`        | `group_id`、`sender_id←user_id`、`receiver_id←target_id`，`display_*` 置空                                                                                                                                                         |
| `friend_nudge`                                    | `notice_type=notify` + `sub_type=poke` 无 `group_id`          | `user_id←target_id ?? user_id`、`is_self_send/is_self_receive` 由 `self_id` 推导                                                                                                                                                   |
| `group_admin_change`                              | `notice_type=group_admin`                                     | `is_set←sub_type=set`                                                                                                                                                                                                              |
| `group_member_increase` / `group_member_decrease` | `notice_type=group_increase/group_decrease`                   | `operator_id`、`invitor_id←operator_id`                                                                                                                                                                                            |
| `group_mute` / `group_whole_mute`                 | `notice_type=group_ban`                                       | `user_id=0` → 全员禁言（`is_mute←sub_type=ban`）；否则 → 单人禁言（`duration`）                                                                                                                                                    |
| `group_file_upload`                               | `notice_type=group_upload`                                    | `file{id,name,size}`                                                                                                                                                                                                               |
| `friend_request`                                  | `post_type=request` + `request_type=friend`                   | `initiator_id←user_id`、`comment`                                                                                                                                                                                                  |
| `group_join_request`                              | `request_type=group` + `sub_type=add`                         | `initiator_id←user_id`、`notification_seq=0`（OneBot 无通知序号）                                                                                                                                                                  |
| `group_invited_join_request`                      | `request_type=group` + `sub_type=invite`                      | `target_user_id←self_id`                                                                                                                                                                                                           |
| `bot_offline`                                     | `meta_event=lifecycle` + `sub_type=disable/disconnect`        | `reason←sub_type`                                                                                                                                                                                                                  |
| （忽略）自身回显                                  | `post_type=message_sent`                                      | 内核无对应事件；自消息由 `OutgoingMessageStorePlugin` 通过 `get_message` 补写                                                                                                                                                      |
| （忽略）心跳                                      | `meta_event=heartbeat`                                        | 仅作为连接存活信号                                                                                                                                                                                                                 |

传输层把实现推送的事件原样交给 `inbound.ts`：不带 `echo` 的 JSON 帧按
`post_type=message/notice/request/meta_event` 分类；带 `echo` 的帧按动作响应处理（`status` /
`retcode` / `data`）。

消息段映射（入站）：

| OneBot v11 段                         | 内核段                                                                     | 备注                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `text`                                | `text`                                                                     | `message_format=string` 时由 `cq.ts` 解析；数组格式原样透传            |
| `at`（`qq=all`）                      | `mention_all`                                                              |                                                                        |
| `at`                                  | `mention{user_id, name:""}`                                                | OneBot 无 @ 显示名                                                     |
| `face`                                | `face{face_id, is_large:false}`                                            |                                                                        |
| `reply`                               | `reply{message_seq, sender_id, sender_name, time, segments}`               | 通过 `get_msg` 反查被引用消息（TTL 缓存 5 分钟），失败则 `sender_id=0` |
| `image`                               | `image{resource_id←file, temp_url←url, width/height=0, summary, sub_type}` | OneBot 事件不带宽高                                                    |
| `record` / `video`                    | `record` / `video`                                                         | 同上，`duration=0`                                                     |
| `file`                                | `file{file_id, file_name←name, file_size, file_hash}`                      |                                                                        |
| `forward`                             | `forward{forward_id←id}`                                                   | `title/preview/summary` 由 `get_forward_msg` 决定                      |
| `json` / `xml` / `markdown` / `mface` | `light_app` / `xml` / `markdown` / `market_face`                           | 未知段直接丢弃（避免破坏 XML 渲染）                                    |

## 4. 接口对应关系

| 内核 endpoint（Milky 名）                         | OneBot v11 action                                           | 参数映射                                                     | 响应映射                                                                                                                |
| ------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `get_login_info`                                  | `get_login_info`                                            | —                                                            | `uin←user_id`、`nickname`                                                                                               |
| `get_user_profile`                                | `get_stranger_info`                                         | `user_id`                                                    | `nickname←nickname ?? nick`、`qid←qid ?? uid`、`age/sex/level/country/city/school`，`bio←longNick ?? sign`，`remark=""` |
| `get_group_info`                                  | `get_group_info`                                            | `group_id`、`no_cache`                                       | `group{group_name, member_count, max_member_count}`                                                                     |
| `get_group_member_info`                           | `get_group_member_info`                                     | `group_id`、`user_id`、`no_cache`                            | `member{...}`，`level←level`、`shut_up_end_time←shut_up_timestamp`                                                      |
| `get_group_member_list`                           | `get_group_member_list`                                     | `group_id`、`no_cache`                                       | `members[]`                                                                                                             |
| `send_group_message`                              | `send_group_msg`（含转发段时 `send_group_forward_msg`）     | `message[]` 段转换、`auto_escape=false`                      | `message_seq←message_id`、`time=本地时间`                                                                               |
| `send_private_message`                            | `send_private_msg`（含转发段时 `send_private_forward_msg`） | 同上，`user_id`                                              | 同上                                                                                                                    |
| `recall_group_message` / `recall_private_message` | `delete_msg`                                                | `message_id←message_seq`                                     | `{}`                                                                                                                    |
| `get_message`                                     | `get_msg`                                                   | `message_id←message_seq`                                     | 反序列化为内核消息（场景/peer 取自调用参数）                                                                            |
| `get_history_messages`（群）                      | `get_group_msg_history`                                     | `group_id`、`message_seq←start_message_seq`、`count←limit`   | `messages[]` 反序列化                                                                                                   |
| `get_history_messages`（私聊）                    | `get_friend_msg_history`                                    | `user_id`、`message_seq`、`count`                            | 同上                                                                                                                    |
| `get_forwarded_messages`                          | `get_forward_msg`                                           | `id←forward_id`（规范），失败回退 `message_id`               | 兼容两种返回：`{data:{nickname,content,time}}` 节点形，以及 NapCat 的「消息形」`{sender{nickname,card}, message, time}` |
| `get_resource_temp_url`                           | `get_image` → 回退 `get_record`                             | `file←resource_id`                                           | `url`                                                                                                                   |
| `send_group_nudge`                                | `group_poke` → 回退 `send_poke`                             | `group_id`、`user_id`                                        | `{}`                                                                                                                    |
| `send_friend_nudge`                               | `friend_poke` → 回退 `send_poke`                            | `user_id`                                                    | `{}`                                                                                                                    |
| `set_group_name`                                  | `set_group_name`                                            | `group_name←new_group_name`                                  | `{}`                                                                                                                    |
| `set_group_member_mute`                           | `set_group_ban`                                             | `duration`                                                   | `{}`                                                                                                                    |
| `set_group_whole_mute`                            | `set_group_whole_ban`                                       | `enable←is_mute`                                             | `{}`                                                                                                                    |
| `kick_group_member`                               | `set_group_kick`                                            | `reject_add_request`                                         | `{}`                                                                                                                    |
| `upload_group_file`                               | `upload_group_file`                                         | `folder←parent_folder_id`、`name←file_name`、`file←file_uri` | `file_id`（NapCat 该动作无返回，落空字符串）                                                                            |
| `upload_private_file`                             | `upload_private_file`                                       | `name←file_name`、`file←file_uri`                            | 同上                                                                                                                    |
| `get_group_file_download_url`                     | `get_group_file_url`                                        | `group_id`、`file_id`                                        | `download_url←url`                                                                                                      |
| `get_private_file_download_url`                   | `get_private_file_url`                                      | `user_id`、`file_id`                                         | `download_url←url`                                                                                                      |

出站消息段映射：

| 内核段                             | OneBot v11 段                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text` / `mention` / `mention_all` | `text` / `at{qq}` / `at{qq:"all"}`                                                                                                                 |
| `face`                             | `face{id}`                                                                                                                                         |
| `reply`                            | `reply{id←message_seq}`                                                                                                                            |
| `image` / `record` / `video`       | `image{file}` / `record{file}` / `video{file}`；`file://` 先读盘转 `base64://`                                                                     |
| `forward`                          | `send_*_forward_msg` 的 node 列表：`user_id`（字符串）、`nickname←sender_name`、`time`（字符串）、`content[]`；`prompt`/`summary` 附在首个 node 上 |
| `light_app`                        | `json{data}`                                                                                                                                       |

## 5. 需要同步调整的配置项

| 变更       | 旧                                                 | 新                                                                                           |
| ---------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 协议地址   | `baseUrl`（Milky HTTP）→（上一版）`onebot.httpUrl` | **删除**：动作与事件共用一条 WebSocket，只保留 `onebot.wsUrl`（默认 `ws://127.0.0.1:3001/`） |
| 鉴权       | `accessToken`                                      | `onebot.accessToken`（以 `?access_token=` 传给实现）                                         |
| 动作超时   | 无 / `onebot.timeoutMs`（HTTP）                    | `onebot.timeoutMs`：每次动作（echo）的超时，默认 15000                                       |
| 连接守卫   | 无                                                 | `onebot.connectTimeoutMs`：等待 WebSocket open 的上限，默认 15000                            |
| 群资料缓存 | `onebot.groupInfoTtlMs`                            | 同名字段保留（默认 600000）                                                                  |
| 断线重连   | `onebot.reconnect`                                 | 保留；socket 关闭/连接失败后由框架 registry 按 `{initialDelayMs,maxDelayMs}` 退避重连        |

旧字段会显式报错，避免静默连到错误端点：

```
config.json: baseUrl/accessToken 已迁移到 OneBot v11 配置块 onebot.wsUrl / onebot.accessToken
config.json: onebot.httpUrl 已移除：动作与事件共用一条 WebSocket，请只配置 onebot.wsUrl
```

实现侧（NapCat / LLOneBot / go-cqhttp 等）需要开启：**正向 WebSocket 服务**、`access_token`
与配置一致。HTTP API 服务不再需要。其余配置（`bot.nudgeOnTrigger`、`tone.*`、`messageStore.*`、
`security.*`、`obs.*` 等）无需改动。

## 6. 验证迁移完成的方式

自动化（全部在本仓库可复现）：

```bash
pnpm typecheck      # tsc --noEmit + tsc --noEmit -p tsconfig.test.json
pnpm test           # 22 个测试文件 / 161 个用例
pnpm web:test       # 前端未受影响，回归确认
pnpm build          # tsc + web 构建
```

判定标准：

1. 既有 111 个用例全部通过 → 业务行为（门控、prompt、工具、记忆、观测、tone、审计）未变。
2. `test/onebot-*.test.ts` 全绿 → 事件转换、端点映射、CQ 解析、**自研传输**（`ws` 服务端
   与 echo 关联）、`Context` 接线均按 OneBot v11 语义工作。
3. `test/onebot-config.test.ts` 全绿 → 配置迁移与校验按预期生效，旧字段被拒绝。

真实联调（部署环境）：

1. 起一个 OneBot v11 实现，开启正向 WebSocket + access token。
2. `config.json` 填 `onebot.wsUrl` / `onebot.accessToken`，`pnpm dev`。
3. 日志应出现 `onebot-v11-websocket connected` 与 `[tairitsu] bot started, selfId=<QQ号>`（`get_login_info` 生效）。
4. 冒烟清单：私聊文本触发 → 回复并引用原消息；群内 @机器人 → 回复；引用机器人消息回复 → 触发；
   群内戳一戳机器人 → 按 `nudgeReplies` 权重回一句；长回复（超过 `tone.forwardThreshold`）→ 合并转发；
   `bot.nudgeOnTrigger=true` → 触发后先戳一次；`security.auditEnabled=true` 且被拦截 → 只回表情；
   工具 `send_image` / `send_file` / `recall_group_message` / `get_recent_messages` / `get_forwarded_messages` 可用；
   观测面板（`obs`）记录完整 `run.*`、`reply.*`、`interaction.nudge` 事件。

## 7. 协议适配层与未覆盖的边界情况

**适配层位置**：`src/onebot/`，其中 `transport.ts` 是自研传输（连接守卫、echo 关联、
每次动作超时、事件串行化、错误归一化），`inbound.ts` / `actions.ts` / `outbound.ts` 负责字段翻译。
上层仍以 Milky 形状的事件/端点名调用，这是 `@fraqjs/fraq` 的框架契约；真正上线到线路上的
每个字节都是 OneBot v11。

**已覆盖的差异处理**：

- 引用消息：OneBot 的 `reply` 段只带 `id`，内核的 `isReplyToBot()` 需要 `sender_id`，
  因此入站时用 `get_msg` 反查并做 5 分钟缓存；反查失败降级为 `sender_id=0`（等同"无法判定"，
  不会误触发、也不会丢消息）。
- 群资料：OneBot 消息事件不含群名，用 `get_group_info` 按 `groupInfoTtlMs` 缓存补齐；
  拉取失败时用占位值（`group_name=""`），不影响回复链路。
- 文件/图片：`file://` 引用统一转 `base64://`，避免实现端与 bot 不同机/不同容器时路径失效
  （代价是请求体变大，大文件上传受实现侧限制）。
- 启动顺序：动作与事件共用一条 WebSocket，而它只在 `ctx.start()` 时连接，因此
  `get_login_info()` 排在 `ctx.start()` 之后；`App` 同时从每个事件的 `self_id` 学习自身账号，
  启动窗口内到达的事件不会被当成"别人发的消息"误处理。
- 动作失败：传输层把 `status=failed` 或 `retcode∉{0,1}` 的响应归一化为
  `OneBot v11 action <name> failed with retcode <n>: <message>`，上层（tone/工具/记忆）
  沿用原有错误处理与降级路径。
- 连接生命周期：传输层用 open/error/close + `connectTimeoutMs` 判定连接结果，失败即抛错让
  框架 registry 退避重连；连接关闭时挂起的动作会被立即拒绝，避免请求悬挂。
- 合并转发：先用 OneBot 规范字段 `messages` 承载 node 列表，失败再回退部分实现使用的
  `message`；`prompt`/`summary` 附在首个 node 上。
- 转发内容：`get_forward_msg` 在不同实现下返回「node 形」或「消息形」，适配层两种都接受。

**未覆盖 / 已知差异**：

- 只支持正向 WebSocket（自研传输的能力边界）：反向 WebSocket、HTTP POST 事件上报、
  HTTP API 传输均不支持。
- 未映射端点（`actions.ts` 末尾列表）调用会抛 `OneBot v11 适配层未实现 endpoint ...`：
  包括表情回应（OneBot v11 无标准 `send_group_message_reaction`）、群公告、群精华、群文件列表/文件夹、
  好友/群请求审批、`set_group_member_admin`、`mark_message_as_read` 等。这些端点当前业务代码均未调用。
- `poke` 不是 OneBot v11 标准动作，按 `group_poke`/`friend_poke` → `send_poke` 顺序尝试，实现都不支持时
  `bot.nudgeOnTrigger` 与戳一戳回复会失败（已被 `try/catch` 捕获，只记日志与 `interaction.nudge.ok=false`）。
- `recall_group_message` 用 `delete_msg`；OneBot 只有 `message_id`，因此内部 `message_seq` 与
  `message_id` 视为同一标识（go-cqhttp/NapCat 均满足；若某实现的 `message_id` 非单调递增，
  历史排序与 `get_message_context` 的 seq 语义会退化）。
- 自研传输不改变报文：`message_format=string` 的事件与动作响应（如
  `get_group_msg_history` 的 `messages`）都由 `cq.ts` 解析，因此该模块是必需而非兜底。
- 入站图片/语音/视频缺少宽高与时长（OneBot 事件不提供），XML 渲染里这些属性为 `0`；
  合并转发段的 `title/preview` 也不再由发送方指定（改由实现侧生成）。这些只影响 prompt 文本的细节，
  不改变业务行为。
- 群临时会话（`private` + `sub_type=group`）被映射为 `temp` 场景，`App.handle` 仍然直接丢弃，
  与迁移前一致（项目不支持临时会话）。
- 自身消息回显（`message_sent`）不转换为事件；自消息仍由 `OutgoingMessageStorePlugin` 调 `get_message` 落库，
  若实现不提供 `get_msg` 则落库失败并只记日志（迁移前依赖 Milky 的 `get_message`，行为等价）。
- `onebot.groupInfoTtlMs` 生效期间群改名不会立刻反映到 prompt 中（最多滞后一个 TTL）。
- 少数实现（NapCat 系）的扩展动作（`group_poke`、`get_image`、`get_*_file_url`、
  `upload_*_file`、`get_forward_msg` 的 `message_id` 参数）在其它实现上可能不存在；适配层已给出
  `send_poke`、`id`/`message_id`、`messages`/`message` 等回退，但仍建议在目标实现上跑第 6 节的
  冒烟清单。
