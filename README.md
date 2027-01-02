# RelayAPI

RelayAPI - 一站式管理你的 Codex OAuth

[快速开始](#快速开始) | [Web 访问密钥](#web-访问密钥) | [管理后台](#web-管理后台) | [LinuxDO](https://linux.do/)

---

![Dashboard](img/dashboard.png)
![Channels](img/channel.png)
![OAuth](img/oauth.png)

---

## 项目简介

RelayAPI 是一个基于 Next.js App Router 的分层中继服务，用于管理 Codex / OpenAI-compatible 请求流量、API Key、Codex 凭据、渠道路由、请求日志与用量状态。

项目特性：

- 支持 OpenAI-compatible  接口。
- 支持 Codex / Claude OAuth 凭据接入与配额刷新。
- 支持 OpenAI-compatible / Anthropic 上游 API Key、独立加密凭据及多 Key 调度。
- 支持客户端 Relay API Key 管理与 Web 管理后台。
- 支持自动渠道路由，无需前端选择“当前凭据”。
- 使用双 SQLite 数据库存储配置、运行状态、日志、审计与用量数据。
- 使用 Node.js 24 内置 `node:sqlite`，避免额外 native SQLite 依赖。
- 支持通过 Codex OAuth 直连原生 Images 接口，兼容 GPT Image 2 / 2.5 / 2.6 的生成与编辑；实际模型权限取决于上游。

## 普通对话

Codex 和 Claude OAuth 以 CPA `49290bdec9e0` 为对照；Claude 保留 Relay 的统一客户端画像，不继承调用方画像：

- `POST /v1/chat/completions`、`POST /v1/responses`：支持 Codex 和 Claude 模型；普通 HTTP 请求使用 HTTP 上游，按调用方选择返回 JSON 或 SSE，省略 `stream` 时返回 JSON。
- `POST /v1/responses` 的大请求（声明长度或解压后达到 16 MiB）每进程同时处理 1 个，另可排队 2 个。流式请求收到上游响应头后即可放行下一个，不等待整个流结束。队满或等待超过 90 秒返回 `429 large_upload_busy` 和 `Retry-After: 15`。小请求不排队。
- 转发到 `https://chatgpt.com/backend-api/codex/responses` 的 HTTP JSON 请求估算达到 1 MiB 时尝试 Zstd 无损压缩，仅在体积变小时使用。上游返回 400 或 415 时，改用原始 JSON 重发一次。自定义上游、WebSocket 帧和原生 Images 接口不启用此压缩。
- `POST /v1/messages`、`POST /v1/messages/count_tokens`：提供原生 Claude Messages 和 token 计数接口，支持 Bearer 或 `x-api-key` 形式的 Relay API Key。Claude Code 也可直接使用 Codex 模型：与 CPA 一致，Messages 转换为 Codex Responses（system 转 developer 消息，长工具名和调用 ID 缩短后在响应中还原，thinking 预算映射为 reasoning effort，只回放 Codex 签发的 reasoning 签名，同一 Claude Code 会话复用一个 prompt cache），token 计数用 o200k 分词器在本地计算。Codex 渠道开启 Responses 能力即可承载这两个接口。
- Codex 优先使用显式 `prompt_cache_key` 或会话标识。缺少标识时，按 Relay Key、协议、开头的系统指令和首条用户输入推导缓存键。相同开头的独立会话请传不同的 `Session-Id`。Messages 缺失 Codex 推理签名时，仅在调用方、凭据、模型、会话、历史前缀和回复或工具调用匹配时回放，进程内最多保留 1 小时。
- Responses 支持 CLI 的 zstd 压缩请求。需要复用指令时，携带固定的 `Session-Id`，首次设置 `client_metadata.cpa_session_instructions` 为 `start` 并提供 `instructions`，后续设置为 `reuse`。基线最多 32 KiB，按 Relay Key 和会话隔离，进程内保留 24 小时，最多 512 个会话。重启、过期或淘汰后需重新发送完整上下文。
- `/v1/responses` 和 `/backend-api/codex/responses` 支持 Codex OAuth WebSocket。反向代理需转发 Upgrade，Next.js 将升级请求转给进程内监听的 `127.0.0.1:30881`，无需对外开放此端口。上游凭据设为 WebSocket 才能增量续接；`previous_response_id` 只接受同一连接刚完成的响应。连接或凭据失效时请携带完整历史重试。普通 POST 和独立图片接口仍使用 HTTP。
- Codex 在有工具时保留显式 `parallel_tool_calls`，Lite 协议固定为 `false`。GPT-6 等支持 Lite 的模型开启推理时不自动添加图片工具。保留 `service_tier`，支持 `fast` 转 `priority` 和 `ultrafast`。省略模型时默认使用 `gpt-6.1-sol`，环境变量 `CODEX_DEFAULT_MODEL` 可覆盖。
- Claude OAuth 保留调用方系统提示原文，并按模型选择系统提示的位置、思考等级或预算；设备标识持久化到凭据，对话标识在请求体和请求头中保持一致。
- Claude OAuth 请求支持 `anthropic/` 前缀及 Opus / Sonnet / Haiku 的点分版本号，例如 `anthropic/claude-opus-5-5`、`anthropic/claude-opus-5.5` 均发送为 `claude-opus-5-5`，也可附加 `(1m)`、`(high)` 等现有后缀。渠道和 Relay Key 白名单推荐配置规范名 `claude-opus-5-5`；别名不绕过授权。API Key 渠道仍使用配置中的精确模型名，不自动去前缀或改版本号。
- Claude 普通转换请求采用最近可缓存消息的断点；订阅主线程用 1h TTL，账号处于额外付费用量（overage，由最近一次响应的 `anthropic-ratelimit-unified-*` 头判断，未知按非 overage）时与 Claude Code 一样退回 5m，调用方显式写的 TTL 保留；探测、标题助手与子代理（agent 头、parent_session_id 或 cc_is_subagent 标记）保持默认 5m 池，缓存写入从 2x 降到 1.25x。显式缓存模式保留调用方设置；只有 payload 真正带 1h 断点时才声明 `extended-cache-ttl-2025-04-11`。通过原生客户端识别后保留其系统提示和缓存布局，并重绑定所选上游凭据的账户和设备身份；识别接受 `x-app: cli` 与 `cli-bg`，UA 去掉 `(external, …)` 后缀仍视为 CLI，其余入口标签可用 `CLAUDE_NATIVE_ENTRYPOINTS` 放行。
- 会话与账号的绑定不再跟随缓存 TTL：默认至少 `CLAUDE_SESSION_AFFINITY_TTL_MS`（默认 1 小时，按成功请求滑动续期）。此前 5m 断点会在停顿五分钟后把会话挪到别的账号，整段上下文重新冷写。
- 默认客户端标识：Codex 使用 `codex-tui/0.179.0`；Claude Code 使用 CPA 的 `2.1.354`、stainless `0.128.0`、Node `v26.12.1` 和 MacOS/arm64 统一画像。已有凭据、数据库设置或环境变量中的自定义 User-Agent 仍优先。
- 官方 Claude `/v1/messages` 与 `/v1/messages/count_tokens` 通过本机 Unix socket 交给 Go/uTLS 辅助进程，复用 CPA 的 Claude ClientHello、HTTP/1.1 头部顺序及大小写、TLS 会话缓存和 SOCKS 代理传输；响应保留流式背压和取消，支持 gzip、deflate、br、zstd 解压。传输缺失或崩溃时返回错误，不静默退回 Node TLS，也不自动重放已发送的推理请求。自定义 Claude 上游、OAuth 控制接口及 Codex 不走此辅助进程。

本地开发、构建及完整测试需要 Go 1.24+，相应命令自动编译 `bin/claude-transport`；也可用 `pnpm build:claude-transport` 单独编译。使用预编译程序时，设置 `RELAY_CLAUDE_TRANSPORT_BINARY` 为其绝对路径。Docker 多阶段构建会编译并打包该程序，运行镜像不需要 Go。Next standalone 输出也包含默认路径的程序；使用外部自定义路径时需自行部署该文件。当前辅助进程使用 Unix socket，需要 Linux 或 macOS。

回归验证使用临时数据库、合成凭据和本机模拟上游：`pnpm test`。实际账号可用性需要部署后验证。

### OpenCode Go 会话

使用已开通 Go 的 API Key。OpenAI 兼容渠道的 Base URL 填 `https://opencode.ai/inference/go/openai/v1`，Anthropic 渠道填 `https://opencode.ai/inference/go/anthropic/v1`。Relay 会追加接口路径。

按[官方要求](https://opencode.ai/docs/console/go/#where-can-i-use-it)，编程代理应使用自己的 `User-Agent`。Relay 仅向 `https://opencode.ai` 的 `/inference/go/` 和旧版 `/zen/go/` 路径透传该头和已有的 `x-opencode-session`、Claude Code 的 `x-claude-code-session-id` 或 Codex 的 `session_id`、`session-id`。

下游无需另配 Go 会话头。若上述会话头均缺失，Relay 优先从 `x-conversation-id`、`x-thread-id`、`x-session-id` 等请求头或请求体中的 `conversation_id`、`conversation.id`、`thread_id`、`session_id` 等字段（也支持 `metadata` 中的对应 ID）生成 `x-opencode-session`，按 Relay Key 隔离。

没有对话 ID 时，Relay 结合 Relay Key、系统指令和 `messages` 或 `input` 中从首条用户消息起的前 8 条有效消息匹配历史。追加消息沿用原 ID，已见历史出现不同分支时分配新 ID。匹配缓存仅在当前进程保存摘要和随机 ID，最多 4096 条，每条闲置 1 小时失效。

相同开场在出现差异前无法区分，前 8 条完全相同的对话可能共用 ID。截断历史、改写系统指令、切换进程或缓存失效可能换 ID。需要严格区分时请传稳定的对话 ID。没有用户消息也没有标识时，Go 仍可能拒绝请求。

### 对话响应中的账号额度

以上对话接口在 JSON 和 SSE 响应头中返回本次所选上游账号的额度快照，正文格式保持兼容。例如：

```http
X-Relay-Quota-Provider: codex
X-Relay-Quota-Source: upstream
X-Relay-Quota-Observed-At: 2026-10-24T12:00:00.000Z
X-Relay-Quota-Age-Seconds: 0
X-Relay-Quota-5h-Used-Percent: 25
X-Relay-Quota-5h-Remaining-Percent: 75
X-Relay-Quota-5h-Reset-At: 2026-10-24T13:00:00.000Z
X-Relay-Quota-7d-Remaining-Percent: 60
```

`Provider` 为 `codex`、`claude`、`openai` 或 `anthropic`。`Source` 为 `upstream`（本次上游响应头）、`cache`（同账号 5 分钟内的缓存）或 `unavailable`（没有可用额度数据）。缓存优先使用当前进程收到的额度，Codex 也可读取管理台刷新后已有的额度缓存；缓存超过 5 分钟或窗口已重置时不再返回该窗口。未知数值省略，不会填成 0。请求数、Token 限流等其他窗口以各自名称返回 `Limit` / `Remaining` 等字段；它们与账号 5 小时、7 天的使用比例分别表示。

可用的原生 `x-codex-*` / `anthropic-ratelimit-*` 额度头也会保留，浏览器可通过 CORS 暴露头读取。不会返回邮箱、账号 ID 或凭据。每次对话不额外发送额度探测请求。SSE 响应头发送后无法更新，因此这是收到上游响应头时的快照，不保证包含本次对话结束后的消耗；普通客户端是否显示额度取决于其是否读取这些响应头。

## 上游 API Key 接入

上游 API Key 与客户端使用的 `relay_sk_*` 是两种不同凭据：客户端继续使用 Relay Key，服务端按授权渠道选择 OAuth 或供应商 Key。原有 Codex / Claude OAuth 通道保留，API Key 不参与 OAuth 刷新，也不注入 CLI 身份或账户标识；Anthropic API Key 渠道与 OAuth 共用默认缓存断点（调用方没写任何断点才补，上限 4 个），但 TTL 保持默认 5m，调用方显式写 1h 才发 `extended-cache-ttl`。

### 配置步骤

1. 在管理台“凭据”的“上游 API Key 凭据”中新增 OpenAI-compatible 或 Anthropic Key。Key 使用 AES-256-GCM 加密保存，管理接口只返回脱敏前缀；编辑时留空表示保留原 Key。可选择直连、全局代理或代理池。
2. 新建对应 API 渠道，绑定一个或多个同类型凭据，配置模型白名单、接口能力及 Base URL。API 渠道默认关闭，保存配置后需显式启用。优先级、权重、健康度和凭据冷却机制与现有通道共用。
3. 编辑客户端 Relay API Key，**在渠道白名单中显式勾选这个 API 渠道**。空渠道白名单仍只允许 OAuth，不会自动获得付费 API 渠道权限。请求使用模型白名单中的精确模型名。

| 渠道 | 默认 API 根地址 | 支持的下游接口 |
| --- | --- | --- |
| OpenAI-compatible API Key | `https://api.openai.com/v1` | Chat Completions、Responses、Images 生成/编辑（按渠道能力配置） |
| Anthropic API Key | `https://api.anthropic.com/v1` | Messages、token count；Messages 能力也可转换 Chat Completions / Responses |

自定义 Base URL 应包含供应商的版本或网关前缀，执行器只追加接口路径。例如 `https://gateway.example/prefix/v1` 的 Chat 请求会发送至 `/prefix/v1/chat/completions`。不接受 URL 内嵌用户名/密码、查询参数或 fragment；不跟随上游重定向，避免 Key 被发送到其他地址。自定义上游将接收该渠道请求内容和 Key，请仅配置可信服务。

### 协议与费用边界

- OpenAI 同协议请求保留原始 JSON 参数和扩展字段，不经过 Codex Responses 转换；图片编辑 multipart 保留文件、多图、重复字段及遮罩，不转为 Codex data URL JSON。
- Anthropic 原生 Messages 保留调用方对话、system 文本、工具名、thinking 及缓存设置，使用渠道配置的 base URL、`x-api-key` 和 `anthropic-version`；不透传客户端身份头，并去掉 `metadata.user_id`、`diagnostics` 与 Claude Code 计费块。`anthropic-beta` 由 Relay 按发送的 body 生成：body 用到的功能（如 `output_config.format`、advisor 工具、逐轮 effort、1h 缓存）自动带上对应 beta，调用方声明的 thinking/上下文类 beta 在可用时保留，`claude-code-*`、`oauth-*`、`redact-thinking`、`afk-mode` 及未知 beta 不发送；Chat / Responses 转换请求 body 里的 `betas` 移到请求头。token count 不强制添加 `max_tokens`，不按流式请求发送；返回的估算 Token 数保留在响应中，不计入本地每日 Token 消耗。
- Chat / Responses 转 Anthropic 复用现有协议转换器，但不进行 Claude Code 工具改名或 OAuth 身份注入。转换能力仍以现有转换器和上游模型为准。
- API 渠道的模型名兼容 `openai/`、`anthropic/`、`google/` 前缀：`openai/gpt-5.4` 与 `gpt-5.4` 视为同一模型（不同厂商前缀不互通），发给上游的是渠道白名单里配置的写法，因此 OpenRouter 等以 `openai/gpt-5.4` 配置的渠道仍收到带前缀的名称；其他命名空间（如 `meta-llama/`）按原样精确匹配。
- API 渠道必须配置非空模型白名单。不会自动附加 OAuth 思考后缀、映射到旧模型，或认为 Codex 目录中的 `gpt-image-2.6-*` 必然可被官方 API Key 调用。`GET /v1/models` 会补入客户端显式授权且启用的 API 渠道模型；仅绑定 API 渠道的客户端不会继承 OAuth 订阅模型目录。
- 请求先选渠道，再按协议转发。上游 401、429 或其他失败不会自动尝试其他凭据，也不会回退到 OAuth；混合渠道的首次选择仍由显式授权、能力、模型、优先级和权重决定。
- usage 从实际 JSON / SSE 结果提取并写入本地统计，返回的请求/Token 限流头不代表账户余额。API Key 不自动进行生成探测；连接测试、真实可用性及费用应由账号持有人确认。

升级会自动迁移数据库并保留现有凭据及渠道绑定，建议先备份 `data` 卷。API Key 接入回归使用临时数据库、合成 Key 和本机 mock 上游，不验证真实账号权限；可运行 `node --test tests/upstream-*.test.mjs`。

## Antigravity OAuth

Antigravity 是仅承接 **Gemini 系列**的独立渠道，提供 `POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/messages` 和 `POST /v1/messages/count_tokens`。支持 JSON、SSE、完整对话历史以及函数和自定义文本工具。后续工具轮次须回传原始 output items，包括带 `encrypted_content` 的 reasoning item（Messages 中为 thinking 块的 signature）。渠道只接受 `gemini-*` 模型 ID；客户端也可使用 `google/gemini-*` 前缀。即使上游账号目录或旧渠道白名单含有 Claude、GPT-OSS 等模型，也不会展示为 AGY 可用模型或路由到 AGY。

1. Relay 与 CLIProxyAPI 一样内置 Antigravity 桌面客户端的 OAuth client ID 和 secret，无需额外配置；`RELAY_ANTIGRAVITY_OAUTH_CLIENT_ID`、`RELAY_ANTIGRAVITY_OAUTH_CLIENT_SECRET`、`RELAY_ANTIGRAVITY_OAUTH_SCOPE` 仅用于覆盖默认值。授权不使用 PKCE，没有项目的账号会通过 `onboardUser` 自动开通。
2. 回调地址默认为 `http://localhost:51121/oauth-callback`。已有注册回调时，设置 `RELAY_ANTIGRAVITY_OAUTH_REDIRECT_URI`。在管理台连接 Google 账号，授权后将浏览器回调 URL 粘贴回 Relay。
3. 新建 Antigravity 渠道并绑定账号；模型白名单留空时按账号目录中的 Gemini 模型路由。客户端拿 Relay Key 调用上述接口。凭据可手动续期，续期同时刷新账号的可用模型目录；进入到期前五分钟时，请求也会触发续期。升级前保存的非 Gemini 白名单项在路由时被忽略，修改白名单时须删除这些项；仅绑定 AGY 的 Key 请求非 Gemini 模型会返回 503，不会发给 Google。
4. 账号卡片的额度与 CPA 管理面板同源，读取 `retrieveUserQuotaSummary` 的模型分组周额度和 5 小时额度；daily 端点只返回部分分组时继续查询其他端点并合并。

Gemini 请求沿用 CPA 的转换方式：携带 Antigravity 客户端 User-Agent、`requestId` 与稳定的 `sessionId`，清理工具和响应 schema。429 会按 Google 的错误原因和重试时间处理：短时限流原地重试，其余为该账号的该模型设置冷却并切换到下一个账号。不再提供 AGY 的 Claude/GPT-OSS 转发或 Claude Google One AI 积分回退。

本地回归使用模拟的 Google 授权、项目发现和推理响应，可运行 `node --test tests/antigravity-route.test.mjs`。真实账户需要 Google 接受所配置的 OAuth 客户端，并为账户返回有效的 Antigravity 项目。Google 的个人计划条款限制第三方应用使用 Antigravity OAuth。 [Antigravity 条款](https://antigravity.google/terms)

## 图片生成与编辑

`POST /v1/images/generations` 和 `POST /v1/images/edits` 接受以下请求模型 ID，`GET /v1/models` 也会返回这些 ID；这不代表 Codex 订阅上游实际提供了这些图片模型：

- `gpt-image-2`（省略 `model` 时的默认值）
- `gpt-image-2.5`
- `gpt-image-2.5-sunburst`
- `gpt-image-2.5-flare`
- `gpt-image-2.5-sunburst-2026-09-08`
- `gpt-image-2.5-flare-2026-09-08`
- `gpt-image-2.6`
- `gpt-image-2.6-sunburst`
- `gpt-image-2.6-flare`

GPT Image 2.5 的 `quality` 支持 `auto`、`low`、`medium`、`high`、`xhigh`、`max`。`gpt-image-2.5`、`gpt-image-2.6` 裸名及不带日期的 Sunburst / Flare 名称均直接发送给上游，不会在本地固定到日期版本、其他变体或旧版模型。`quality`、`size` 等业务参数继续透传，2.6 的参数范围和账号权限以实际上游为准。图片编辑支持 JSON 的 `images[].image_url` / `images[].file_id`、同类 `mask` 引用和 multipart 文件上传，两个接口均支持 `stream: true`。

```bash
curl http://localhost:3000/v1/images/generations \
  -H "Authorization: Bearer YOUR_RELAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-image-2.6-sunburst","prompt":"一只坐在窗边的橘猫","quality":"auto","size":"1024x1024"}'
```

图片接口采用 CPA 的非 SIWC Codex 直连方式：复用渠道的 Codex OAuth access token、账号标识和代理，使用配置中的 Codex User-Agent，通过 HTTP 请求渠道地址加 `/images/generations` 或 `/images/edits`。默认渠道地址为 `https://chatgpt.com/backend-api/codex`，图片模型放在顶层 `model`；上传文件和遮罩会转换为 JSON data URL。即使凭据配置为 WebSocket，图片接口也使用 HTTP。

此路径不经过 Responses 图片工具，不使用 Sol / Astra 主模型；API Key 和渠道白名单应允许请求的图片模型 ID。原生 JSON / SSE 图片结果及上游元数据会保留；`response_format: "url"` 会把 base64 图片转换为 data URL。若上游报告的图片模型与请求不同（例如 `gpt-image-2-codex`），图片已经生成，RelayAPI 仍正常返回图片并保留上游报告的 `model`，只记录一条警告日志，不再返回 `image_model_mismatch`，也不会降低渠道健康分；若上游未返回模型标识，则不能仅凭请求 ID 确认实际模型。原生接口失败时不会回退到 Responses。RelayAPI 目前仍拒绝 Free 凭据的图片请求。

此前通过 Responses 图片工具指定 2.5 时，实测返回的工具模型为 `gpt-image-2-codex`；该结果只说明旧路径的行为。2026-10-24，原生直连的 Sunburst / Flare 两个 2.5 请求 ID 均已实测返回有效 PNG，但上游未提供实际模型标识，因此未独立确认后台模型版本。新增的 2.5 裸名及 2.6 系列沿用原生直连协议，仅通过隔离回归验证，尚未使用真实账号验证。部署时需在 API Key 和渠道的非空模型白名单中放行新 ID。

模型 ID 与参数参考 [OpenAI 官方图片生成文档](https://developers.openai.com/api/docs/guides/tools-image-generation)。本地回归验证：`pnpm test:images`。

## 环境要求

- Node.js `>=24.0.0`
- pnpm

> `node:sqlite` 在 Node.js 中仍标记为 experimental，因此构建或启动时可能会看到实验性功能提示，这是预期行为。

## 快速开始

```yaml
services:
  relay-api:
    image: sipcink/relay-api:latest
    container_name: relay-api
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      NODE_ENV: production
      PORT: "3000"
      HOSTNAME: 0.0.0.0
      DATA_DIR: /app/data
    volumes:
      - relay-api-data:/app/data

volumes:
  relay-api-data:
    name: relay-api-data
```

## Web 访问密钥

首次启动服务时，RelayAPI 会自动生成一个 `relay_web_...` Web 访问密钥，并在首次启动日志中输出。使用 Docker Compose 部署时，可以通过以下命令查看：

```bash
docker logs relay-api
```

访问 Web 管理页面时必须输入该密钥；验证成功后，系统会写入 HTTP-only 会话 Cookie。

密钥明文只会在首次生成时显示一次，哈希会保存到：

```text
data/.relay-web-access-key
```

如果密钥丢失，可以停止服务，删除该文件后重新启动，系统会生成新的 Web 访问密钥。

也可以通过环境变量指定固定 Web 访问密钥：

```env
RELAY_WEB_ACCESS_KEY=relay_web_...
# 或
WEB_ACCESS_KEY=relay_web_...
```

设置后不会自动生成密钥文件。

## Codex / OpenAI 模型观测

`RELAY_MODEL_OBSERVATION_MODE` 未设置时默认 `identity`。这不会绕过参考门槛：没有独立可信参考、校准或盲测不合格时，页面只显示“无法判断”，仍继续采集和漂移检测。设为 `collect` 可只采集，设为 `drift` 只显示行为变化，设为 `shadow` 仅后台评估，设为 `off` 并重启可停止新采集；已有明细按保留期清理（默认 14 天）。不识别的值按关闭处理。

`collect` 只在本地异步记录每次上游尝试的模型声明、匿名关联标识、用量和计时统计，不增加上游请求，不告警、不推断模型身份。观测表不保存正文、工具参数、凭据或完整网络包。原有完整请求日志开关独立生效。

`RELAY_OBSERVATION_SECRET` 可选。未设置时，Relay 从本地加密密钥派生专用的观测密钥。更换观测密钥会改变匿名标识，历史数据不会自动重算。

`identity` 只加载 `RELAY_REFERENCE_FILE` 指向的版本化 JSON，并且必须同时提供匹配的 `RELAY_REFERENCE_SHA256`。参考文件须标为 `verified`，包含独立数据集、校准参数、黄金样例和 4 类参考组 + unknown 的盲测矩阵；未知类拒识、候选误接收单侧 95% 上界、召回率和精确率未达门槛时自动拒识。分类器只使用脱敏的首字、节奏、推理和输出统计，不使用账号、Key、节点、日期、请求/响应模型名、额度或上游声明，也不会把 GPT-6 Luna 当作 GPT-5.6 Luna。

后台每 2 小时结算非重叠窗口，固定 5 分钟水位线处理迟到数据。漂移基线取过去 7 个完整自然日、至少 200 个有效样本并跨 3 天，以中位数和 MAD 稳健标准化；首字/节奏/推理输出三组中至少两组连续两个窗口超过 2.0 才标记变化，连续三个窗口低于 1.0 后恢复。管理台的“模型观测”页面只展示变化证据、拒识原因、同期对照和脱敏 attempt，不发送外部告警。

离线复核（Node 24+，使用脱敏副本）：

1. `node scripts/model-replay.mjs LOG_DB features.json` 只读导出带会话标识的有效特征。省略输出文件则按当前模式计算并写入已结算窗口。首次运行仅结算最近一个完整时段，后续最多追赶一天。进入基线的历史数据须先排查故障和迁移，程序不能自行证明其稳定。
2. 在隔离环境准备独立清单 `{source,dataset,records:[{id,fold,label,grade,evidence}]}`。`id` 是导出文件的键，每会话仅取一条，`fold` 依时间顺序为训练 0、校准 1、选阈值 2、未见账号盲测 3。每个账号日在相同路径和任务档内须包含 `6.3 Astra`、`5.6 Luna`、`6 Luna`、`6.2 Sol`，后两折还需 `unknown`。`grade` 须为 `verified`，`evidence` 指向独立执行记录，不得由上游声明填充。
3. `node scripts/train-reference.mjs features.json manifest.json reference.json` 训练正则化逻辑回归并打印盲测矩阵（末列拒识）。只有审核人核对证据来源、切分和评测后，才能在服务端单独固定摘要并挂载只读文件。摘要仅保证文件一致，不能证明标签可信。当前每份文件覆盖一个路径与任务分层，其余分层拒识。不要将合成测试文件用于真实服务。
4. `node --test tests/model-replay.test.mjs tests/model-reference.test.mjs` 执行本地合成回放；`node --expose-gc scripts/bench-observation.mjs` 比较采集与关闭时的转发开销，不包含长时间后台结算负载。

## Codex User-Agent

发往 Codex 上游接口和额度刷新接口的 `User-Agent` 可在 Web 管理台的“全局设置”中配置，也可在单个 Codex 凭据的设置弹窗中单独覆盖。

生效优先级：凭据覆盖值 → 管理台全局设置 → `CODEX_USER_AGENT` 环境变量 → 内置默认值。

```env
CODEX_USER_AGENT="codex-tui/0.179.0 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.179.0)"
# Optional additional inbound native-client products (comma-separated).
# This does not change the unified outbound User-Agent.
CODEX_EXTRA_USER_AGENTS="orca_desktop,T3 Code/"
```

清除管理台全局设置后，会回退到环境变量或内置默认值；清除凭据覆盖后，会使用当前全局 User-Agent。


## 查询当前 Key 用量与 Codex 上游额度

`GET /v1/usage` 使用 `Authorization: Bearer <Relay Key>`。`keyUsage` 只统计当前鉴权 Key 在所有通道的用量，不能通过 `keyId`、`apiKeyId` 等参数切换 Key。没有绑定 Codex 通道也能查自己的用量，例如：

```json
{
  "schema": "relay.codex-quota.v1",
  "selection": "bound_channels",
  "credentials": [],
  "keyUsage": {
    "asOf": "2026-12-19T10:00:00.000Z",
    "last24h": {
      "requestCount": 12, "totalTokens": 3500,
      "promptTokens": 2800, "completionTokens": 700, "cachedTokens": 1600
    },
    "last7d": {
      "requestCount": 60, "totalTokens": 17000, "truncated": false,
      "promptTokens": 13500, "completionTokens": 3500, "cachedTokens": 9200
    },
    "total": {
      "requestCount": 85, "totalTokens": 24000,
      "promptTokens": 19000, "completionTokens": 5000, "cachedTokens": 12500,
      "breakdownTruncated": false,
      "scope": "available_history", "firstRequestAt": "2026-12-10T09:00:00.000Z"
    }
  }
}
```

按管理台概览口径统计已记录的请求，包含失败和零 Token 请求，Token 直接累加 `total_tokens`。查用量本身不计数。`last24h` 和 `last7d` 分别从 `asOf` 往前滚动 24 和 168 小时，按请求开始时间计算，包含起止时刻。若日志保留不足 7 天且窗口内有请求已归档，`last7d.truncated` 为 `true`，该窗口只含仍有日志的部分。

三个时间范围都返回输入 `promptTokens`、输出 `completionTokens` 和缓存命中 `cachedTokens`。缓存命中已包含在输入中，不要再加到 `totalTokens`。

`total` 是**可用历史累计**。`firstRequestAt` 是计入的最早请求时间，没有记录时为 `null`，计数为 0。升级前已清理的记录无法恢复，不能据此推算 Key 从创建至今的完整用量。清理日志时会按 Key 保留请求数、Token 总数、三项明细和首末时间。若旧版归档只保留了 Token 总数，`total.breakdownTruncated` 为 `true`，三项明细只统计能追溯的部分，总数仍包含旧归档。

`credentials` 展示当前 Key 可访问的 Codex OAuth 通道中已启用凭据的 WHAM 额度，同一凭据只列一次。每份凭据分别提供 5 小时和每周窗口，不相加、不平均，不代表下一次请求一定选中的账号，也不是 Relay Key 的每日 Token 余额。

### CC Switch 的 Codex 上游额度配置

1. 在 Relay 管理台的 Codex 通道中绑定要展示的 OAuth 凭据。只看一个账号时，使用专用的单凭据通道；池模式可绑定多个凭据。
2. 通道白名单留空时，持有该 Key 的人可以查看默认 Codex OAuth 池的账号整体额度（`selection: default_oauth`）。要限制范围，请勾选指定通道（`selection: bound_channels`）。指定通道全部不可用时返回空列表，不回退到默认池。**清空白名单会恢复默认池访问权限**。禁用的通道和凭据、没有共同可用 Codex 模型的通道不展示；临时冷却的凭据仍列出并标记 `cooldown`。
3. 在 CC Switch 中选择 **Codex → Relay 第三方供应商卡片 ⋯ → 配置用量查询 → 启用 → 自定义**，不要选择 Sub2API 或官方订阅模板。
4. 完整复制 [自定义用量脚本](docs/cc-switch-usage.js) 到脚本框。API Key 和 Base URL 继承供应商配置；使用的是 **Relay Key，不是 Web 管理密钥或 OAuth token**。脚本内保留 `{{apiKey}}`、`{{baseUrl}}` 占位符，不填写真实密钥。Base URL 可以以 `/v1` 结尾，也可为根地址，支持网关路径前缀。
5. 刷新间隔建议 **5 分钟**。点击“测试脚本”，成功后保存。两份凭据应得到四条记录，每条显示独立的剩余百分比、重置时间及快照时间；CC Switch 可能将这些条目称为“多个套餐”。

### 返回与保鲜约定

- JSON 的 `schema` 为 `relay.codex-quota.v1`，`credentials[]` 每项包含 Key 范围内稳定的脱敏 `ref`、自动生成的 `label`、`routingState`、`cache` 和 `windows[]`。不会使用邮箱或私密备注作为名称，也不返回 OAuth token、邮箱、account_id、内部凭据 ID、raw、proxy 或上游错误正文。
- 窗口 `id` 为 `5h` / `7d`，提供 `usedPercent`、`remainingPercent`、ISO `resetAt` 和 `state`；只展示上游确认时长的主窗口，非标准时长不冒充 5h/周。未知值为 `null`，不是 0。旧版缓存没有时长信息时会尝试受控刷新，刷新前不展示未经确认的百分比。
- 凭据级复用现有 `codex_quota_cache`，2 分钟内为 `fresh`。到期/冷缓存请求会有限等待刷新（单次 WHAM 最长 8 秒），不使用请求结束后可能丢失的后台任务。同凭据 single-flight，所有 Key 和管理员刷新共享 SQLite 租约；共享同一主数据库的多个 worker 合计最多并发 4 次，超出时先返回快照或 `missing`，后续轮询继续补齐。独立数据库的部署不共享限频。
- 刷新失败保留最后成功快照，按 30 秒、60 秒、120 秒等指数退避，最长 15 分钟，并遵守更长的 `Retry-After`。退避状态和租约持久化，进程重启不清空退避；崩溃租约到期后可恢复。管理员手动刷新也不绕过成功后的 2 分钟间隔或失败退避。
- `cache.state` 为 `fresh` / `stale` / `expired` / `missing`，`cache.retrievedAt` 为实际 WHAM 快照时间，`ageSeconds` 为年龄。超过 10 分钟隐藏全部旧百分比；某窗口重置时间已过时单独标记 `reset_pending` 并隐藏该窗口百分比，不推定已恢复满额。另一个未重置的窗口仍可展示。
- `force`、`refresh`、`raw`、`credentialId` 等查询参数均不改变行为或权限。每次响应均 `Cache-Control: no-store`。缺失/无效 Key 返回 401，禁用/到期 Key 返回 403；有效 Key 无可见凭据返回 200 和空列表。Key 每日 Token 已耗尽或上游窗口已耗尽仍返回 200；生成接口原有额度限制不变。
- 脚本逐个返回数值有效的窗口，部分未知时在说明中标明遗漏数量，全部未知时提示稍后重试/检查绑定。CC Switch 可能保留上次成功结果，请以每行的**快照时间**判断新鲜度；重置时间是说明文字，不承诺自动倒计时。

WHAM 是上游账号整体额度，包含其他 Key、设备和官方客户端的消耗，不是这把 Relay Key 独占的额度或精确剩余 Token 数。现有 CC Switch 脚本只展示 `credentials`，忽略 `keyUsage`。此接口**不实现 Codex CLI 原生 `/status`**。CC Switch 自定义脚本由桌面端后端请求，不需要额外开放浏览器 CORS。

本地回归：`node --test tests/usage-route.test.mjs`（临时 SQLite、合成凭据、模拟 WHAM，同时执行完整脚本）。脚本契约基于 CC Switch 4.0.37 的实现；实际安装版本的桌面展示和真实账号额度应在获准部署后联调。

## Star History

<a href="https://www.star-history.com/?repos=SIPC%2FRelayAPI&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=SIPC/RelayAPI&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=SIPC/RelayAPI&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=SIPC/RelayAPI&type=date&legend=top-left" />
 </picture>
</a>
