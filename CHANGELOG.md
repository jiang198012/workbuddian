# Changelog

## 2.7.2 — 2026-12-01

**登录引导**：首次安装或更新后，如果确认连不上 AI 应用，输入框上方会出现一行灰色小字，点开可以看登录或设置步骤。

### 新增

- **登录引导**：分四种情况给出步骤：没找到可用的应用、CodeBuddy 没登录、WorkBuddy 连不上、Hermes 没准备好。步骤默认收起，不弹窗；提示始终只占一行，放不下的文字会省略。CodeBuddy 没登录时，可以直接打开现有的登录窗口；其他情况可以点「重新检测」。
- **什么时候显示**：只有确认连不上，并且能判断原因时才显示。正在检测或回复、当前会话最后一条是报错，或正在询问是否改用 Hermes 轻量版时，都不显示。
- **什么时候消失**：连上后自动消失；点 × 后，两个面板一起关闭。这两种情况下，这个版本都不再显示。记录只保存在这台电脑上，不随库同步，也不会导出；CodeBuddy 和 Hermes 分开记录。
- **登录方法**：在设置的「后端连接」里点「登录方法」旁的「查看」，可以随时查看 CodeBuddy CLI、WorkBuddy 和 Hermes 的登录或设置方法。

### 变化

- **Windows 会优先使用 npm 安装的官方 CodeBuddy CLI**：以前认不出它。如果同时装了 WorkBuddy，又没有填写「CodeBuddy 路径」，更新后会从 WorkBuddy 改用官方 CLI，可能需要先登录。想继续用 WorkBuddy，就在「CodeBuddy 路径」里填它的内置 CLI，例如 `C:\Program Files\WorkBuddy\Resources\app.asar.unpacked\cli\bin\codebuddy`。

### 修复

- **Windows 认不出 npm 安装的官方 CLI**：从 2.6.19 开始，自动查找会漏掉它。没有 WorkBuddy 时，装好后仍会提示找不到 CLI；手动填写 `codebuddy.cmd` 时，也不能一键登录。现在能认出来；自动找到后会直接用 Node 运行包里的脚本，安装路径带空格也能启动。
- **填写的 CLI 路径已失效**：Windows 的 `.cmd` 和没有扩展名的脚本不存在时，以前会当成原因不明的启动失败。现在会明确提示找不到 CLI，并显示登录引导。

### 验证与限制

- `npm test`：65 套件、1066 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。比 2.7.1 多 53 项测试。
- Windows 11：
  - 用本地假包模拟官方 CLI，通过 npm 安装，再用插件源码在 Node 里测试查找、启动和引导判断，18 项全部通过。没装时提示没找到、用 npm 装好后重新检测能连上的完整流程也通过。
  - 在独立的 Obsidian 1.15.1 里测试登录引导界面，33 项检查全部通过。CLI 都是模拟的，没有连接真实的应用。
  - 这次测试发现，聊天区很窄时提示文字会竖着排，之后改了一条样式。改完后没有在 Windows 的 Obsidian 里重测，只在 macOS 上测过。
- macOS：
  - 最终版本在独立的 Obsidian 1.13.7 里测过登录引导，34 项检查全部通过，包括路径失效时的提示；中英文的 4 种提示在 5 种宽度（127–320 像素）下共 40 种组合，都只占一行。没登录、登录成功和 WorkBuddy 连不上用模拟的 CLI 测试；Hermes 用不存在的命令和没有服务的本机端口测试；「重新检测」后连上用的是真实的官方 CLI。
  - 最终版本用真实的官方 CLI 回归了自动标题、停止和停止后继续发送，全部通过。修复前的版本第一次测停止时，因测试用的主面板被关闭而中断，原因没有查到；最终版本测试时没有再出现。
- 已知问题：在 Windows 上手动填写带空格的 `.cmd` 路径，仍会启动失败。可以把路径留空，让插件自动查找。聊天区特别窄（约 40 像素）时，提示里的链接和 × 会被截断，这时输入框也无法正常使用；拉宽面板即可。
- 未验证：英文界面的完整流程（只检查过提示的显示宽度）；真实的登录窗口和官方 CLI 真的没登录时的情况；在 Windows 上安装并登录真实的官方 CLI；真实的 WorkBuddy 和 Hermes；在 Windows 上用 npm 以外的方式安装的官方 CLI。

## 2.7.1 — 2026-12-01

**权限、停止和数据安全**：修复在 Mac 和 Windows 上全面测试发现的问题。Hermes 轻量版改为确认后才启用，停止按钮只停对应的会话，退出 Obsidian 时会结束插件启动的官方 CodeBuddy CLI。

### 变化

- **Hermes 轻量版需要确认**：本机 Hermes CLI 无法使用时，不再自动改用轻量版，发送消息会继续尝试 ACP。轻量版连得上时，面板顶部会说明风险，点「改用轻量模式」才会切换；重新加载插件，或修改 CLI 路径、Gateway 地址后，需要重新确认。轻量版由 gateway 执行工具，不弹批准卡，插件拦不住。手填的远程 gateway 仍直接使用轻量版。
- **Gateway 地址留空就是本机**：自动发现的地址不再存进设置。旧版存下的地址和当前发现的相同时，会自动清空。`0.0.0.0`、`[::]` 和 `[::1]` 一律按本机处理。
- 内置命令 `/status` 在官方 CLI 下没有结果，已从补全中移除；手动输入仍会转给 CLI。

### 修复

- **权限**：
  - 会话选择「默认」或「计划」时，不再受全局「完全访问」影响。
  - Hermes 的操作被拒绝后，这一轮会停止，不能再改用终端命令写文件。
  - 切到别的会话后，原会话的批准请求会直接拒绝，不再一直等到超时。
  - 新版 CLI 的计划卡能正常显示「按此执行」。
- **停止**：
  - 切换会话后，「停止」仍只停正在生成的会话，不影响另一个面板。
  - 停止后可以马上继续发送。
  - 还没有正文就停止时，显示「（已停止）」，不再提示「无响应」。
- **会话**：
  - 两个面板同时发送不再卡住。
  - 生成时切换会话或刷新界面，回复不再丢失；快速切换会话时，消息不再混在一起。
  - 重试、重新生成和编辑重发会保留附件。
  - 子代理失败后不再吞掉主代理的正文，并行子代理的输出也不再记错。
- **数据**：
  - 设置和会话同时保存时，不再互相覆盖。
  - 内联编辑只写回原来的选区，原文变了就不写，并给出提示。
  - 开关 MCP 服务器时，不再清空 URL 型服务器的配置。
  - 导入无关的 JSON 时，不再重置设置。
- **CLI**：
  - 官方 CodeBuddy CLI 改在 Vault 目录启动，能找到库里的 Skill 和自定义命令。
  - 关闭 Obsidian 窗口时，会结束插件启动的官方 CLI。Windows 上会结束整个进程树，关闭窗口时可能多等约 0.6 秒。
  - Windows 上停用插件、重启 CLI、修改 CLI 路径或启动超时，也不再留下旧的 CLI 进程。
  - 插件管理改用和聊天相同的方式启动 CLI，修复 Mac 上从访达、程序坞打开 Obsidian 时找不到 Node，以及 Windows 上的启动失败。
- **命令与引用**：自定义命令会出现在补全中；使用 CRLF 换行的 Skill 和命令文件能正确读取描述；`/命令` 不再把附件误显示为已发送。`@stats` 能统计标签，也可以和 `@[[笔记]]` 一起使用。
- **自动标题**：首条消息发出后，当前标签会马上更新。标题会去掉「会话标题：」等前缀，以及末尾多余的「会话标题」等说法；对单独的「标题」只做保守处理，避免误删正常标题。
- **其他**：
  - 修复「搜索会话」命令、取消置顶后的排序、同名笔记导出和富文本粘贴。
  - 重置或导入设置后，已打开的面板会马上更新。
  - 修复代码块重复的复制按钮、折叠箭头方向、工具图标、用量预警条，以及主面板会话列表的位置。
  - 修复 Hermes 设置检测结果过期、「测试连接」可能启动 gateway、轻量版延迟结束，以及英文界面里的分叉错误提示。

### 验证与限制

- `npm test`：64 套件、1013 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。比 2.7.0 多 145 项测试。
- 较早的修复版做过完整回归：Mac 113/113、Windows 111/111。之后的修改只做了针对性测试。
- 停止、标签和退出等后续修改，在 macOS 的独立 Obsidian 里用官方 CodeBuddy CLI 2.177.1 测过：停止按钮的 3 种情况、停止后立刻继续发送、回复途中切换会话、标签和停止提示都正常。较早的合并版测过 1 次和 Cmd+Q 相同的退出方式，CLI 没有残留。最后一次修改只涉及自动标题末尾的「标题」，这次的最终构建没有在 Obsidian 里测。
- 自动标题末尾的「标题」：重放 39 条真实模型输出，只改了需要处理的 2 条。修改后又请求了 18 条，没有误删，但都没有出现这个后缀。标题末尾偶尔还会多出「会话」，可以手动改名。
- Hermes 的确认流程在 macOS 上用真实 Hermes 测过；Gateway 地址的处理没有在 Obsidian 界面里测。Windows 上 CLI 进程的处理只用模拟的 CLI 测过。
- Obsidian 崩溃或被强制结束时，官方 CLI 仍可能残留。Windows 上，停用插件或重启 CLI 后约 0.6 秒内退出 Obsidian，也可能来不及清理；CodeBuddy 登录服务是否会残留还没有测。
- Hermes ACP 模式下，普通终端命令仍可能不经批准直接执行，由 Hermes 决定，插件拦不住。
- 较早的版本如果保存过自动发现的 Gateway 地址，而它和现在发现的不同，仍会按手填的远程地址处理。清空 Gateway 地址即可恢复。
- 最终版本未验证：Hermes、WorkBuddy 通路、Windows 的 Obsidian 界面，以及英文界面和英文标题提示词。「完全访问」相关的权限修复只有单元测试，没有实机测试。

## 2.7.0 — 2026-11-30

**提问卡与任务进度**：agent 需要你做选择时会弹出提问卡，任务清单的进度实时显示在回复里；同时修复自动标题会照着用户消息执行操作的问题。

### 新增

- **提问卡**：agent 调用 `AskUserQuestion` 时，回复里弹出提问卡，可以有多道题，支持单选、多选和自己填写，全部答完才能提交。点「跳过」后 agent 会继续回答，不会取消这一轮。「完全访问」下也会先问你。官方 CodeBuddy CLI 和 WorkBuddy 桌面端的原生账号通路支持；WorkBuddy sidecar 和 Hermes Agent 暂不支持。
- **任务进度**：使用 CodeBuddy 后端时，agent 用 `TaskCreate` / `TaskUpdate` 列出的任务会显示完成数量和每项状态，并实时更新。没做完的任务会带到下一轮，等任务再有更新时显示。
- 提问卡、回答和任务进度都不会保存，发送下一条消息或切换会话后就不再显示。没回答时切换会话或关闭面板，这一轮会被取消；等待回答的时间也算在「CLI 超时时长」里。

### 修复

- 自动标题：生成标题的请求原来把用户消息直接接在提示词后面，模型可能照着消息去做事。用真实 CLI 对照测试，修复前 15 次里有 7 次调用了工具，其中 `Bash` 调用被拒绝，但 `TaskCreate` 执行了。标题请求还会沿用全局权限模式，全局设为「完全访问」时，即使当前会话是每步询问也一样。现在用户消息会单独放进 `<message>` 标签，并要求模型不要执行；标题请求固定使用「默认（每步询问）」权限，一旦出现工具调用就停止，保留截断标题。
- 拒绝一次批准后，CLI 会把下一轮正常完成的回复也标成已取消。回复本身能正常显示，但插件会把这一轮当成已取消。现在按正常结束处理；你主动停止的回复仍按取消处理。

### 验证与限制

- `npm test`：61 套件、868 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。比 2.6.25 多 45 项测试。
- 官方 CodeBuddy CLI 2.177.1（macOS）：提问、跳过、任务进度和拒绝后的下一轮等 6 项实测全部通过；Obsidian 里的提问卡、跳过和任务进度显示正常。标题修复后，10 次标题请求的标题都正常，Obsidian 里 3 种消息的标题也正常，CLI 记录确认没有调用工具。另外 3 次故意触发工具调用，都及时停止，工具没有执行。
- WorkBuddy 5.11.3（内置 CLI 2.176.0）原生账号通路，用插件代码实测，没有经过 Obsidian 界面：
  - macOS：基础连接 4/4、提问卡 4/4 通过；任务进度、拒绝后的下一轮和标题等 8 项测了两轮，分别通过 6 项和 8 项，没通过的 2 项都是标题带前缀。
  - Windows 11（普通权限）：基础连接 9/9、提问卡 11/11 通过；任务进度、拒绝后的下一轮和标题 13/15 通过，没通过的 2 项都是标题文字（见下一条）。这些数字包含清理检查：worker 正常退出、没有残留子进程、测试库文件没有变化。
- 已知问题：WorkBuddy 原生账号通路上，自动标题的文字偶尔不合格。macOS 两轮共 8 次里有 2 次带「会话标题：」一类的前缀；Windows 4 次里有 1 次带前缀，1 次概括的是提示词而不是用户消息。这 12 次都没有调用工具。标题可以手动改名。
- Hermes Agent v0.22.5（macOS，ACP 模式）：对话、拒绝写入和拒绝后的下一轮等 8 项回归通过。
- 未验证：WorkBuddy sidecar；WorkBuddy 通路下的 Obsidian 界面；Windows 的 Obsidian 界面、官方 CLI 和 Hermes；英文标题提示词。全局设为「完全访问」时，标题请求会改用默认权限，这一点只由单元测试覆盖。

## 2.6.25 — 2026-11-28

**WorkBuddy 配置目录可以是链接**：`.workbuddy` 搬到别的盘、再用目录联接或符号链接接回原位置后，插件能正常连上 WorkBuddy 桌面端（#20）。

### 修复

- [#20](https://github.com/jiang198012/workbuddian/issues/20)：WorkBuddy 配置目录（默认 `%USERPROFILE%\.workbuddy` 或 `~/.workbuddy`）本身是目录联接或符号链接时，聊天不再报「WorkBuddy 本地代理错误（E_ENDPOINT_UNTRUSTED）」。插件改为检查它指向的真实目录；目录里的 `wbipc` 子目录和 `endpoint.json` 仍然不允许是链接。「安装 WorkBuddy 本地连接扩展」和启动预热对配置目录的检查也按同样方式放宽，扩展目录和文件本身仍拒绝链接。

### 验证与限制

- `npm test`：57 套件、823 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。
- 新增 4 项测试：配置目录是链接时能连上 WorkBuddy；`wbipc` 子目录是链接时仍然拒绝；经过链接的配置目录能安装连接扩展；端到端走完账号通路、建会话、收到回复。
- Windows 11 + WorkBuddy 5.11.3 实测：经目录联接和符号链接访问 `.workbuddy`，修复前都报 `E_ENDPOINT_UNTRUSTED`，修复后都能连上。只验证了“找到并连上 WorkBuddy”这一步，没有在 Windows 的 Obsidian 里走完整聊天。
- #20 报告者的 `.workbuddy` 是否做了联接还没确认。

## 2.6.24 — 2026-11-24

**握手失败提示**：WorkBuddy 内置 CLI 在握手前无输出退出时，说明可能的原因和处理办法（#19 的后续建议）。

### 修复

- [#19](https://github.com/jiang198012/workbuddian/issues/19)：后端是 CodeBuddy、所选 CLI 是 WorkBuddy 内置 CLI，且它在握手前退出、没有任何错误输出时（例如没拿到桌面端的登录态），聊天面板不再只显示「握手失败：process exited (0) before handshake」，而是提示常见原因是 WorkBuddy 桌面端没有运行或没有登录，请打开并登录后重试，或改用官方 CodeBuddy CLI。CLI 有错误输出时仍按原来的方式显示。

### 验证与限制

- `npm test`：57 套件、819 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。
- 新增 3 项单测：内置 CLI 无输出退出归为新的失败类型；有错误输出时保持原分类；聊天面板显示新提示。
- 没有实机触发：需要 WorkBuddy 桌面端处于未登录状态，Windows 和 macOS 上都没有实测这条提示。

## 2.6.23 — 2026-11-22

**界面与文档更新**：聊天面板的阅读体验（#18）、`@mcp` 下拉引用修复、界面文案与新文档对齐，以及中英文 README 全面重写。

### 修复与改进

- [#18](https://github.com/jiang198012/workbuddian/issues/18)：聊天正文改用 Obsidian 的正文字号（`--font-text-size`），折叠行和思考文字相应调大一级；助手回复不再套气泡，只保留用户消息的气泡；思考和工具调用块去掉边框和底色，折叠成一行浅色摘要；工具调用行显示最近一次的命令或文件以及调用次数，过长时中间截断，保留工具名和文件名。
- 在 `@` 下拉里选择 MCP 服务器，现在插入 `@mcp/名称`。此前插入的是 `@名称`，按引用加载 MCP 从未生效。MCP 服务器在会话加载时确定，通常是会话的第一条消息。
- 设置页的后端选项改名为「Hermes Agent」，说明不再把 Hermes 称为纯对话的 gateway；常驻指令输入框的提示改为「只对当前会话生效」；「找不到 CLI」的提示指向官方 CodeBuddy CLI，Hermes 后端改用自己的提示。

### 文档

- 中英文 README 重写为产品介绍、上手指南和使用参考：按 CodeBuddy CLI（官方 CLI 或 WorkBuddy 内置 CLI）与 Hermes Agent 分别给出快速开始；设置、命令、自动发现、安全与权限、故障排查都按当前代码核对；版本历史只保留在 CHANGELOG。
- `llms.txt`、`manifest.json`、`package.json` 的描述提到 Hermes Agent；插件目录的短描述和长描述同步更新。

### 验证与限制

- `npm test`：57 套件、816 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。
- 文档用核对脚本逐项对照代码（命令、设置项、斜杠命令、权限模式、发现路径、链接与锚点），并经独立审阅后修正。
- #18 的界面改动：工具摘要的截断逻辑有单测覆盖；发版前没有在 Obsidian 中实机截图复核界面效果。
- `@mcp` 下拉修复：单测覆盖「插入的引用能被识别」；没有在 Obsidian 中实机点选验证。
- 会话加载后再用 `@mcp/` 引用不会改变已加载的 MCP 服务器，这是现有设计，本次未改动。

## 2.6.22 — 2026-11-22

**Windows 实机修复**：只装 WorkBuddy 桌面端时残留的旧 sidecar 记录导致聊天报「校验失败」、WorkBuddy 以管理员身份运行时报错不明、关闭库窗口后内置 CLI worker 残留，以及 Hermes 初始化期间误报轻量模式、界面语言自动检测和 refusal 原因透出。

### 修复

- [#19](https://github.com/jiang198012/workbuddian/issues/19)：WorkBuddy 留下的旧版 `sidecar.pid`（无 `controlPipeUuid`、进程已退出）不再被当成元数据损坏而报「本地任务服务校验失败」；进程已退出时按宿主未运行处理，回退到原生账号通路。进程仍在但版本不符时照旧报错。
- Windows：WorkBuddy 以管理员身份运行而 Obsidian 不是时，连接账号代理管道会被系统拒绝（`EPERM`）。现在提示「WorkBuddy 可能以管理员身份运行，请完全退出（包括托盘图标）后正常打开」，不再只显示 `E_DISCONNECTED`。
- 关闭 Obsidian 库窗口时同步结束本插件拉起的 WorkBuddy 内置 CLI worker；下次启动时清理仍在运行、且命令行与记录一致的残留 worker。sidecar 名下的 worker 仍由 WorkBuddy 管理。
- [#15](https://github.com/jiang198012/workbuddian/issues/15)：Hermes 初始化探测落定前不再显示「轻量模式」顶条；设置页「运行模式」在探测期间显示「正在检测运行模式…」，不再误报「未检测到 hermes CLI」。
- [#14](https://github.com/jiang198012/workbuddian/issues/14)：回复以 `refusal` 结束时，一并显示服务端给出的原因（`codebuddy.ai/errorMessage`），例如「本轮中断：refusal（Quota exceeded）」。
- 界面语言「自动」与 Obsidian 规则一致：Obsidian 未手动设语言时跟随系统语言。此前中文系统下插件显示英文。
- Hermes 后端的「握手失败」「进程意外退出」提示写明 Hermes CLI，不再写成 codebuddy。

### 验证与限制

- `npm test`：56 套件、807 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。
- Windows 11 + Obsidian 1.13.7 + WorkBuddy 5.11.3（只装桌面端，未装官方 CLI）实机验证：CLI 路径留空自动检测到内置 CLI；发「你好」正常回复，未出现 `HTTP 401`（2.6.21 的 #19 修复在 Windows 上确认）；#16 删除确认框中英文文案；Hermes 顶条与设置页探测中显示；语言自动跟随系统；Hermes 握手失败文案。详见 [Windows 实机验证报告](docs/manual-test-report-2026-11-22-windows.md)。
- WorkBuddy 5.11.3 上未复现 #14 的 refusal；5.9.3 未验证。管理员权限提示和 refusal 原因由单测覆盖，未实机触发。
- 未验证：#15 的 ACP 黑窗口和 Windows 上 `gateway.pid` 的位置、#13 在真实 Hermes 下的 `.cmd` 自检（测试机未装 Hermes，只用桩脚本验证了 `.cmd` 自检调用方式）。
- 未处理：#19 中 WorkBuddy 装在自定义目录时的自动检测（待报告者提供安装路径）；Hermes 后端「找不到 CLI」「ACP 不受支持」提示仍沿用 codebuddy 的措辞。

## 2.6.21 — 2026-11-21

**#19 / #16 / #15 / #17 修复**：WorkBuddy 5.11.x 内置 CLI 连接 `HTTP 401`、标签 × 改为只关闭、Hermes gateway 存活判断与降级恢复、登录弹窗误导，以及 Hermes 模型目录刷新。

### 修复

- [#19](https://github.com/jiang198012/workbuddian/issues/19)：插件为自建 WorkBuddy 内置 CLI worker 生成的网关密码现在随端点一起交还，ACP 连接带上 `Authorization: Bearer <网关密码>`。修复只装 WorkBuddy 5.11.x 桌面端（内置 CLI 2.176.0 对 `/api/v1/acp*` 强制校验网关密码）时聊天报 `WorkBuddy HTTP 401`。
- [#16](https://github.com/jiang198012/workbuddian/issues/16)：标签 × 只关闭标签，会话保留，可从 `/resume` 或标签栏搜索重新打开；无消息且无草稿的空会话关闭时直接丢弃；关闭或删除最后一个打开的标签时补一个新会话。删除只保留在右键菜单，确认框写明消息条数、不可撤销，并提示可先「导出为笔记」。
- [#15](https://github.com/jiang198012/workbuddian/issues/15)：Hermes gateway 存活判断先看 `HERMES_HOME` 下 `gateway.pid` 的进程，`api_server` 未开时不再重复拉起 `hermes gateway run`、白等 20 秒；ACP 启动失败只在 HTTP 轻量版能连通时降级，否则保持 ACP，重试会重新启动 ACP，不必重启 Obsidian；ACP 主进程加 `windowsHide`。
- [#17](https://github.com/jiang198012/workbuddian/issues/17)：使用 WorkBuddy 内置 CLI 或未检测到官方 CLI 时，登录弹窗只给出说明和「关闭」（内置 CLI 复用 WorkBuddy 桌面端账号），不再显示点不动的「重新打开登录页」；该按钮只在登录服务就绪后出现。
- Hermes 模型目录：初始化后后台拉取真实目录，模型菜单打开时可刷新；ACP 按底座模型合并 provider 别名的重复条目；HTTP 模式只显示 gateway 当前 provider 的模型；选择当前已生效的模型时不再重发 `set_model`。

### 其他

- jest 排除 `.claude/` 下的仓库副本。2.6.20 及更早记录的测试套件数包含了这些副本，数字偏大。

### 验证与限制

- `npm test`：55 套件、781 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。
- macOS + WorkBuddy 5.11.3：用真实内置 CLI 复现 #19 的 401，修复后 `initialize`、`session/new` 通过（账号代理为测试夹具，未用真实账号对话）。demo vault 实机验证 #16 关闭、空会话丢弃、搜索找回，以及 #17 登录弹窗。本机 Hermes v0.22.5 验证 #15：gateway 地址指向无人监听的端口时 0.8 秒定为 ACP，未重复拉起 gateway。
- 未验证：Windows 实机（#19 的 401、#15 的黑窗口与 `gateway.pid` 位置）；#16 右键删除确认框的新文案。Hermes 模型目录改动由单测覆盖。
- 未处理：#19 中只装桌面端时的 CLI 自动检测（待报告者提供安装路径）；#15 中初始化期间误报「轻量模式」顶条。

## 2.6.20 — 2026-10-29

**#13 / #12 修复**：Windows Hermes `.cmd` 自检、超时与环境发现，ACP 错误详情透出，以及 WBIPC 畸形 ack 分类。

### 修复

- [#13](https://github.com/jiang198012/workbuddian/issues/13)：Hermes ACP 自检改为 shell-aware（`needsWindowsShell`），Windows `.cmd` 不再 `spawn EINVAL`；超时由 15s 放宽到 40s；配置目录支持 `HERMES_HOME` 与 `%LOCALAPPDATA%\hermes`，再回退 `~/.hermes`。
- [#13](https://github.com/jiang198012/workbuddian/issues/13)：ACP JSON-RPC 错误优先读取 `error.data.details`，不再只显示 `Internal error`；认证分级同样基于 details。
- [#12](https://github.com/jiang198012/workbuddian/issues/12)：WBIPC 握手先校验 ack 的 type/protocol/pipes 结构、并发字段和多余帧；畸形 ack 返回 `E_PROTOCOL_ERROR` 并立即失败，只有结构合法但缺少 `wb.request` 的 ack 才进入有界账号恢复等待。

### 验证与限制

- 新增 Windows `.cmd` 自检参数、`HERMES_HOME`/`LOCALAPPDATA` 发现、`data.details` 透出/认证分级、畸形 ack 分类等回归。
- `npm test`：70 套件、966 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。
- 本机 macOS 复测 Hermes 发现（`http://127.0.0.1:8642`）与 ACP 路由通过。Windows `.cmd` 的实际运行时本机不可用，`shell` 参数由单测覆盖，仍需 #13 报告者在 Windows 实机确认。

## 2.6.19 — 2026-10-28

**CodeBuddy 官方 CLI 一键登录 + 双后端恢复**：新增浏览器一键登录（无需终端），自动发现优先官方 CodeBuddy CLI；修复 Hermes gateway 未运行、旧 API key 失效和首条消息竞态。

### 新增

- 设置页与命令面板新增“登录 CodeBuddy”：启动官方 CLI 的临时 Web UI，自动打开浏览器登录页（Chinese Site / iOA / 企业域名 / International Site），轮询 ACP 登录状态；成功后自动重启 CLI、刷新模型列表。
- 未登录时发送消息会自动弹出登录窗口；登录页换 token 改用 Node HTTP，绕开 Obsidian `app://` 的 CORS 限制，不再出现 `Failed to fetch`。
- 自动发现优先官方 `@tencent-ai/codebuddy-code` CLI，找不到时回退 WorkBuddy 内置 CLI；CLI 路径留空即可自动检测。

### 修复

- Hermes：gateway 未监听时自动后台拉起 `hermes gateway run`；API key 优先读 `.env` 并在加载时校正；`sendMessage` 等待初始化完成，避免首条消息误走 HTTP 报 `Failed to fetch`。
- WorkBuddy 5.9.3：worker 使用 `CODEBUDDY_FORCE_LITE_WB_BUNDLE`；`wb.request` 管道缺失时 3 秒内快速失败并给出 sidecar 操作提示，不再空等 30 秒；保留 sidecar v6 路径兼容。

### 验证与限制

- 官方 CLI 2.177.1 本机实测：`--acp` 握手、浏览器 Sign In 页面、网关 token、ACP 探测；登录后 `codebuddy -p` 与插件 `CodebuddyProvider` 均返回“收到”，模型目录加载，Read 工具调用与总结成功。
- Hermes 本机实测：ACP/HTTP 均返回“收到”；gateway 停止后可由插件自动拉起。
- `npm test`：70 套件、956 项测试通过，0 失败；`npm run build` 类型检查与生产构建通过。
- WorkBuddy 5.9.3 桌面端自动接通仍受上游限制：`wb.request` 已移除，需先在 WorkBuddy 内开始一次对话以启动 sidecar；官方 CLI 是推荐路径。Windows 实机与更多 GUI 场景仍待验收，Issue #10 保持开放。

## 2.6.18 — 2026-10-09

**原账号模型目录同步**：修复 WorkBuddy 内置 CLI 启动缓存固化旧模型清单的问题，沿用原登录与额度。

### 修复

- sidecar 与原生账号代理通路在新 worker 启动时读取官方个人账号云端目录，保留真实 ID、名称和顺序；不读取、删除或修改宿主产品缓存。
- 模型菜单不再隐藏新型号，同名条目保留首项；停用模型仅过滤自身。目录失败明确提示，不以旧静态清单冒充实时目录。
- 指定模型设置失败时中止发送，防止悄悄按旧模型继续；目录发现串行排队并使旧活动指针失效，避免抢走聊天上下文。
- 保留安装包辅助 agent 配置；不引入上游凭据、路由或指令，不改变原账号认证权限。

### 验证与限制

- macOS 原账号 fresh sidecar ACP 返回 17 项，选择 `glm-5.3` 成功；demo-vault 正常重载后的真实菜单为 16 项，Hy3 无重复，包含 GLM-5.3、Kimi-K2.8-Preview、MiniMax-M3 等新模型。
- 真实原生通路仅发送一条合成消息，出站模型 ID 为 `glm-5.3`，HTTP 200、`end_turn`，自有进程清理完成。响应标记未完整捕获，不宣称完整输出验收通过。详见[修复与验证记录](docs/model-catalog-sync-2026-10-09.md)。
- 发布前当前仓库 54 套、730 项测试全部通过，0 失败、0 开放句柄，测试进程自然退出 0；类型检查与生产构建通过。无系统 Node 的启动测试夹具同步补齐原账号目录接口，仍执行真实自有 worker。
- 目录在新 worker 启动时自动获取，不是持续实时刷新；桌面本地/实验菜单逐项一致性、企业账号目录和 Windows 实机未验收。原生时限/容量/缓冲限制及图片 GUI 已知问题不属于本次修复，Issue #10 保持开放。

## 2.6.17 — 2026-10-09

**验收与限制说明更新**：沿用 2.6.16 的生产实现，不新增代码修复或改变权限、认证与重试行为。

### 验收与文档

- 合成 MCP 真实单次批准、工具执行、独立结果回传和最终回复通过；同一轮工具调用后，生产 dispose 清理自有 CLI 与 MCP 进程，未手工终止，原 WorkBuddy 保留。Obsidian GUI 批准卡单次“允许”链路也通过。
- 保留正式构建图片 GUI 首次 `refusal` 失败。相同 Auto 配置和动态视觉模型的协议对照通过，临时诊断构建确认正确发送原生图片块并成功；原因尚未定位，不记为图片问题已修复。诊断构建已撤下。
- 补充[验收报告](docs/issue-10-native-capability-acceptance-2026-10-09.md)和[正常 WBIPC 注册面能力审查](docs/issue-10-wbipc-streaming-capability-2026-10-09.md)，同步中英文 README 的 What's New。
- 发版前重新验证：53 套、688 项测试通过，0 失败、0 开放句柄，测试进程自然退出 0；类型检查与生产构建通过，正式 `main.js` 与 2.6.16 字节一致。
- 原生约 50 秒 / 640 KiB / 完整缓冲限制仍在；Windows 实机、长任务、大附件、跨通路旧历史迁移、长期运行和账单差值未验收，Issue #10 保持开放。

## 2.6.16 — 2026-10-09

**旧可选连接组件故障恢复**：修复已安装旧组件初始化失败时阻断 WorkBuddy 原账号通路的问题（[#10](https://github.com/jiang198012/workbuddian/issues/10)）。

### 修复

- 旧组件失败或预热成功却没有 sidecar 时，重新检查实际 sidecar；仅在缺失且未创建 worker 时，尝试独立认证的原生账号代理。
- 保留已有可用 sidecar、取消和不可信身份拒绝；不扩大宿主权限、不切换账号，不在 worker 提交后降级或自动重放消息。
- 修复预热并发测试的完整请求帧屏障与清理，避免测试时序导致初始化 Promise 和 socket 残留；没有放宽生产超时。

### 验证与限制

- 发版前当前仓库 53 套、688 项测试通过，0 失败、0 开放句柄，进程自然退出 0；类型检查与生产构建通过。
- macOS 独立合成 Vault：真实 Read、Write 单次批准、Write 拒绝与拒绝后下一条对话通过；生产会话层在同一 worker 及 worker 重建后准确恢复随机探针上下文。两次真实小 PNG 图片协议验证通过，详见[验收报告](docs/issue-10-connector-recovery-2026-10-09.md)。
- 原生通路约 50 秒 / 640 KiB / 完整缓冲限制仍在，旧组件等待仍有既有上限；Windows 实机、长任务、大附件、图片/MCP 完整 GUI、跨通路旧历史迁移、长期运行及账单差值未验收，Issue #10 保持开放。

## 2.6.15 — 2026-10-09

**WorkBuddy 启动可靠性补丁**：补齐已有 sidecar 的无系统 Node 环境，以及账号请求通道延迟恢复时的首次连接（[#10](https://github.com/jiang198012/workbuddian/issues/10)）。

### 修复

- 已有 sidecar 创建 Vault worker 时使用已识别 WorkBuddy 安装的桌面内置运行时，不再依赖系统 `node`；保留非桌面显式命令与旧版 stdio 通路。
- 解析内置 CLI 符号链接的真实路径，避免非默认安装目录下运行时识别失败；覆盖 Windows `.cmd` 的 JS 入口参数。
- 宿主代理已运行但 `wb.request` 尚未恢复时，有界等待约 30 秒并允许取消，不重启活跃宿主、不提前发送模型请求；错误认证证明仍立即拒绝。

### 验证与限制

- `2.6.15` 发布前重新运行当前仓库测试：53 套、682 项通过，0 失败、0 开放句柄，测试进程自然退出（退出码 0）；类型检查与生产构建通过。
- 无 Node、CLI 链接及账号通道延迟恢复均有失败复现和回归测试，详见[增量验收报告](docs/issue-10-zero-setup-followup-2026-10-09.md)。Windows 命名管道与启动仅为本机模拟，不代表 Windows 实机验收。
- 本次是有限启动修补，不是完整高可用验收。原生通路约 50 秒 / 640 KiB / 完整缓冲的宿主限制仍在；旧可选连接组件故障时的 Native 回退尚未补齐。Windows 实机、长请求、大附件、审批卡完整 GUI、旧会话模型上下文恢复及账单差值仍需验证，Issue #10 保持开放。
- Broker 的协议错误分类改进记录在 [P2 Issue #12](https://github.com/jiang198012/workbuddian/issues/12)，本次未修改该协议分类。

## 2.6.14 — 2026-10-09

**WorkBuddy 原账号零组件接入**：缺少本地连接扩展时，通过宿主原生 WBIPC 账号代理调用内置 CLI，不再要求安装连接组件、重启宿主或先在 WorkBuddy 发消息（[#10](https://github.com/jiang198012/workbuddian/issues/10)）。

### 修复

- 原账号凭据由宿主保管；插件不提取登录凭据，不要求新账号或独立 API key。已有可用 sidecar 继续使用原通路。
- 桌面端未运行时，正常打开已识别的 WorkBuddy 安装并等待连接；不关闭或重启运行中的宿主，不中断原有任务。使用桌面端自带运行时，不要求另外安装 Node。
- 新通路隔离 Vault worker 与会话存储，验证本地路径及双向认证；支持请求取消、超时、断线和自有子进程清理。插件不自动重放用户 prompt；明确的本地代理失败返回非重试错误。
- 同时识别 `WorkBuddy` / `WorkBuddy AI` 与 `workbuddy-desktop` / `workbuddy-desktop-ai`，避免已知产品改名导致宿主通路被静默跳过。

### 验证与限制

- macOS / WorkBuddy 5.7.7 / Obsidian 1.13.7：demo-vault 无连接组件首次对话、宿主未运行时自动启动、原界面会话续聊、取消后下一条消息通过，见[验收报告](docs/issue-10-zero-setup-2026-10-09.md)。
- 当前仓库 52 套、675 项自动化测试全部通过；`--detectOpenHandles` 无残留，测试进程自然退出（退出码 0），类型检查与生产构建通过。Windows 别名和包装器入口均先复现失败再修复。
- 原生 `wb.request/http.fetch` 通路受当前宿主限制：单次请求约 50 秒，代理请求/响应约 640 KiB；模型输出完整返回后才交给 CLI，不提供逐 token 即时流式。已有 sidecar 通路不受此次缓冲适配影响。大附件、长输出及超大上下文应避免使用该原生通路。
- Windows 产品标识修复有自动化覆盖，但**Windows 实机、长期运行、审批卡完整 GUI 和计费额度差值仍未验收**。CLI 自身的连接/Agent 恢复不等于插件重放，不能承诺所有底层请求绝对不重复。Issue #10 保持开放；内部协议随宿主升级仍需复测。

## 2.6.13 — 2026-10-07

**WorkBuddy 冷启动与连接恢复**：修复 WorkBuddy 5.7.6 已登录、已运行却报 `sidecar v6 is not running` 的问题（[#10](https://github.com/jiang198012/workbuddian/issues/10)），继续使用原 WorkBuddy 账号。

### 修复
- 新增显式命令“安装 WorkBuddy 本地连接扩展”：确认后安装本插件的驻留组件，保存任务并正常重启 WorkBuddy 一次即可。组件仅调用固定的宿主初始化入口，不发送模型消息、不提取登录凭据、不授予会话或任意 RPC 权限。
- 冷启动通过宿主初始化 sidecar，再校验真实 PID/socket 与所属用户；不要求先在 WorkBuddy 手动发送消息，不启动独立 CLI 或切换账号。
- 补齐初始化超时、取消、同会话重复发送及旧 worker 清理屏障；宿主重启后下一条消息可恢复连接，不自动重发已经发出的请求。
- 拒绝畸形初始化帧、错误认证及不可信路径，避免异常输入让连接服务退出。

### 验证与限制
- macOS / WorkBuddy 5.7.6 / Obsidian 1.13.7：demo-vault 真实冷启动、原会话在宿主重启后恢复、安装弹窗取消无改写均通过，见[验收报告](docs/issue-10-cold-start-diagnosis-2026-10-07.md)。
- 发布前当前仓库 49 套、614 项自动化测试通过，`--detectOpenHandles` 未发现残留且进程自然退出（退出码 0）；生产构建通过。统计排除 `.claude/worktrees` 旧副本。补完 Hermes 取消测试的生成器消费以执行 finally，未改 Hermes 业务代码；发布状态以对应 CI 和 Release 为准。
- **Windows 实机、长期运行与计费额度差值仍未验证，Issue #10 保持开放。** 此适配依赖 WorkBuddy 当前内部 SDK/IPC，未来宿主升级需复测；不承诺 100% 可用。

## 2.6.12 — 2026-09-29

**WorkBuddy 原账号调用恢复**：适配 WorkBuddy 5.6.2 升级后的宿主凭据通路（[#10](https://github.com/jiang198012/workbuddian/issues/10)）。

### 修复
- 由已登录、运行中的 WorkBuddy sidecar 创建插件自己的 Vault worker，通过 HTTP/SSE ACP 对话；不要求独立 CodeBuddy 登录、API key 或新云端后端。
- 过滤新版 CLI 在下一轮重放的旧回复；保留当前轮正常增量，避免历史消息串入其他正在响应的会话。
- 修复启动、断线、配置切换及宿主重启后的自有 worker 清理；旧版无 bootstrap 的 WorkBuddy 保留 stdio。
- 自动发现仅选 WorkBuddy 内置 CLI，保留显式路径；认证提示不再把宿主凭据不可用直接说成未登录。
- 隔离 sidecar 测试的 Linux XDG 运行目录，使 CI 夹具与平台路径一致；生产代码未因该测试修复改变。

### 验证与限制
- 发布验证：当前仓库 48 套、589 项测试全部通过，测试进程自然退出（退出码 0）；`npm run build` 通过。统计排除本机 `.claude/worktrees` 下不参与发布的旧副本。
- macOS / WorkBuddy 5.6.2 / Obsidian 1.13.7：原账号对话、Vault 读写、插件重载后续聊通过，见[验收报告](docs/issue-10-host-acceptance-2026-09-29.md)。
- **Windows 尚无实机验证，Issue #10 保持开放等待复测反馈。** 协议审批卡/拒绝 GUI 与账单余额差额未独立核验，不宣称全功能验收完成。
- WorkBuddy 需保持运行且已登录；此适配依赖内部 IPC，不是官方承诺稳定的公开接口。插件不提取、复制或解密账号登录凭据。

## 2.6.11 — 未生成 GitHub Release

- 此标签的 Linux CI 因 sidecar 测试夹具路径不匹配失败，未上传安装包；标签保留不重写。修复及正式安装包由 2.6.12 提供。

## 2.6.10 — 2026-09-24

**测试问题修复与输入体验增强**：完成 demo-vault 全功能测试后的首批 issue 处理。

### 新增与修复
- **输入框高度管理**：新增自动调整开关、最小/最大高度设置（20–600px），自动模式会随文本增减收缩，手动模式支持拖拽调整；无效范围会提示并回落安全默认值。
- **Vault 路径边界保护**：修复相似前缀路径（如 `/vault-evil/...`）被误判为 Vault 内文件的问题，覆盖外部附件授权、图片读取和 Edit 撤销入口。
- **测试与证据**：补充高度配置、路径边界的迁移/回归测试，并更新 issue 清单，区分自动化通过与 GUI 待验收项。

### 验证
- `npm run build` 通过。
- 全量 Jest：61 个测试套件、731 个测试通过。
- Harness `origin/main` 已推送至 `9dd2bbe`（发布前基线）。

## 2.6.9 — 2026-09-23

**模型菜单去重**：同步 CodeBuddy/WorkBuddy 的动态模型列表，删除 `Auto`、`Hy3`、`Hy4 preview` 的重复入口；保留 `hy3` 与 `hy4-preview-f` 基础模型，避免同名付费变体重复显示。

### 验证
- 72 项相关测试通过。
- 在 `demo-vault` 中实测模型菜单无重复项。

## 2.6.8 — 2026-09-15

**Obsidian 规范修复**：使用 `setCssProps` 设置输入框高度，消除静态样式赋值 lint 报错。

## 2.6.7 — 2026-09-14

**GitHub 发布资产完善**：Release 直接附带 `main.js`、`manifest.json` 和 `styles.css`，可从 GitHub Release 安装插件。

## 2.6.6 — 2026-09-05

**演示流程更新**：重录并重剪 README GIF，恢复高信息密度的 `@` 引用、回复结果与笔记地图演示，并补充 `/summarize` 新流程。

### 改进
- **节奏与内容**：移除长时间静止画面，保留旧版高信息密度主流程，并接入新版笔记地图与斜杠命令演示。
- **README 媒体**：GIF 更新为 45.5 秒、936×585、10fps，满足原版 29.5 秒的 1.5 倍长度要求。

## v2.6.5 — 2026-09-05

**Skill 调用**：发现并调用 WorkBuddy / CodeBuddy 已安装技能，补齐 issue #6 的 `/` 补全入口。

### 新增
- **Skill 发现**：扫描用户级 `~/.workbuddy/skills`、`~/.codebuddy/skills` 与 Vault 级 `.workbuddy/skills`、`.codebuddy/skills` 下的 `SKILL.md`。
- **Skill 补全**：输入 `/` 显示技能名称与描述，选择后填入 `/skill-name `，由 CodeBuddy CLI 按官方 Skills 规则加载。
- **安全边界**：插件仅读取 `name`/`description` 做补全，不默认注入或执行技能正文；技能工具仍受权限模式和批准卡控制。
- **文档同步**：README 更新 2.6.5 状态、Skill 目录、调用方式与 What's New。

### 验证
- `npm run build` 通过。
- Skill 与斜杠命令测试通过。

## v2.6.4 — 2026-09-05

**全功能测试问题修复**：修复 demo-vault Computer Use 验收中发现的停止生成、ACP 降级、主编辑区面板、模型可见性和删除会话同步问题。

### 修复
- **停止生成即时生效**：按会话取消流并立即结束 UI 状态，避免迟到的 ACP 响应重新触发生成。
- **ACP 启动容错**：放宽 ACP 握手与 Hermes 自检超时，降低冷启动误降级概率。
- **主编辑区大面板**：命令严格复用或创建主编辑区 Workbuddian 面板，不再误用侧栏 leaf。
- **模型状态可见**：模型按钮显示当前模型，并同步无障碍标签、标题和模型标识。
- **删除会话同步**：删除确认改为可访问对话框，并同步刷新双面板标签、搜索结果和当前会话。

### 验证
- `npm run build` 通过。
- 44 个测试套件、506 个测试通过。
- 在 `demo-vault` 复核模型标签、主编辑区大面板和删除会话双面板同步；真实 ACP 工具/批准链路仍按报告标记为环境阻塞。

## v2.6.3 — 2026-08-31

**会话工作区与回复写回**：补齐会话级配置/草稿恢复，并支持将助手回复插入当前笔记或保存为新笔记。

### 新增
- **会话工作区**：模型、授权模式、推理强度和常驻指令支持按会话覆盖；可分别控制 Vault 上下文与当前笔记链接注入。
- **草稿恢复**：输入内容与附件按会话持久化，切换、重启或恢复会话后可继续编辑；分叉会话不会复制原草稿。
- **助手回复写回**：助手回复新增“插入回复”和“保存回复为笔记”操作，保存笔记带来源、会话和创建时间元数据。

### 测试
- 44 个测试套件、505 个测试通过；在 `demo-vault` 完成草稿隔离/恢复及两种回复写回验收。

## v2.6.2 — 2026-08-26

**后端切换卫生**：模型值跨后端残留清理 + 设置页后端区块正名与门控。705 项单测全绿。

### 修复
- **切到 hermes 后模型残留**：`settings.model` 全局共享，codebuddy 的模型（如 deepseek）切到 hermes 后仍显示为选中（无效值）。新增 `sanitizeModelForBackend`：后端切换时与插件启动时各清理一次——hermes 下挂着 codebuddy 模型 id 一律回落 `auto`（跟随 hermes 当前默认模型），hermes 自有模型 id 不误伤，已污染的 data.json 启动自愈。
- **设置页区块名不副实**：「CodeBuddy 连接」改名「后端连接」（区块内含后端选择 + hermes 配置）。
- **codebuddy 专属行不再裸奔**：CodeBuddy CLI 路径 / Node 路径（hermes 直起不消费 node）/ 自定义 agents（hermes 侧 no-op）三行按 `backend === 'codebuddy'` 门控，hermes 模式下设置页不再显示无效行。

## v2.6.1 — 2026-08-26

**Hermes ACP 热修**：修复 v2.6.0 发布的 Hermes 直连在本机必现的「连不上」与模型列表错串。701 项单测全绿，两项修复均经本机真实 CLI 端到端活验证。

### 修复
- **Hermes 直连必炸（阻断）**：ACP 引擎 spawn 沿用 codebuddy 策略把纯路径交给 node 解释，而 hermes shim 是 bash 脚本——node 执行即 SyntaxError，首个消息触发假性「未检测到 hermes CLI」并降级。新增剖面字段 `spawnViaNode`（codebuddy=true 历史行为；hermes=false 直接 spawn）。
- **模型菜单错串 codebuddy**：provider 构造时模型列表硬编码播种 codebuddy 兜底清单，hermes 握手前菜单全是别家模型。新增剖面字段 `fallbackModels`（codebuddy 不变；hermes=`['auto']`），握手后替换为 hermes 真实列表（活验证：13 个模型及中文显示名正确流入）。
- **自检日志可排查**：路由器 init() 探活失败详情（具体错误）进日志缓冲，不再只显示一句「未检测到 CLI」。
- **设置页模式行 stale paint**：display 重建后异步模式变化刷新的是已 detach 的旧 DOM 行，改为经可变 holder 调最新闭包。

## v2.6.0 — 2026-08-25

**Hermes ACP 完整版**：Hermes 后端从纯对话 MVP 升级为全能力代理。698 项单测全绿。

### 新增
- **Hermes ACP 完整版**：本机 `hermes acp` 直连（复用 v2.0 ACP 引擎）——工具调用块、批准卡、思考流、上下文用量、历史回放、会话分叉（原生 `session/fork`）、模型切换（显示名取自握手 `name` 字段）、图片与 MCP 全量支持。
- **自动降级**：CLI 缺失/自检失败/启动失败时粘性降级 HTTP 轻量模式（纯对话），聊天区顶条提示；用户改 CLI 路径或 gateway 即自动重探。
- **远程 gateway 兜底**：gateway 填非本机地址时直接走 HTTP 轻量模式，不探测本机 CLI。
- **设置页方案一**：运行模式状态行 + CLI 路径行为主，gateway/API key/测试连接折进「高级」组。

### 改进
- **ACP 引擎后端无关化**：`providers/codebuddy/acp` 提升为共享引擎 `providers/acp`，方言差异收敛为 `AcpBackendProfile` 剖面（codebuddy/hermes 各一份）；`StreamChunk` 内沉引擎。
- **取消竞争容错**：hermes 取消与模型调用竞争时 prompt 以 "Internal error" 收尾，引擎按 cancelled 落账不再误出错误卡。

### 已知缺口
- Hermes 后端不支持调节推理强度（thoughtLevel 下拉置灰；hermes `set_config_option` 收下不执行，探针实证）。

## v2.5.1 — 2026-08-18

**Hermes 后端支持(MVP)** + 设置页体验优化。668 项单测全绿。

### 新增
- **Hermes 后端**:支持本地 Hermes gateway 作为对话后端(设置 → 后端选择)。纯对话走 OpenAI 兼容流式,工具/批准卡等留完整版。
- **Hermes 自动发现**:免配置——自动从 `~/.hermes/config.yaml`(Win 为 `%USERPROFILE%\.hermes`)读 gateway 地址与 API key;模型列表与 Hermes Desktop 一致(从 `/api/model/options` 拉当前 provider 真实模型)。

### 改进
- **设置页重排**:语言设置置顶为「通用」组;CodeBuddy 插件清单沉底。
- **插件清单折叠紧凑化**:市场默认折叠(点击展开)、名称 320px + 描述同行、过滤框、hover 出操作按钮;全部文案进 i18n。
- **搜索框下浮式**:点放大镜浮层下拉,不再撑高顶栏/出滚动条;tab 标签缩至 60%,x 按钮更小。

## v2.3.1 — 2026-08-14

批量导出 + 代码块进笔记 + 斜杠命令清理。

### 新增
- **批量导出所有会话**：命令面板「导出所有会话为笔记」,非空会话合并成一个 Markdown 文件(带分隔线,文件名带日期)。
- **代码块插入/保存到笔记**：AI 回复的代码块 hover 出三按钮——复制 / **插入到当前笔记**(追加到当前打开的笔记末尾)/ **保存为新笔记**。

### 改进
- **斜杠命令清理**：删掉与工具栏/命令面板重复的 `/model` `/permissions` `/export`;CLI 透传命令(`/compact` `/context` `/cost` `/status`)补全里加 `(CLI)` 标注,区分本地/透传/模板命令。

658 项单测全绿。

## v2.3.0 — 2026-08-14

消息级操作 + 会话模板 + 浮动内联编辑。

### 新增
- **消息级操作**：消息行 hover 出操作菜单——user 消息「编辑并重发」(截断该条及之后,原文填入输入框待编辑),assistant 消息「重新生成」(截到该条前,基于上文重答)。
- **会话模板**：新建按钮旁「用模板新建」,选预设场景(写作/翻译/代码审查/笔记整理)自动带常驻指令 + 预填开场白。
- **浮动内联编辑**：选中文字 → 右键「Workbuddian编辑」/ Cmd+Shift+E → 选区上方浮动工具条,就地改不弹窗。纸飞机发送按钮,Esc/点击外部关闭;diff 就地预览;右键触发保留选区并聚焦。

### 修复
- 最近一条回复缺少复制按钮(流式结束补渲染)。
- 完全访问模式仍弹批准卡(bypass 自动选 allow_always 响应)。

655 项单测全绿。

## v2.2.3 — 2026-08-11

修复：完全访问模式仍弹批准卡（WB-R2-001，历史 P0）。

- 根因：CLI 侧 mode=bypassPermissions 已生效，但工具链仍发权限请求，插件无自动批准逻辑照样弹卡。
- 修复：bypass 模式自动选 allow_always（无则 allow_once）响应，不再弹卡；rawInput 快照仍采集，diff/撤销不丢。
- 新增 2 个测试；646 全绿；真实 CLI 实测（触发 Read 工具，批准卡 0）。

## v2.2.2 — 2026-08-11

修复：manifest description 不合规（Obsidian 市场审核）。

- 描述超 250 字符限制（255）且含 "Obsidian" 字样（市场语境冗余）。
- 重写为 189 字符、无 "Obsidian" 的合规描述。

## v2.2.1 — 2026-08-09

修复：最近一条回复下方缺少复制按钮。

- 根因：流式中的消息行以 isWaiting=true 创建（不渲染复制按钮），流式结束后跳过整体重建（避免销毁工具行/diff/批准卡），按钮永不补上。
- 修复：流式结束后给最近消息行补渲染复制按钮（已存在则不重复）。

## v2.2.0 — 2026-08-09

大版本：会话管理与 MCP 能力全面升级 + 中文体验深耕 + 鲁棒性测试基建。644 项单测全绿。

### 会话管理（dual-pane + 组织）
- **dual-pane 常驻会话管理器**：主编辑区大面板左侧新增常驻会话列表栏（新建 + 搜索 + 竖向列表）；侧栏窄面板保持顶部标签不挤占。
- **会话置顶/星标**：右键「置顶/取消置顶」，置顶会话排最前 + 📌 标识。
- **会话搜索**：标签栏搜索框实时过滤（标题 + 消息正文），命中高亮；`/resume` 选择器加搜索过滤 + 无结果提示。
- **删除会话确认**：Notice 二次确认（点「确认删除」才真删），防误删。
- **会话导出增强**：导出 Markdown 带元数据行 + 时间戳 + 附件标注 + 错误标记。

### MCP 与模型
- **context-saving MCP**：`@mcp/xxx` 激活才注入会话，未引用不占上下文（省 token）。
- **国内模型 UI**：模型菜单显示中文名（DeepSeek 深度求索 / GLM 智谱 / Kimi 月之暗面 / MiniMax 稀宇），国内模型优先排序。
- **CodeBuddy 插件管理**：设置页扫描 `~/.codebuddy/plugins` 按市场列出插件，启停/更新经 CLI。

### 效率工具
- **模板 prompt**：`/translate` `/summarize` `/rewrite` `/polish` `/review` `/explain` 六个常用模板一键填入。
- **@stats vault 统计**：消息含 `@stats` 注入 vault 概况（文件/笔记/标签/示例）。
- **命令面板增强**：新建对话 / 编辑常驻指令 / 打开设置 / 导出会话 / 搜索会话五个新命令。
- **上下文用量预警条**：用量 ≥80% 显示「上下文已用 NN%」+ 一键压缩/新建。

### 工程与测试
- **e2e 测试环境修复**：start-obsidian-debug.sh 临时 pin demo-vault 为唯一 open（避免 Obsidian 恢复正式 vault 导致测试加载旧插件）。
- **拟人化测试脚本**（`scripts/e2e/humanlike-test.mjs`）：computer-use 风格驱动真实 Obsidian，覆盖 dual-pane/置顶/搜索/删除确认/模板/@stats/模型中文名（11 项）。
- **鲁棒性测试方案**（`docs/release-robustness-test-plan.md`）：45 项用户视角测试矩阵 + 发布门禁。
- 644 项单测全绿（累计新增 27 项）。

## v2.1.0 — 2026-08-09

UX 全面改造（首轮体检驱动）+ E2E 测试基建。617 项单测全绿；e2e 连真实 Obsidian 全流程验证。

### 新增（2026-08-09 补）

- **context-saving MCP**：MCP 服务器改为 `@mcp/xxx` 激活才注入会话，未引用时不占上下文（省 token）；无引用时保持全局注入兼容旧行为。
- **国内模型 UI 优化**：模型选择菜单显示中文名（DeepSeek V4 Pro 深度求索 / GLM-5.2 智谱 / Kimi 月之暗面 / MiniMax 稀宇），国内模型优先排序；模型按钮文字同步中文名。
- **CodeBuddy 插件管理**：设置页新增「CodeBuddy 插件」分组，扫描 `~/.codebuddy/plugins` 按市场列出插件（含中文描述），启停 / 更新经 CLI 可信通道执行。
- **模板 prompt**：`/translate`、`/summarize`、`/rewrite`、`/polish`、`/review`、`/explain` 六个常用模板，选中即填入输入框供编辑（⚡ 标识与 CLI 命令区分）。
- **@stats vault 统计**：消息含 `@stats` 时注入 vault 统计摘要（文件/笔记/目录数/热门标签/文件示例），`@st` 前缀补全。
- **会话导出增强**：导出 Markdown 带元数据行（导出时间/消息数）+ 每条消息时间戳 + 附件标注 + 错误标记。
- **命令面板增强**：新增「新建对话 / 编辑常驻指令 / 打开设置 / 导出当前会话 / 搜索会话」命令。
- **会话搜索**：标签栏搜索框实时过滤（调 manager.search，标题+消息正文），命中标题高亮；`/resume` 选择器加搜索过滤 + 无结果提示。
- **删除会话确认**：标签 ✕ 与右键删除都弹 Notice 确认（点「确认删除」才真删，3 秒不点自动消失），防误删。
- **上下文用量预警条**：用量 ≥80% 时输入框上方显示「上下文已用（NN%）」+ 一键「压缩 /compact」/「新建对话」。
- **dual-pane 常驻会话管理器**：主编辑区大面板左侧新增常驻会话列表栏（新建+搜索+竖向列表）；侧栏窄面板保持顶部标签。
- **会话置顶/星标**：右键「置顶/取消置顶」，置顶会话排最前 + 📌 标识。
- **e2e 测试环境修复**：start-obsidian-debug.sh 启动前临时 pin demo-vault 为唯一 open（避免 Obsidian 恢复正式 vault 导致测试加载旧插件），退出恢复。
- 644 项单测全绿（新增 27 项覆盖 mcpServers / cliOptions / codebuddyPlugins / promptTemplates / vaultStats / export）。

### UX 改进（7 项）
- **修复思考内容泄漏进回复正文**：`renderMarkdownContent` 原用「插到思考块之前」定位正文容器，思考块在流式过程中重建后容器落到其后面，思考文本被渲染成正文。改为始终把正文容器锚定在 bubble 末尾（思考/工具块之后）。
- **输入工具栏分组**：左组输入相关（模型/附件）、右组会话控制（授权/指令/用量/发送），缓解窄面板下模型按钮被压到 31px。
- **消息操作入口**：复制按钮默认半透明可见（原仅 hover 浮出，触屏/不常 hover 难发现）；新增代码块级复制按钮（代码块右上角，hover 浮出）。
- **标签栏会话管理**：选中标签自动滚入可视区、悬停显示完整标题、细滚动条（标签多时不再把当前对话挤出屏幕）。
- **空态快速开始**：加「总结当前笔记 / 解释这个想法 / 改写这段文字」建议 chips，点击填入输入框。
- **Bash 输出默认展开**：命令结果是用户关心的，不再默认折叠；思考/工具/diff 保持折叠。
- **错误卡时间戳**：错误卡右上角显示发生时间，区分「刚发生」与「历史遗留」。

### 工程
- **i18n `t()` 回落链**（当前语言 → en → zh → key），为 ja/ko 等多语言扩展铺路（全量翻译留后续）。
- **E2E 测试基建**（`scripts/e2e/`，Playwright CDP 驱动真实 Obsidian）：`start-obsidian-debug.sh`（直接 exec 二进制传参 + allow-origins）、`probe-cdp.mjs`（端口/页面探针）、`probe-selectors.mjs`（UI 选择器校准）、`probe-ui.mjs`（UI 体检，抓布局数据）、`run.mjs`（完整 e2e：插件加载→开面板→发消息→流式回复→截图）、`run-all.sh`（构建+同步+启动+e2e 一键）。安全闸：脚本侧读 data.json 的 `settings.e2e` 才发真消息（防误发）。
- 新增 devDependency `playwright-core`；`.gitignore` 排除 e2e 截图产物。

## v2.0.2 — 2026-08-04

发布合规修复（Obsidian 市场审核口径）：日志弹窗、常驻指令弹窗、/resume 会话选择弹窗的标题由直接 `createEl('h3')` 改为 `Setting.setName(...).setHeading()`。无行为变更。

## v2.0.1 — 2026-08-04

独立化收官：与上游 BuddyBridge 的代码关系清零。全部 48 个源文件与上游逐行比对相似度 <30%（其中 45 个 <10%，styles.css 仅 7.5%），`LICENSE` 版权行、`NOTICE` 衍生声明、`README` 致谢同步移除。

- **行为等价重写**（表达式全新，公开 API 与持久化数据格式均不变）：`types`（设置迁移改为描述表驱动、uuid 改用加密随机源）、`ConversationManager`（工厂/查询/变更/持久化四段重组）、`cliPath`（候选路径表驱动 + 调用期读环境）、`main.ts`（分步启动 + 会话持久化单点）。617 项单测全程锁定行为。
- **styles.css 彻底档重写**：新增设计令牌（间距 5/7/10/14、圆角 3/7/10/16、accent 变量），组件分节重组、声明重排、数值换新（diff 配色改 `rgba(46,160,67)` / `rgba(214,69,65)`、气泡/卡片内边距、用量环粗细、缩略图尺寸等）。选择器集合与原完全一致（机器校验零缺失），视觉变化为刻意微调，需一轮回归手测。
- 无功能新增、无行为变更：本版只做独立性与代码整洁。

## v2.0.0 — 2026-08-04

架构级大版本。底层从「每条消息起一个进程」切换为 **ACP 持久会话协议**；在此之上完成三轮真实 GUI 手测 × wire 探针驱动的可靠性攻坚——CLI 的多个隐蔽行为（会话路由、配置生效、状态机死锁）被逐一实锤并防御。

### 架构：ACP 持久会话（provider 重写）
- 单进程 `codebuddy --acp` 常驻 + 多会话懒加载：上下文真保持，第二轮起明显加速；进程意外退出后重发消息自动 `session/load` 恢复，报错卡如实提示。
- 权限批准卡进气泡：Write（路径+行数）/ Edit（路径+diff 预览）/ Bash（命令全文）/ MCP 工具按卡批准；计划模式出「计划已就绪」卡，批准后**同一轮**继续执行，不再重发一轮。
- 工具调用增量渲染：同一调用一行就地演化（流式 → 完成），完成态出默认折叠的结构化 diff，vault 内 Edit 可一键撤销（多重安全闸门：文件已变/替换不唯一/纯删除均拒绝）。
- 会话分叉：标签右键「分叉当前会话」，CLI `/branch` 开出含全部历史的支线并自动切入。
- 双面板真隔离：主面板与侧栏各自绑定会话，定向停止互不误杀。

### 新增
- **@ 提及四源聚合**：子代理（`@reviewer`）/ MCP 服务器（`@fake`）/ Vault 笔记（`@[[名]]` 读正文）/ 任意文件（附件 chip）。
- **MCP 可视化管理**：列表增删改/启停/剪贴板导入；JSON 直编双向即时同步（合法即刷、非法不动）。子代理 JSON（CLI `--agents`）实测支持 tools/model 键。
- **自动会话标题**：首轮后 AI 命名（可关；手动改名不覆盖）。标题轮是**可抢占**后台任务——你一发消息它立即让位，绝不拖慢吐字。
- **思考力度七档**（thought_level）设置；`/effort` 改动同步回设置页（CLI 重启后保持）；「查看日志」可见全部出站配置请求。
- **原生图片**：截图 / Finder 复制 / 粘贴均生成图片块直接发送，无需 Read 工具；tiff 自动转 PNG。
- **vault 外附件授权窗**：发送前确认（允许一次 / 按路径总是允许 / 取消），取消则文件内容根本到不了模型——CLI 对 Read 一律自动放行（含 cwd 之外，探针实测），授权只能由插件把关。
- **inline edit 词级高亮**：变更词加深底色，不再是整行饱和红绿；弹窗关闭路径加固。
- Bash「输出」终端块（命令/stdout/stderr/退出码）；Agent「子代理输出」折叠块；流式渲染 150ms 节流合并。

### 可靠性攻坚（wire 探针实锤的根因与对策）
- **CLI 把 prompt 的事件流与模型上下文路由给「最近 new/load 的会话」，直接忽略请求里的 sessionId**（探针：A 的 54 个 chunk 全打到标题会话名下）。这是自动标题后无响应、fork 后原会话失效、双面板互扰的共同根因。对策：prompt 串行队列 + 队首再激活（重发 `session/load`）+ 误标事件纠偏路由（归给唯一在飞会话）。
- **`set_mode` / `set_config_option` 同样跟随活动指针**（探针：B 激活时对 A set_mode 无效）：灌配置前先激活目标会话，「完全访问仍弹卡」「设置不生效」同愈。
- **CLI 会话状态机可永久卡死**（GUI 日志实锤：`AGENT_ENDED` / `RUN_PREPARING` 被 `ignored invalid transition`，`cancelling` 死态后所有 prompt 进门即丢，重发无用）：零 chunk 落账即判定卡死，**自动重启进程自愈**，下条消息经 `session/load` 恢复上下文。
- Write/Edit 完成态丢失路径与 diff：rawInput 快照按 toolCallId 聚合、批准卡水合、空更新不再冲掉快照；撤销判定前路径规范化（相对→绝对）。
- Agent 最终文本重复 2-3 次：子代理中继与主代理总结两路同进正文；中继现归入 Agent 行「子代理输出」折叠块，正文只剩一遍。
- Reject 批准后泄露英文内部推理：thinking 永不升格为正文，拒绝轮写本地化固定终态。
- 未支持的 agent→client 请求此前一律不回（CLI 干等挂死）：现回 `method not found`。
- 模型菜单修复：CLI 列表自带 `auto` 导致的双 auto 去重；兜底列表补齐 `kimi-k3-1`，与 WorkBuddy 完全一致。
- 标题轮可被发送即时抢占（排队中被取消的轮次到队首直接作废），恢复持续吐字的响应感。

### 测试与工程
- **617 项单测**全绿；CLI smoke **14 项门禁**：握手/多轮/权限落盘/cancel/load 回放/plan 链/fork（含多词中文分支名）/交叉会话再激活。
- 新增 `scripts/acp-probe.mjs` 行为探针（write-perm / reactivate / titlefix / configroute / bypass / agent / attach / cadence 八场景），wire 级回答「CLI 到底怎么行为」，本次多数根因由它实锤。
- 「查看日志」弹窗每秒自动刷新；新增出站请求摘要、误标纠偏、prompt 前再激活、工具完成快照、卡死自愈等诊断行，排查不再靠猜。

## v1.5.0 — 2026-07-28

ROADMAP 第四阶段遗留项收官。**其中一项是修复：此前所有工具调用在界面上根本不显示。**

### 修复
- **工具调用块此前完全不可见**：CLI 的工具事件类型是 `tool_use`，而解析器只接受 `tool_call`，导致每一次工具调用都被静默丢弃——`toolName` / `toolDetail` 一路是死代码。修好后工具调用才第一次真正到达界面，本版其余功能均以此为基础。
- **长工具参数撑破布局**：工具条目会把含绝对路径的完整 JSON 铺开。此前虽写了 `text-overflow: ellipsis`，却因父元素是 flex 容器、子项默认 `min-width: auto` 而完全不生效，长文本把气泡一起撑开、出现横向滚动条，并把撤销按钮挤出可视区。

### 新增
- **行级 diff**：Edit / Write 的改动在工具块内以绿(+)红(-)行级 diff 展示，默认折叠，复用既有的 LCS 实现。
- **一键撤销**：vault 内的 Edit 改动可一键回退。三道安全闸门：文件已变化则拒绝、替换文本在文件中不唯一则拒绝、纯删除（新文本为空）不提供撤销——三种情况都只提示不改文件。Write 不提供撤销，因为 CLI 不提供被覆盖文件的旧内容，物理上无法回滚。
- **计划模式与计划卡片**：权限菜单恢复「计划模式（只读不改）」。该模式下 CLI 产出的计划以卡片呈现，可一键「按此执行」。由于 CLI 在非交互模式下无法原生批准计划（`ExitPlanMode` 必被拒绝），该按钮的实际语义是把计划正文重新发起一轮，卡片文案已如实说明；执行使用「自动接受编辑」权限，且**仅对这一次调用生效，不改动你的权限设置**。
- **`/resume` 会话选择器**：`/resume` 不带参数时弹出会话列表（按最近更新倒序，显示消息数与相对时间），选中即切换；带参数仍原样透传给 CLI。
- **无障碍改进**：ARIA 标签、`role="tablist"`/`aria-selected`、`:focus-visible` 焦点环（仅键盘聚焦时显示）、Esc 关闭补全下拉、chip 的 ✕ 与标签页支持 Enter/Space 激活、diff 展开头可键盘操作（此前撤销按钮对键盘用户完全不可达）。新回复经由独立的隐藏播报区通知屏幕阅读器，不会重复朗读整段历史。
- **补全下拉支持键盘**：`@` 与斜杠命令补全可用 ↑↓ 选择、回车确认，鼠标悬停与键盘高亮同步。此前下拉只响应鼠标，键盘按回车会把 `@` 当作正文发出去。
- **纯图片消息**：粘贴图片后无需再输入文字即可直接发送。

### 内部
- `parseFileChange` / `isPlanFilePath` / `formatConversationSummary` / `nextSuggestIndex` 等纯逻辑均在 `shared/` 并配单测，全量 526 项测试。
- `LICENSE` 恢复为标准 MIT 文本（此前因正文中插入说明段落而被 GitHub 判为 `NOASSERTION`），衍生说明移至 `NOTICE`。
- 新增发布工作流：打 tag 即校验 tag 与 `manifest.json` 版本一致、构建、测试、创建 Release，并为 `main.js` / `styles.css` 生成构建溯源证明（artifact attestations）。

## v1.4.0 — 2026-07-27

### 新增
- **上下文用量圆环**：输入区工具栏（发送键左侧）显示当前对话的上下文占用——14px 圆环，悬停出 `上下文用量 22.6k / 200.0k · 11%`，占比 ≥80% 时整环变红提醒该开新对话。没有用量数据的对话（新建、或历史旧对话）完全不显示该元素，不占工具栏横向空间——这正是它在 v0.3.0 因「圆环+常驻文字太占地方」被移除后，这次只保留圆环、把数字挪进悬停提示的原因。分母沿用设置项「上下文窗口上限」（默认 200000），窗口被改为 0 或负数时显示 0% 而非报错，用量超出窗口时封顶 100%。
- 新增纯逻辑 `usageTooltip` / `isUsageWarning` / `USAGE_WARNING_PERCENT`（`shared/contextUsage.ts`），含 6 项单测。usage 的采集与持久化链路（`parseUsage` → `Conversation.lastUsage`）自 v0.3.0 起一直在运行，本次只恢复 UI。

## v1.3.0 — 2026-07-26

### 新增
- **气泡内图片缩略图**：用户消息发出后，图片附件在气泡内以 40×40 缩略图显示（vault 内走 Obsidian 资源路径，vault 外读盘转 data URL）；图片已被清理或路径失效时自动降级为 paperclip + 文件名，不出现碎图。`ChatMessage.attachments` 语义由文件名改为绝对路径，旧消息经新纯函数 `isAbsolutePath` 识别后按原样显示，无需迁移。(#1)
- **粘贴图保留数量可配置**：设置页「上下文注入」组新增「粘贴图保留数量」，默认 20、最大 500，**填 0 表示不限制**（历史消息缩略图永不失效，代价是图片持续累积）。settings 版本 9 → 10。(#2)

## v1.2.4 — 2026-07-21

### 新增
- **动态模型列表**：插件启动时后台执行 `codebuddy --help`，实时拉取当前 CLI 支持的模型列表；模型选择菜单自动展示 CLI 返回的可用模型，新增模型无需插件更新即可出现。CLI 不可达或解析失败时回退到内置硬编码白名单，不影响使用。
- 新增纯逻辑模块 `providers/codebuddy/models.ts`（含 `parseModelList` / `fetchModels`）与对应单测 13 项。

### 改进
- `CodebuddyProvider` 新增 `availableModels`、`setAvailableModels()`、`getAvailableModels()`、`getScriptPath()`，模型菜单改为从 provider 获取列表。
- `utils/cliPath.ts` 新增跨平台 `spawnCli()` 辅助函数，统一 CLI 启动策略；原 `providers/codebuddy/index.ts` 中的 `isWindowsWrapper`/`isBareFallback`/`needsWindowsShell` 迁移至 utils 并复用。

## v1.2.3 — 2026-07-21

### 新增
- **附件文件名标签**：用户发送带附件的消息后，`ChatMessage` 新增可选 `attachments` 字段保存文件名；`ConversationManager.addMessage` 支持附件参数；渲染层在消息正文上方显示 paperclip + 文件名的 chip。不影响 prompt 注入、标题生成、搜索、导出；旧消息无 `attachments` 字段时正常渲染。

## v1.2.2 — 2026-07-17

### 修复
- **中文输入法 Enter 误发送**：输入法组字（有候选）时按 Enter 只确认候选、不再发送消息；候选为空时 Enter 才发送（Shift+Enter 换行不变）。判断抽为纯函数 `shouldSendMessage`（`isComposing || keyCode 229`），含 6 个单测。

### 新增
- **消息复制按钮**：每条消息鼠标悬停时，气泡下方浮出复制按钮，一键复制该消息原文；图标短暂变 ✓ 反馈，中英双语。

## v1.2.1 — 2026-07-17

### 修复
- **`spawn ENAMETOOLONG`（Windows）**：针对大笔记 / 大 `@` 引用提问时，整段 prompt 曾作为命令行位置参数传给 CodeBuddy CLI，超出 Windows 命令行长度上限（cmd.exe 8191 / CreateProcess 32767 字符）导致 spawn 失败、无法提问。改为经 **stdin** 传入 prompt（CLI 默认 `--input-format text` 从标准输入读），命令行只剩固定 flag，彻底消除长度限制，笔记多大都不再报错。(#3)

### 内部
- 品牌命名统一：清理面向用户文档与运行日志前缀里的历史项目名残留（`LICENSE` / `NOTICE` 的 MIT 归属致谢按许可证要求保留），并移除改名重构阶段的历史过程文档。

## v1.2.0 — 2026-07-14

### 新增
- **指令模式 `#`**：聊天框输 `#你的规则` 设一条**全局常驻指令 / 人设**，作为最前置块注入每条消息、对所有对话生效；弹窗可编辑，工具栏 `#` 按钮指示 / 编辑 / 清除。新增纯逻辑 `shared/instruction`（含单测），settings 升 v9。
- **`@` 引用扩展到任意文件**：从「仅 markdown 笔记」扩到任意 vault 文件——md 读正文嵌入，非 md 作附件路径交 CLI 读。
- README 重构：What's New 打头、功能亮点、致谢下沉。全量 253 测试全绿。

## v1.1.0 — 2026-07-13

### 新增
- **图片粘贴 / 拖拽 + 视觉**：聊天输入框支持 `Cmd+V` 粘贴截图、从访达拖拽图片文件。粘贴图落盘到 vault 内 `.obsidian/plugins/workbuddian/pasted/`（保留最近 20 张），以缩略图 chip 展示，交 CodeBuddy CLI 做视觉分析。新增纯逻辑模块 `shared/imageStore`（含单测），全量 241 测试全绿。

## v1.0.0 — 2026-07-13

首个面向 Obsidian 社区插件市场的稳定版：manifest 描述精简（只讲功能、≤250 字）、`authorUrl` 指向作者主页、去掉 console 噪音、README 增补「与同类插件的差异说明」。

## v0.4.0 — 2026-07-12

逐字流式 / 附件外部读取 / i18n 即时切换 / 设置页重构 / 标签右键菜单。

## v0.3.0 — 2026-07-12

输入区工具栏重构 + 选区注入 + 默认配色 + 界面语言；首个对外开源版本。

### 新增
- **输入区重构**：输入框改为带边框容器 + 框内底部工具栏，发送键改小图标（流式时变停止图标）。
- **模型下拉**：工具栏内点击弹出模型菜单，切换即持久化（复用 `MODEL_OPTIONS`）。
- **附件**：系统文件选择器挑任意文件 → 可删 chips → 发送时注入绝对路径，交 CLI 用文件工具读取（`shared/attachments`）。
- **授权模式**：工具栏盾牌菜单「默认 / 完全访问」，透传 `--permission-mode`；完全访问时盾牌带感叹号（`shield-alert`）。
- **4.1 上下文用量**：实测 CLI `result.usage.input_tokens` 提供数据（后因占地移除展示，采集层保留）。
- **选区注入**：追踪 `lastMarkdownView`，笔记选中即实时显示选区 chip，发送时作只读上下文注入（`shared/selection`）。
- **界面语言设置**：外观组下拉 Auto（跟随 Obsidian）/ 中文 / English（`applyLang`）。

### 改进
- **默认配色**：默认强调色改土黄 `#C8B487`（`primaryColor` 为空时的 CSS fallback，仍可自定义覆盖）；强调底文字（用户气泡 / 激活标签）改黑。
- **设置页精简**：模型 / 授权已在工具栏前台，设置页移除重复项。
- 理顺版本：`versions.json` 清理为 0.x 映射，`manifest`/`package.json` 补作者与仓库地址。

### 测试
- 189 项测试全绿（v0.2.0 的 156 → 189），新增 `attachments`/`contextUsage`/`selection`/`cliOptions` 等纯逻辑单测；全程 TDD。

## v0.2.0 — 2026-07-11

第四阶段长任务收官版本。

### 新增
- **3.2 斜杠命令安全透传**：`/clear` 本地新建对话，其余 `/` 命令跳过 context 注入原样透传给 CLI。
- **3.3 输入 `/` 自动补全**：内置命令表 + 扫描 vault `.codebuddy/commands/**/*.md` 自定义命令（`commandNameFromPath` + frontmatter）。
- **1.3 友好错误卡片 + 重试**：错误以卡片呈现（⚠️ + [重试] [打开设置]）；`sendMessage` 解耦出 `sendText`，重试经 `deleteLastExchange` 重发。
- **2.2 导入/导出设置**：`exportSettings` 复制 JSON / 粘贴导入走 `migrateSettings` 容错。
- **4.2 文件引用 chips**：`@[[note]]` 在输入框上方可视化为可删除 chip（`renderReferenceChips` + `removeAtReference`）。
- **4.3 Inline Edit + Diff**：命令「用 CodeBuddy 编辑选区」→ 指令 Modal → 调 CLI → `lineDiff`(LCS) 行级 diff Modal → 接受写回。
- **4.4 i18n 中 / 英**：`src/i18n/index.ts` 98 个中英字典 key + `t()`，`initLang` 跟随 Obsidian 界面语言（发给 CLI 的 prompt 与 `[WB]` 日志保持中文）。

### 决策
- 3.4 交互式命令：暂缓（插件侧再造命令 UI 收益低）。
- 4.5 移动端：砍（`child_process.spawn` 本地 CLI，移动端不可行）。
- 4.1 上下文用量：待 CLI 提供 token 数据再做。

### 测试
- 156 项测试全绿（v0.1.0 的 107 → 156），含 `lineDiff`/`editPrompt`/`slashCommand`/i18n 等纯逻辑单测。

## v0.1.0 — 2026-07-11

首个入库版本。

### 新增
- 品牌小猪图标（原图 base64 内嵌，ribbon 按钮 + 侧边栏 tab）。
- **2.1 自定义主色调**：设置页原生取色器 + 「恢复默认」，`--workbuddian-primary` 经 `document.body` 单点注入，CSS `var(--workbuddian-primary, var(--interactive-accent))` 回退。
- **3.2 斜杠命令安全透传**：`parseSlashCommand`；`/clear` 本地新建对话，其余 `/` 命令跳过 context 注入原样透传给 CLI。
- **3.3 输入 `/` 自动补全**：内置命令表（`BUILTIN_SLASH_COMMANDS`）+ `extractSlashQuery`/`filterSlashCommands`，复用 @ 补全下拉。

### 改进
- **2.2 设置页重构**：按「CodeBuddy 连接 / 上下文注入 / 外观」分组 + 底部「重置为默认」（二次点击确认），`onload` 与重置复用 `applySettingsToApi()`。
- **1.3 友好错误卡片 + 重试**：`ChatMessage.isError` + `renderErrorCard`（⚠️ 图标 + 文案 + `[重试] [打开设置]`）；`sendMessage` 解耦出 `sendText`，重试经 `deleteLastExchange` 重发最近一次出错的消息。

### 测试
- 135 项测试全绿（`parseSlashCommand`/`extractSlashQuery`/`filterSlashCommands`、`ConversationManager` 的 `setError`/`deleteLastExchange` 等纯逻辑）。

### 备注
- ROADMAP 3.4 交互式命令暂缓（评估收益低）；`.codebuddy/commands` 自定义命令扫描 YAGNI 暂缓。
