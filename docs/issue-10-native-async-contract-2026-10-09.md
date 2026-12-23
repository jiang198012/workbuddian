# Issue #10：正常模型 HTTP 通路的异步合同有界核查

日期：2026-10-09。状态：`CODE_CONFIRMED` 的静态研究；`RUNTIME_NOT_TESTED`。项目 HEAD 本轮实读为 `d241bd81ee879479322944f610a30f8061c57395`。

结论：在本机官方 WorkBuddy `5.7.7` 的已审业务模型客户端中，**未确认可沿正常模型 HTTP 通路使用的 submit → 本请求 owned ID → poll/page/event → cancel 完整合同**。目前没有足以继续实现异步适配、并安全验证其能避开现有 call 限制的证据。本结论限定于下列五个成员与局部调用链，不表示厂商全部代码或服务端都没有这类接口。

目标保持为仅安装并登录 WorkBuddy 即可从 Obsidian 沿用原账号完成正常 Agent 任务与高可用需求。已有正常 WBIPC 注册面及 conversation-engine 报告只用于排除重复研究；本轮仅核查正常模型 HTTP 通路能否取得异步请求合同。

## 实时来源和定位

安装版本由 `plutil -extract CFBundleShortVersionString raw /Applications/WorkBuddy.app/Contents/Info.plist` 实时得到 `5.7.7`，并与 ASAR `package.json` 的 `@genie/workbuddy-desktop` / `5.7.7` 交叉核对。[P@98]

以下 `X@offset` 均为成员内容的 **0-based UTF-8 字节偏移**，不是 ASAR 容器偏移。偏移由本轮静态 `fs.readFileSync` / `fs.readSync` 读取后，以 `Buffer.byteLength(source.slice(0, charOffset))` 换算；没有执行、导入或 require 厂商代码。

H、L、O、C 的公共根目录为 `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/`；P 位于 `/Applications/WorkBuddy.app/Contents/Resources/app.asar`。

| 标记 / 成员 | 本轮 SHA-256 |
| --- | --- |
| H：`cli/dist/codebuddy-headless.js` | `76b75e8513c70f696148278cf5621cd0a9bc9a8105318a451fbed7e63bae38c5` |
| L：`cli/dist/codebuddy-lite-wb.mjs` | `11707578579941ac5434c0d72180a4ef6d8dc988432d8eae62c1f9c6ed3f50de` |
| O：`cli/dist/lazy-headless/3043.f84898ec.js` | `effe85e813fdb0e0c42fc22311bbcd84f721f459f4bd0aff1a4b968811553211` |
| C：`cli/dist/lazy-headless/6848.b1474fa8.js` | `59c083a87c0ac0f6c634773eb39446767a6d537dfc7b3389f081f229027f5aa2` |
| P：`package.json` | `3d16d04197c8be6504d4d92f3c3690b3284cffac4bac734a51fb2f32350aee7c` |

C 是按业务 preload 的 chunk 引用选取的第五个成员；其局部标识搜索没有补出相关模型合同，不据此作服务端不存在的推断。

## 实际接线与容易混淆的能力

| 核查点 | 当前源码证据与含义 |
| --- | --- |
| 业务模型选择 | H 的 `getModel` 构造 `new cY.lS(client, model)`；该导出由 `ew=es.OpenAIChatCompletionsModel` 绑定。这里选的是 Chat Completions 模型，未接出异步 Responses 模型。[H@4059850、9362575、9365153] |
| 模型 HTTP 路由 | `resolveModelBaseURL` 接受配置的 `CODEBUDDY_BASE_URL`，默认产品 endpoint 加 `/v2`；`createClient` 注入 `axiosToFetchAdapter`。通用 SDK 的 Chat Completions `create` 对 `/chat/completions` 做 POST。因此已审正常模型链是 `/v2/chat/completions` 的请求/响应，而非另一个后台 job 提交链。lite 构建具有相同 baseURL 和 client 构造分支。[H@4057175、4057483、4057800；L@3470357、3470995；O@55538] |
| 结果取得方式 | adapter 按 Accept/body 判断流式请求，设置 `responseType="stream"`；等待 `requestWithConnectionRetry` 返回后将响应数据包成 `ReadableStream` / `Response`，随后在该连接上消费数据。已审分支没有先收 job ID、再按该 ID续取结果的状态转换。[H@4037650、4040800、4042950、4055250] |
| requestId 是否可续取 | adapter 发送前取当前 message ID，或新建 ID，并写入 request/conversation/message headers；trace span 和错误信息使用这些字段做关联。已审链没有用它们领取、查询或恢复服务端 job；不能把这些标识解释为 resume handle。[H@4033234、4036439、4025000、4073500] |
| 取消与重试 | 取消处理清理计时器并 `destroy()` 响应流；只有 custom local model 额外 POST `/v1/chat/completions/control` 的 stop。连接失败/请求失败重试调用 `restOperations.request`，不是查询已提交 job。不能据此承诺远端 job 取消、无重复计费或断线续取。[H@4055250、4045100、4024510] |
| SDK 的 Responses / retrieve / cancel | O 的通用 `Responses` 类确有 POST `/responses`、GET `/responses/{id}`、POST `/responses/{id}/cancel`；Chat Completions 类也有 retrieve/list。**这些只证明 bundled OpenAI SDK 的客户端方法存在**。H 的实际业务模型选择和已审 HTTP 分支没有建立 WorkBuddy 后端支持、owned ID、background 提交、分页、保留期限或授权合同，不能据此直接实现这些路径。[O@95295、55538；H@9365153、4059850] |
| `/api/v1/jobs` 是否是所需后台模型 API | H 的 `local_jobs_controller` 提交后台 worker，返回本地 job/session ID；controller 注册于 `api/v1/jobs`。`streamJob` 查找本地 job、定位 session JSONL 并读文件后发 SSE；action deps 使用本地 store/processManager。这是 CLI Gateway 的本地任务接口，没有证明同路径存在于模型业务后端，也没有改变 worker 自身的模型 HTTP 链。[H@5382983、5387014、5396961、5411400] |

`CODE_CONFIRMED`：上述业务模型选择、baseURL/client 分支、单连接 SSE 消费、发送前关联 ID、流中断取消、本地 Gateway jobs，以及通用 SDK 方法存在。`RUNTIME_NOT_TESTED`：实际模型服务是否另行支持异步接口、当前账号对这些接口的授权、自有请求隔离、取消后的服务端状态、计费和长任务行为。

## 继续实现所缺的合同

仍需正常模型业务后端的明确契约：短时间提交与 opaque request/job ID；ID 与本调用方/账号的 ownership 绑定；状态和本请求结果的有界分页或事件 cursor、续取及保留期限；按同一 ID 取消的行为与幂等语义。也需说明中断后的重复提交、重复计费和错误恢复规则。这里只列缺口，不猜测 endpoint、请求字段或服务端支持。

在本轮已授权范围内没有该合同，也不发送模型或 RPC 请求去试探 SDK 中的猜测路径，因此停止实现新的异步适配。本报告没有把现有代理的安全 relative path 与 HTTP method 支持误当成后端 API 授权，也没有把局部未找到升级为全厂商否定结论。

本轮没有读取 `~/.workbuddy` 的账户、endpoint、日志或 sessions，没有读取 demo 笔记/聊天、操作 UI、联网、咨询官方、注入宿主、伪装 renderer/builtin 或提取凭据。仅新增本文件；不修改源码、配置、版本或用户的 `CLAUDE.md` 改动，不提交、不推送、不开 issue。
