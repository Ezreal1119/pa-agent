# 企业微信接入（VPS 原生部署）

Bridge 位于 `integrations/wecom-bridge/`，是独立的 Node.js 进程。通过企业微信智能机器人的长连接收发消息，通过本机 `http://127.0.0.1:4321/api/wecom/...` 调用现有 Product Agent。模型、产品技能/记忆、UMS 按需技能、五轮上下文、文件工具均复用后端。无需 Docker，无需企微账号密码，无需开放 4321 或公网消息回调端口。

需要在企业微信智能机器人配置页启用长连接、取得 Bot ID 与 Secret，并授权消息能力。SDK 的协议说明见 [企业微信官方 Node SDK](https://github.com/WecomTeam/aibot-node-sdk)。同一 Bot ID 只能由这一份 Bridge 负责，避免另外启动参考项目中的机器人。

## 同步代码与依赖

先在 Mac 提交并推送本次代码。VPS 按现有分支更新；下列操作按你已经选择的 **root 运行方式**。后续更新代码前，如果 Bridge 已安装运行，先单独执行 `systemctl stop wecom-bridge.service`；首次安装还没有这个服务时只需停止 Agent：

```bash
systemctl stop product-expert.service
cd /opt/ProductExpertCloud
git pull --ff-only
npm ci
npm run build
npm run test:wecom
```

`npm ci` 必须执行，本次新增精确版本 `@wecom/aibot-node-sdk@1.0.7`。不需要新增 Python 依赖；PDF/Word/PPT 等继续使用之前安装的文件处理环境。完整回归仍可运行 `npm test`。`test:wecom` 使用本地模拟模型和企微传输，同时真正执行文件工具，不会连接真实机器人。

## 配置 .env

保留已有模型、管理员和文件处理配置，在 VPS `.env` 追加以下字段；不要把真实密钥提交 Git：

```ini
WECOM_ENABLED=true
WECOM_BOT_ID=你的机器人ID
WECOM_BOT_SECRET=你的机器人Secret
WECOM_API_TOKEN=随机生成的本机API凭据
AGENT_MAX_CONCURRENT_RUNS=4
AGENT_RUN_QUEUE_LIMIT=8
WECOM_MAX_CONCURRENT_RUNS=2
WECOM_QUEUE_LIMIT=8
WECOM_RUN_TIMEOUT_MS=900000
```

`WECOM_API_TOKEN` 是本项目自己使用的凭据，并非企微 Secret，也不是模型 API Key。执行下面的命令生成一次，将输出填入 `.env`，至少 32 字符；Agent 与 Bridge 从同一个 `.env` 读取它：

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
chmod 600 .env
```

`WECOM_AGENT_URL` 未设置时使用 `http://127.0.0.1:${WEB_PORT}`，默认 4321。只接受本机 HTTP 根地址；不需要 Web 登录 Cookie，也不受浏览器七天登录到期或服务重启影响。更换 WECOM_API_TOKEN 后需要分别重启 Agent 与 Bridge；只更换企微 Bot ID/Secret 时只需重启 Bridge。

到 Web 的 **Agent 设置**启用至少一个所需文件工具（各项独立开关）；已保存的 Web 设置优先于 `FILE_TOOLS_ENABLED`。图片识别及文档中的视觉分析仍需要已有 `VISION_LLM_*` 配置，扫描 PDF 能否识别也取决于视觉配置。Bridge 不绕过任何工具开关、文件权限和输出校验。

### 工程小管家私聊通知

在同一台 VPS 上，可以复用此 Bridge 已连接的机器人发送工程小管家的站内通知。在 ProductExpertCloud 的 `.env` 设置 `FAE_WECOM_DM_API_TOKEN`，与工程小管家的 `WECOM_DM_API_TOKEN` 一致，并在工程小管家启用 `WECOM_DM_MODE=shared_bot`。

```dotenv
FAE_WECOM_DM_API_TOKEN=与工程小管家一致的内部凭据
# FAE_WECOM_DM_URL=http://127.0.0.1:4174
# FAE_WECOM_DM_BOT_ID=多机器人时指定已配置的BotID
```

默认使用第一个已配置的机器人。重启 `wecom-bridge` 即可加载配置。工程小管家不可用时，Bridge 会继续处理原有聊天和通知。移除上述 FAE 参数并重启 Bridge 即可关闭这一路通知。

## 安装两个 systemd unit（首次接入必须做）

仅 `git pull` 不会更新 `/etc/systemd/system` 中的 unit。本次需要安装两个文件，并创建运行目录：

```bash
cd /opt/ProductExpertCloud
install -d -m 700 .data/wecom
install -m 644 deploy/product-expert.service /etc/systemd/system/product-expert.service
install -m 644 deploy/wecom-bridge.service /etc/systemd/system/wecom-bridge.service
systemctl daemon-reload
systemctl enable product-expert.service wecom-bridge.service
systemctl restart product-expert.service
systemctl restart wecom-bridge.service
systemctl status product-expert.service wecom-bridge.service --no-pager
```

现有 `product-expert.service.d/user.conf` 的 root 覆盖配置会保留；新 Bridge unit 按本次用户部署约定使用 root。若以后改用专用用户，两个服务及 `.data/wecom` 的目录归属必须一致。

两个服务独立管理，不配置 Requires/PartOf 或互相 Wants。Bridge 的 `After=product-expert.service` 只在两者同时启动时安排顺序，不会自动启动或停止 Agent。日常分别执行：

```bash
systemctl start product-expert.service
systemctl stop product-expert.service
systemctl restart product-expert.service

systemctl start wecom-bridge.service
systemctl stop wecom-bridge.service
systemctl restart wecom-bridge.service
```

停止 Bridge 后 Web/Agent 继续运行；停止 Agent 后 Bridge 仍可维持企微连接，但不能回答问题。Bridge 启动时会等待本机 API，后端未运行时会在日志报错并由其自身 systemd 重试。先启动 Agent 再启动 Bridge。若此前已经安装旧的 `product-expert-wecom.service`，先停止旧服务，安装更新后的主 unit 与新 `wecom-bridge.service`，移除旧 unit 后 daemon-reload，避免并行运行两份桥。

查看企微连接状态和收发错误：

```bash
journalctl -u wecom-bridge.service -n 100 --no-pager
journalctl -u wecom-bridge.service -f
```

看到 `WeCom authenticated: ...` 表示长连接认证成功；这不等于模型或文件处理已经验收。Bridge 异常会独立重启；主服务不因 Bridge 配置错误而停止。没有启用 `WECOM_ENABLED` 时 Bridge 正常退出，Web 可照常运行。

## 使用方式与并发

- 单聊：每个用户一个会话。
- 群聊：每个群共享一个会话，所有成员共享上下文，同一群的消息按顺序处理。
- 不同机器人独立命名空间；对话映射持久化，重启保留。
- 私聊收到企微 `event.enter_chat` 时立即通过 `replyWelcome` 发送 AI Patrick 欢迎语，不调用模型；触发频率由企微控制（当前 SDK 描述为当天首次进入单聊），群聊不发送欢迎语。
- 直接提问，或发送带图片的文字/引用文件提问。
- 单独上传文件时先回复“已收到”，不启动模型。随后 30 分钟内发送处理要求，会将待处理文件与问题绑定；群聊的待处理文件按上传者管理，其他成员的下一条普通问题不会自动消费它。进入 Agent 上下文后仍是群共享内容。
- 多份待处理文件可以指定文件名，或明确说“处理全部附件”。有歧义时不会擅自选择。
- 任何以 `/clear` 开头的消息均清空当前上下文、保留自定义角色，回复“已清除当前的会话历史。”。旧 `/new` 和“新建对话”作为兼容入口继续可用；群内任何成员操作都作用于该群。旧记录和附件留在后台归档，沿用闲置三十天清理规则，不会进入新上下文。
- 支持 PDF、DOCX、PPTX、XLSX、PNG/JPEG/WebP，以及TXT/MD/LOG/JAVA/JSON/CSV/HTML/XML/YAML/PY/JS/TS等UTF-8纯文本。纯文本复用read/grep，不调用文档转换或视觉模型。旧版 DOC/PPT/XLS、视频暂不支持；语音仅使用企微已经提供的转写文本。
- Excel 标书填写输出新 XLSX，原件不变。后端 `output` 事件及本轮结构化输出记录决定回传哪些文件，不解析模型回答中的路径、文件名或 fileId。多个已发布的产物都会发送。

HTTP Agent 全局默认最多 4 个运行，等待队列最多 8 个，**Web、企微和 MCP 共用该上限**；MCP 默认最多 12 个未完成任务，可用 `MCP_PENDING_LIMIT` 调整。同会话排队期间也不允许重复运行。Bridge 自己最多 2 个处理任务、另有最多 8 个等待位置；队列满会明确回复稍后重试。文件工具维持原有全局串行队列。HTTP 运行耗时记录从取得运行名额开始计算，排队时间不计入模型运行指标。

附件单文件上限为 `FILE_MAX_BYTES` 与 30 MiB 的较小值，单条消息最多 20 个、合计最多 60 MiB。Bridge 全局一次只下载一个附件批次，以有界流读取加密内容，再使用官方 SDK 解密；不同时保存多份大文件到内存。附件先暂存在 inbox，再顺序上传到现有会话文件目录。处理完成后删除暂存件。已绑定到会话的文件仍遵循原有会话手动删除和闲置三十天清理规则。

Bridge unit 另外限制 Node heap 为 192 MiB、整个 Bridge 为 300 MiB；这和主服务的 2600M 上限分开计算，并非预留内存。2 核/4 GiB VPS 的真实峰值和模型质量仍应在实际业务验收中观察，需要时把两个并发字段都改为 1。

## 手动查看欢迎语（隐藏命令）

私聊或群聊发送任何以 `/welcome` 开头的消息，忽略尾随内容，立即回复与自动欢迎语相同的文案。此命令不出现在欢迎语菜单中，也不调用模型、创建或清空会话、修改角色设置、消费待处理附件，或退出正在进行的角色输入流程。图文混合消息中的该命令同样优先处理，不下载其附带文件；重复回调仍按消息ID去重。

手动命令使用普通消息回复链路，便于随时检查欢迎文案，不依赖平台当天是否再次产生 `enter_chat`。它不伪造或补发进入会话事件，因此不能代替对自动进入事件的真实企微验收。仅更新Bridge代码后重启Bridge即可启用，不需要新增环境变量、后端API或systemd配置；应用不自动重启生产服务。

## 自定义角色与回答风格

任何以 `/role` 开头的文本（含任意尾随内容）都打开设置提示，不把尾随内容直接当角色。提示显示销售产品助理、技术支持助理、日常工作助理三个示例，以及当前设置。随后由发起者发送非空纯文本，最多12000字符；保留完整原文、首尾空格、段落及标点，替换旧设置，回复“角色与回答风格已更新。”。设置输入不进入模型或聊天历史，也不消耗模型 Token。

在设置流程中精确输入“取消”会退出并保留旧值；输入“清除”会删除自定义角色、恢复默认并退出。空白、文件、带引用的消息不会保存成角色，提示重新输入；其他群成员的普通消息照常问答。任何群成员都能重新发送 `/role` 接管设置；只有当前发起者的下一条纯文本能提交、取消或清除。“取消”“清除”在设置流程之外是普通聊天文字。`/clear` 在任何状态都优先执行并退出设置。

角色按 `[botId, "single", userId]` 或 `[botId, "group", chatId]` 独立保存，群聊全员共用一份角色；不影响该群成员的私聊、其他群、其他机器人或普通Web/MCP运行。后端将它放在 System message 的最后，以 `# User Role & Style` 标题置于 Extra MEMORY 后。每轮固定快照，工具轮次内不变；修改从下一轮生效。未设置时省略整个段落。角色不写公共记忆、不赋予额外工具权限，清空对话、会话过期和服务重启均保留。

Bridge 固定命令优先于模型队列和附件下载，不显示“AI Thinking”。角色接口暂时失败时保留命令进度、提示重试，后续同范围问题等待命令完成；不会报告虚假成功。清空会取消该范围此前的运行、排队及待发送结果，停止旧后端任务后创建并绑定空白会话。范围版本号拦截迟到回复/文件；新的清空确认会等待已开始的投递结束。已经出现在企微客户端的消息气泡不会被移除。

仅本机 Bridge Bearer 凭据可访问 `GET/PUT/DELETE /api/wecom/role?scope=<URL编码的JSON数组>`；scope为上述三元组。GET返回 `{text: string|null}`，PUT正文为 `{text: "完整原文"}`，DELETE正文为 `{}`。凭据、来源及scope校验保持严格，不提供普通Web/MCP角色设置接口。问答使用已有 `wecomSender` 身份由后端选择角色，不接受请求直接传入 `role` 或 `userRoleStyle`。

新增后台存储 `.data/wecom/roles.json`（原子保存、0600），Bridge状态的可选 `scopes` 保存等待输入者和范围版本，命令进度沿用 `jobs`；缺失新字段按未设置兼容，不迁移或覆盖旧业务资料。角色不会随会话清理删除。两项服务仍各自单实例，不能多进程共写状态。

升级无需新依赖、环境变量或systemd修改。按原部署方式更新代码、构建和测试后，先更新主Agent，再更新Bridge；两个服务都需要重启才能启用完整功能。仅改Bridge会因缺少新接口而失败。部署操作由管理员执行，不由应用自动重启生产服务。

## 文件链接与余额命令

欢迎菜单新增 `/files 获取相关资料，文件或者工具`。先发送 `/files`（前缀匹配，尾随内容忽略），机器人提示后再单独发送需求，如“给我K388Pro的SDK”。下一条非空纯文本（不超过12000字符）包含首尾空格和换行原样提交到现有 `get_file_link_from_library` 的固定云端API；不调用模型，不附加会话、记忆或附件，不自动下载或上传文件，只返回接口实际给出的HTTP(S)链接。没有精确匹配时标明候选，没有可用链接时明确告知。普通聊天中的原有模型工具保持可用。

此模式只接收发起者的下一条需求，群内其他成员的普通聊天照常处理；其他成员发送 `/files` 可接管该群的输入。私聊、群、机器人分别隔离，等待输入状态重启保留。输入“取消”退出；此模式中的“清除”是查询原文，不删除角色。引用/图文/附件输入会提示重发纯文本，保留等待状态且不下载附件。`/role` 与 `/files` 可互相切换，`/clear` 退出并取消此前查询；`/welcome` 和余额命令保留等待模式与待处理附件。

`/patrick_balance` 是隐藏前缀命令，不出现在欢迎菜单；调用 [DeepSeek官方余额接口](https://api-docs.deepseek.com/api/get-user-balance/) `GET https://api.deepseek.com/user/balance`，显示币种、总余额、赠送和充值余额及账户可用状态，不调用模型。沿用联网工具的官方密钥选择：优先已有 `DEEPSEEK_API_KEY`；未设置且 `BASE_URL` 直连 `https://api.deepseek.com` 时复用 `API_KEY`，其他服务商密钥不发送给DeepSeek。联网工具开关不影响余额查询。隐藏仅表示不列入菜单，持有机器人使用权限的用户知道命令后也能查询。

`POST /api/wecom/files` 只接受 `{prompt: "完整原文"}`；`GET /api/wecom/balance` 无查询参数。两者仅开放给本机Bridge Bearer，不接受Web登录Cookie代替认证；`/files` 遵守Agent设置中的资料库链接工具开关，不依赖二进制文件工具开关。外部查询采用独立的2并发/8等待上限，不占模型运行队列；查询会提示“正在查询”，失败明确回复，由用户重新发命令重试，不无限自动重查。已保存结果的投递失败仅重试投递，不重查接口。

升级无新增依赖或systemd修改；更新代码、`npm run build` 后，先重启 `product-expert.service`，再重启 `wecom-bridge.service`。余额缺少官方密钥时在VPS `.env` 配置已有 `DEEPSEEK_API_KEY` 后重启主服务即可。完成后发送 `/welcome` 查看新菜单，再分别测试两步 `/files` 与隐藏余额命令。

## 定时余额私聊通知

Bridge 每天按**北京时间10、11、12、15、16、17、18、20、22点**，通过现有 `/balance` 接口查询DeepSeek官方余额并主动发送私聊，不调用模型，不需要电脑或网页在线。每15秒检查一次当前整点分钟，系统时区不影响计算；VPS、主Agent、Bridge及机器人长连接需正常运行。

**收件人只取全局 `WECOM_NOTIFY_USER_ID`**。为空则完全关闭，绝不回退到群、历史对话、其他联系人或 `WECOM_BOTS[].notifyUserId`。多机器人时只由配置列表的第一个机器人发送一份；该机器人离线不会切换其他机器人。更改环境变量需重启Bridge。不要将群chatid填进此用户ID字段。

每个时点在现有0600权限的 `.data/wecom/bridge-state.json` 中先保存 `balanceSchedule` 检查点，再查询/发送；重复检查、重连或同分钟重启不重复发，也不因系统时钟回拨补发。只记录最近时点和claimed/sent/failed/skipped状态，不保存余额正文、密钥或旧收件人。检查点无效时仅停用此项通知并记日志，保留聊天状态。服务关闭取消尚未完成的查询，断线后不发送迟到结果。

错过整点分钟不补发；查询失败会向同一指定用户发送一次明确的失败提示，可手动用 `/patrick_balance` 查询。发送异常或崩溃后的不确定投递不自动重试，因此可能漏掉当次报送；下一个时点照常运行，避免重启后重复刷屏。正常发送确认后保存sent状态。通知独立于聊天任务，不改变 `/files`、`/role`、`/clear`、消息转发或模型队列。

本次无新依赖、环境变量或systemd安装。如果上次余额命令已经部署，更新代码后只需 `systemctl restart wecom-bridge.service`。沿用已有 `WECOM_NOTIFY_USER_ID` 和DeepSeek官方密钥；不需要再配置timer或手动触发发送。如果上次新增 `/balance` 的后端尚未更新，先构建并重启 `product-expert.service`，再重启Bridge。真实企微收发需部署后在下一个时点验收。

## 重启与投递恢复

运行数据使用权限 600 的原子 JSON 文件，放在 Git 忽略的 `.data/wecom/`：

- `bridge-state.json`：会话映射、待处理附件引用、消息去重与待投递任务。
- `api-sessions.json`：后端登记的企微会话归属；企微凭据只能操作这些会话，不能读取 Web 专属会话、模型配置或修改 Agent 设置。
- `inbox/<jobId>/`：尚未交给后端的临时附件；传输故障恢复所需，完成后删除。
- `bridge.lock`：阻止同一数据目录启动多个 Bridge；异常退出的失效 PID 锁可自动恢复。

去重使用 `botId + msgid`，完成记录最多保留七天、最近一万条；活动任务不会因数量清理而丢失。消息正文在成功投递后从桥接状态移除，正式历史仍保存在现有 session JSONL。

排队任务可恢复；运行中断时先查询已有 run 记录及产物，不自动重新执行可能写记忆或填表的未知任务。结果发送失败会延迟重试，已经成功记录的文本片段和文件不会再次发送。平台确认成功到本地记录落盘之间仍存在崩溃窗口，因此不承诺消息投递严格 exactly-once。收到“运行中断，未自动重跑”时先查看 Web 记录，再决定是否重发。

企业微信回调回复失效时，会尝试通过主动消息接口投递结果；长回答按 UTF-8 字节分段，不按中文字符数截断。服务重启与长连接断开期间的消息能否由平台补发，取决于企微机制；没有承诺离线消息绝不丢失。

## 多机器人

可选用一个 JSON 数组替代单个 Bot ID/Secret：

```ini
WECOM_BOTS='[{"botId":"bot-1","secret":"secret-1"},{"botId":"bot-2","secret":"secret-2"}]'
```

每个机器人独立长连接与会话命名空间，共享 Agent 与上述全局并发上限。不要给同一个 Bot ID 开第二份 Bridge。

固件隐藏命令 `/firmware` 在群聊中按机器人显示名处理输入首尾的 @提及，默认名 `AI Patrick`。单机器人可设置 `WECOM_BOT_NAME`，多机器人可在各条目设置 `name`（例如 `{"botId":"bot-1","secret":"...","name":"技术助手"}`），名称须与企微显示名一致。此设置仅用于固件输入解析，不更改欢迎语或企微侧名称；修改后重启 Bridge。详见 [固件流程](firmware.md)。

## 验收顺序

1. 单聊问一个简单产品问题，再换另一个用户问，确认上下文隔离。
2. 同一群两个成员先后追问，确认共享上下文；两个不同群确认独立。
3. 分别上传 PDF、DOCX、PPTX、XLSX，发送明确处理要求，确认对应工具执行。
4. 上传一份 Excel 标书，要求根据产品资料填写，下载返回文件，核对单元格、格式、公式和原件未改动。
5. 两个用户同时提问，观察响应和 VPS 内存；分别重启两个服务，确认旧对话可继续；单独停止 Bridge 时确认 Web 不受影响。

本机模拟传输和真实文件工具测试通过，不代表企微真实认证/群聊回调/主动消息权限、供应商模型回答质量或 VPS systemd 已经完成验收；需要配置真实机器人后按以上步骤确认。

## 企微联系人备注与消息通知

Web 左侧 **企微联系人** 显示机器人实际收到过消息的 User ID。私聊和群聊里的同一发送者共用一条备注（按 Bot ID + User ID 区分不同机器人），支持搜索、保存和留空清除。群消息登记的是成员 User ID，不把群 chatId 当作人。列表会从现有 bridge-state 中的单聊映射及仍保留的群消息记录导入身份；后续通过 Bridge 的独立事件队列登记，即使未启用通知也可维护备注。删除/新建对话不清除联系人或备注。

**Recent conversations** 中的默认企微私聊标题会优先显示联系人备注，例如“企微 · 张三”。修改或清空备注后刷新首页即可更新；群聊可在独立群卡片备注，默认群标题显示该群备注；手动改过的会话标题保持原样。后端按确切的 Bot ID + User ID（群聊用 Chat ID）关联会话，只为列表提供 `displayTitle`，不改原始标题、排序时间、会话日志或模型上下文。当前 Bridge 映射、保留的历史任务及带私聊范围的统计游标均可关联；无法明确识别范围的旧会话保留原名，不根据标题猜测身份。此次部署需构建并重启 `product-expert.service`，无需新增环境变量或重启 Bridge；日后仅改联系人备注不需要重启。

在 VPS 现有 `.env` 增加：

```ini
WECOM_NOTIFY_USER_ID=你的企微UserID
```

该值既是主动通知接收人，也用于排除该用户自己在私聊和群里的消息。留空关闭消息转发。多机器人可在 `WECOM_BOTS` 各项中指定 `notifyUserId` 覆盖全局值，显式空字符串可单独关闭；各机器人需有向对应用户主动发消息的权限。修改该配置后单独重启 Bridge；此次首次升级还新增后端联系人接口与 Web UI，因此先同步并构建代码，再分别重启两个服务。以后只修改备注不需要重启。

通知使用：

```text
🔔 Product Expert 收到一条新消息

对话人：赵芮同
类型：群聊
群聊：群的 chatId
时间：10/19 00:15

> 请按 i9200 资料填写这份标书。

附件：需求表.xlsx

问题 UUID：xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
查看回答：/patrick_detail xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
```

### 按问题 UUID 查看 Agent 回答

已接收进入问答队列的普通提问会在上述通知中附上问题 UUID 和可复制的 `/patrick_detail <uuid>`。用通知接收账号私聊发送该通知的机器人，即可获取该次提问的 Agent 回答：排队时显示尚未开始，运行时显示当前已输出的正文，完成后显示完整回答，失败、停止或重启中断会标明状态。再次查询仍定位同一次提问，不返回后续追问的答案。长回答使用现有分段投递，不重新推理、不占用 Agent 执行名额。仅发送附件时会显示附件接收及等待要求的状态。

命令只对该机器人当前配置的通知接收账号开放，群聊和其他用户不能查询；多机器人的 `notifyUserId` 覆盖规则保持一致。问题还绑定通知产生时的接收账号，后来更换接收人不会将旧问题开放给新接收人。已经准备好但尚未投递的查询结果在恢复发送前也重新检查接收账号。查询仅包含回答正文和状态，不返回模型思考、工具参数/结果、系统提示词或附件内容，不自动重新发送附件。

UUID 使用现有 Bridge 任务 ID，任务持久保存到 `.data/wecom/bridge-state.json`，并精确关联后端 sessionId/runId；通知重试、服务重启及 `/clear` 新建会话后仍可查询保留中的旧回答。带查询关联的已完成任务保留最多30天，仍受现有最近10000条已完成任务上限约束；其他任务继续保留7天。后端会话过期或被管理员删除后，查询明确返回记录不可用。升级前的通知没有 UUID，不自动回补；队列拒绝或不支持的消息继续通知，但不附没有实际问答任务的查询编号。

部署时构建并重启 `product-expert.service` 和 `wecom-bridge.service`。复用已有 `WECOM_NOTIFY_USER_ID` / `WECOM_BOTS[].notifyUserId`，无新凭据或依赖。后端新增仅供同机 Bridge 使用的 `GET /api/wecom/sessions/:sessionId/runs/:runId/detail`，沿用 Bridge Bearer、loopback Host/Origin 和会话归属校验。

“对话人”取发送者的最新备注，未备注显示 User ID；不再显示“会话”名称，不依赖 Web 对话重命名。时间固定为北京时间。通知只包含用户消息、附件名称/类型和身份，不含助手回答、推理、工具结果或文件内容。一般在收到消息后发送；附件最多等5秒取得文件名，未能及时取得时先显示类型，不等待 Agent 回答。群里仅转发机器人实际收到的回调，不能监听未发给机器人的消息。

所有当前新收到的消息都会尝试登记/通知，包括问答排队已满和不支持的消息类型；同一 Bot ID + msgid 去重，不回放启用前的历史通知。通知队列与 Agent 执行名额分开，发送慢/失败不阻塞用户问答，失败退避重试；长文本按18,000 UTF-8字节分段并保存成功进度，重启只补发未确认部分。尚未投递任何片段时，每次发送（包括重启后恢复已缓存的通知正文）都会按后台最新备注重建文案；有备注时“对话人”仅显示备注，不附User ID。已经推送的消息不会因之后改备注而自动回改，已确认部分分段保持原文以便继续投递。接收人配置变化时不会把旧待发内容转发给新的接收人。

数据位于 Git 忽略的 `.data/wecom/`：

- `contacts.json`：后端独占写入的身份及备注，原子保存、权限600，独立于session生命周期。
- `message-events.json`：Bridge 独占写入的身份登记/通知任务，最多500个未完成任务；完成后删除消息正文和分段内容，去重记录最多七天/一万条。失败任务最长保留30天，超过期限停止投递并移除正文。队列满或存储失败会记录 Bridge 日志，正常问答继续。

Web 管理接口 GET `/api/wecom-contacts`、PATCH `/api/wecom-contacts/:contactId` 需要现有管理员 Cookie 和修改请求令牌。Bridge 只可 POST `/api/wecom/contacts` 登记身份并获取当前备注，不能通过该接口修改备注；备注不进入 Agent 模型上下文。联系人文件故障不会自动重置已有备注，事件队列故障会停止本次进程的通知/登记模块并保留正常问答。平台确认后到本地落盘之间仍有崩溃窗口，不承诺严格 exactly-once。


## 联系人与用量统计

Web 左侧“企微联系人”打开独立的 `/wecom-contacts` 页面。可备注、搜索、刷新每个 Bot ID + User ID，并查看该人的提问次数、输入/输出/总 Token 和 usage 覆盖情况。群聊与私聊合并到发送者；群中共享上下文的消耗归本轮提问者。

- 一次实际开始的 Agent run 算一次提问，包含失败和停止；文件先上传等待指令、`/new`、队列拒绝不算。
- 包含工具循环的多次模型请求及文件工具结果已返回的专用视觉 usage；缓存命中不会重复加一次视觉调用，SDK 输入包含缓存 Token，输出已包含其报告的思考 Token。
- 升级前不回填。缺失/中断未返回的 usage 不估算；页面显示“未记录”或不完整比例。此统计用于调试，不能保证与供应商账单逐笔一致。
- 累计数据和去重游标保存在 `.data/wecom/contacts.json`，会话删除或30天过期仍保留。正常重启会继续累计；对话重新打开时按已持久化的 run 快照修复增量，重复恢复不重复计数。
- 需要 Agent 和 Bridge 都更新并分别重启。旧 Bridge 不传 `wecomSender` 仍能问答，但不产生新的联系人统计；没有新增 `.env` 设置。


纯文本附件详细白名单、编码要求见 [文件工具说明](file-tools.md#纯文本聊天附件)。部署这次改动需先构建，再同时重启主服务与Bridge；不改.env、不新增工具或Python依赖。


## 2026-10-21 消息提示调整

进入聊天不再主动发送欢迎消息。用户发消息后，初始等待提示统一为 **AI Thinking...**。Product Expert API 无法连接或返回 HTTP 502/503/504 时提示“服务正在升级中，请稍后尝试。”；Bridge 可在主服务暂未就绪时独立上线。已接受但结果未确认的 run 继续恢复，不自动重跑。此更新只需发布代码并重启 `wecom-bridge.service`，无需修改 `.env`。按本轮要求未执行验证。

## Sync 完成通知

Sync 结束后自动私聊发送结果和“上次 Sync 完成到本次完成”的区间模型消费，沿用余额通知的全局接收账号与第一个机器人，无需额外时间设置。手动 Sync/Re-Sync 与自动 Sync 都支持，自动多批只汇总一次，空/忙/已处理跳过不发送。费用按适用价格估算，缺用量/价格和历史缺口明确注明。后台通知与 Bridge 分段检查点在重启后保留，离线恢复不重新执行同步。详见 [Sync 完成通知](sync-notifications.md)。本次更新需构建并分别重启 Agent 与 Bridge，没有新增依赖、timer 或必填配置。


### 联系人与群组独立卡片

`/wecom-contacts` 在同一列表显示独立的 **Contact / Group** 卡片，不使用页签切换。个人显示 User ID；群显示 Chat ID，均展示所属机器人，可分别备注、搜索。群备注只在本系统使用，不修改企微平台的实际群名；默认群会话标题可显示群备注，手动修改过的会话标题保持原样。

后台兼容原有 `contacts.json`，继续保留个人 ID、备注、统计和游标；新增可选的群记录及独立群游标。已有联系人群关联和 Bridge 群会话映射会导入群卡片，不伪造历史 Token；原始会话运行记录可用时，加载会话可幂等补记对应群统计。已删除或缺失的历史运行不会从个人总量反推群用量。旧群关联只有联系人观测时间时，导入卡片的首次/最近观测时间采用该关联的联系人记录时间；后续群消息更新真实观测时间。

群消息同时计入群卡片和发言人卡片；页面总览只汇总个人统计，避免重复。群统计包含共享上下文和本轮工具触发的模型请求，不是账单。GET `/api/wecom-contacts` 仍返回兼容的 `contacts`，并增加 `groups`；管理员 PATCH `/api/wecom-groups/:groupId` 可修改群备注，沿用登录和请求令牌检查，Bridge 不能编辑备注。

Sync 完成后可通过 `WECOM_SYNC_GROUP_CHAT_ID` 和可选 `WECOM_SYNC_GROUP_BOT_ID` 向一个群发送结果摘要。个人完整通知及原余额通知保留。详见 [Sync 通知](sync-notifications.md#群摘要通知)。
