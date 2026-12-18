# DearDiary Agent 工程笔记

> 这份文档记录「留白」（陪伴对话）和「AI 找」（记忆检索）从单次模型调用改造成工具调用 Agent 的过程，以及配套的观测、Prompt 管理和评测体系。
> 最后更新：2026-12-18。**真实模型上的评测数字还没有**，见[验证状态](#验证状态)。

## 1. 起点与目标

改造前，三个 AI 功能都是「把资料拼进提示词，让模型一次答完」：

| 功能 | 改造前的做法 | 问题 |
|---|---|---|
| 留白（对话） | 最近 10 篇日记、28 条随手记、15 条待办拼成一段文字放进系统提示 | 更早的记录看不到；日记截到 420 字；不能查待办、不能记事 |
| AI 找（检索） | 最多 100 条随手记、60 篇日记的目录整体塞给模型，让它返回 id | 随手记截到 200 字、日记截到 300 字，答案在后半段就找不到；返回的 id 不校验 |
| 整理（后台结构化） | 单次调用抽摘要、情绪、标签、待办 | 本身没问题，但没有观测和评测 |

目标有三个：

1. 把「留白」和「AI 找」做成真正的 Agent：按需检索、读原文、看待办，并且能提议待办。
2. 把 Agent 开发的主干环节走一遍：观测、Prompt 管理、评测、迭代、交互设计。
3. 每个改动都有前后可比的数字。

约束：不引入任何依赖；同一份代码继续跑在本地 Node、Cloudflare Workers、Pages Functions 和 Vercel 上；服务端保持无状态，日记数据仍然只存在浏览器里。

## 2. 架构

```
浏览器                                服务端（无状态，不落盘）                      外部
┌──────────────────────┐   请求    ┌──────────────────────────────────┐
│ IndexedDB 里的日记     │ ───────▶ │ lib/ai.mjs  handleChat / handleSearch│
│ public/               │ 快照      │   └─ lib/agent.mjs  Agent 循环       │ ──▶ 模型 API
│   memory-snapshot.js  │ ◀─────── │        ├─ lib/memory-index.mjs 检索   │     (DeepSeek 等)
│   agent-stream.js     │ NDJSON   │        ├─ lib/tools.mjs      工具     │
│ 聊天抽屉               │  事件流   │        └─ lib/llm.mjs       模型网关  │ ──▶ Langfuse
│   步骤 / 流式 / 提案卡 │          │   lib/tracing.mjs  观测上报          │     (OTLP / Prompt / Score)
└──────────────────────┘          │   lib/prompts.mjs  Prompt 管理        │
                                  └──────────────────────────────────┘
```

一次对话请求的流程：

1. 浏览器把日记打包成有上限的快照（最多 300 条随手记、100 篇日记、100 条待办），随请求发出。
2. 服务端在内存里建一个检索索引，系统提示里只放近 7 天概览和记录范围。
3. 模型决定是否调用工具。每次工具调用的结果回填给模型，直到模型给出最终回答。
4. 过程以 NDJSON 事件流回浏览器：步骤提示、待办提案、正文片段、完成。
5. 整个过程作为一个 Trace 上报 Langfuse：根节点是这次请求，下面挂每次模型调用（模型、token、Prompt 版本）和每次工具调用（入参、结果）。

## 3. 关键设计决策

| 决策 | 选择 | 放弃的做法 | 理由 |
|---|---|---|---|
| Agent 怎么读到日记 | 浏览器每次请求带上快照 | 服务端存日记；或模型每次要数据时回浏览器取 | 服务端继续无状态，一次请求内完成多步循环，Trace 完整 |
| 工具执行位置 | 全部在服务端 | 客户端执行工具 | 循环在一次 HTTP 请求里跑完，延迟和复杂度都低 |
| 写操作 | `propose_todo` 只生成提案，用户点确认才写入 | 模型直接增删数据 | 模型不能替用户改数据；提案卡片留在对话里可追溯 |
| 检索算法 | 字符二元组 + 稀有度加权 + 情绪/标签/日期过滤 | 向量检索 | 零依赖、Node 和 Workers 行为一致；对个人日记的规模够用 |
| 流式协议 | 按行 JSON（NDJSON） | SSE | 浏览器用 `fetch` 读流即可，解析简单，各运行时都原生支持 |
| Langfuse 接入 | 手写 OTLP/HTTP JSON 上报 | 官方 SDK | SDK 依赖 OpenTelemetry 的 Node 接口，Workers 上有已知问题；手写约 300 行，四个运行时通用 |
| Prompt 来源 | `prompts/*.md` 是唯一来源，推到 Langfuse 做版本管理 | 只放 Langfuse | 可以进 Git、可以 Code Review；Langfuse 不可达时回退到代码里内置的版本 |
| 评测基线 | 旧实现原样冻结为 `lib/legacy/ai-v1.mjs` | 凭印象描述旧行为 | 前后对比用同一套数据、同一套指标 |
| 评审方式 | 代码评估器为主，LLM 评审只 judge 代码判不了的部分 | 全部交给 LLM 评审 | 召回率、幻觉 id、待办命中这些能精确计算，不该引入评审模型的随机性 |

### Agent 循环的保护措施

`lib/agent.mjs` 里的循环有这些上限和兜底，每一条都有对应单测：

- 最多 6 步模型调用，最后一步不给工具，强制回答。
- 每步最多执行 3 个工具调用。
- 模型拒绝 `tools` 参数时，降级为无工具的单次调用。
- 流式输出中断且已经吐出过文字时，通知前端清空并用非流式重做这一步，只重试一次。
- 要求 JSON 但模型输出不合法时，给一次修复机会。
- 用户关掉抽屉或点「停止」时，`AbortSignal` 取消进行中的模型请求。
- 每次模型调用有超时（默认 90 秒，`AI_TIMEOUT_MS` 可调），连接卡住不会挂住请求。
- 工具抛异常时，把错误信息作为工具结果回给模型，这一轮不因此失败。

### 输出护栏

- 「AI 找」返回的 id 会和服务端快照核对，不存在的 id 直接丢弃。
- 模型给出的 JSON 解析失败时，接口仍然返回 200 和一句兜底话术，而不是 500。

## 4. 目录导览

| 路径 | 作用 |
|---|---|
| `lib/agent.mjs` | Agent 循环与保护措施 |
| `lib/tools.mjs` | 四个工具的 Schema 和执行器 |
| `lib/memory-index.mjs` | 检索索引、读取原文、待办、近况概览 |
| `lib/llm.mjs` | 模型网关：工具调用、流式、token 统计、超时 |
| `lib/tracing.mjs` | Langfuse 上报（Trace、评分、鉴权） |
| `lib/prompts.mjs`、`lib/prompts-fallback.mjs` | Prompt 拉取、缓存与回退 |
| `lib/ai.mjs` | 三个产品功能的入口，四个运行时共用 |
| `lib/legacy/ai-v1.mjs` | 改造前的实现，原样冻结，仅用于评测对比 |
| `prompts/*.md` | Prompt 的唯一来源 |
| `public/memory-snapshot.js` | 浏览器端快照构建，评测也用它 |
| `public/agent-stream.js` | 浏览器端 NDJSON 读取 |
| `eval/` | 评测：合成数据、数据集、运行器、评估器、报告 |
| `scripts/` | 推送 Prompt、连通性检查、本地假模型 |
| `test/` | 101 个单测，`node --test`，无依赖 |

## 5. 运行手册

```bash
npm install            # 没有依赖，这一步可以跳过
cp .env.example .env   # 填入 AI_API_KEY 和 Langfuse 的三个值（日本区要把 LANGFUSE_HOST 改成 jp）

npm test               # 单测
npm run langfuse:smoke # 向 Langfuse 发一条 Trace 并打印链接，验证密钥和网络
npm run prompts:push   # 把 prompts/*.md 推到 Langfuse（标签 latest + production）
npm start              # 本地起服务
```

没有密钥时想看界面和链路：

```bash
npm run fake:model                                                       # 终端 1：本地假模型
AI_BASE_URL=http://127.0.0.1:3799/v1 AI_API_KEY=fake npm start          # 终端 2
```

评测：

```bash
npm run eval -- --dry-run                        # 离线检查数据集，不联网
npm run eval -- --impl v1 --dataset recall       # 旧实现基线
npm run eval -- --impl v2 --dataset all          # 新实现，全部数据集
npm run eval -- --impl v2 --label prod --dataset chat   # 指定 Prompt 标签
```

每次运行写入 `eval/results/`，并重新生成 `eval/reports/` 下的 Markdown 报告；同一数据集的多次运行会并排成多列。

改了评测代码、还没跑真实模型之前，可以先对着假模型彩排一遍。它只验证链路，数字没有意义：

```bash
npm run fake:model                                                  # 终端 1
AI_BASE_URL=http://127.0.0.1:3799/v1 AI_API_KEY=fake \
  npm run eval -- --dataset all --limit 2 --no-langfuse             # 终端 2
rm -f eval/results/*.json eval/reports/*.md                         # 看完删掉，别和真实结果混在一起
```

在 `.env` 里填上 `AI_PRICE_IN`、`AI_PRICE_OUT`（元 / 每百万 token）后，报告会多一列费用估算，每次运行结束会打印这次评测自己花了多少 token。Langfuse 的价目表里没有 DeepSeek，不会自动算费用，所以费用只能在这里估。

## 6. 评测方法

### 数据

`eval/fixtures/synthetic-diary.mjs` 是一套虚构人物的日记：60 条随手记、12 篇日记、20 条待办，时间跨度五个月。不使用任何真实记录。

数据是刻意设计的，用来探测旧实现的具体上限：

- 5 条随手记超过 200 字，关键事实（药名、复查时间、项目启动时间等）放在第 200 字之后。
- 3 篇日记的关键事实（记错的城市、手术类型、约定）放在第 300 字之后。
- 大量记录落在旧版聊天能看到的「最近 28 条随手记、10 篇日记」之外。

### 数据集（40 个用例）

| 数据集 | 用例 | 考察什么 |
|---|---|---|
| `recall` | 16 | 「AI 找」能否找回期望的记录 |
| `chat` | 12 | 「留白」的有据性、语气、有用性，以及该提议待办时是否提议 |
| `todo` | 6 | 后台整理提取待办的准确率 |
| `organize` | 6 | 后台整理的摘要与字段是否合规 |

### 指标

代码评估（确定性）：

- **Recall@k、Precision**：返回的记录 id 与期望 id 的比对。标为「可选」的相关记录既不算漏掉，也不算噪音。
- **幻觉记录数**：返回了数据里不存在的 id。
- **待办召回、准确、F1**：按关键词分组匹配。
- **命中要点比例**：回复里是否出现期望的关键内容。
- **延迟、模型调用次数、token、请求体大小、费用估算、失败率**：在 HTTP 层统一采集，流式和非流式调用都算，新旧实现口径一致。失败的用例不计入质量指标，但计入延迟和成本，因为模型调用已经花钱了。费用按 `AI_PRICE_IN` / `AI_PRICE_OUT` 估算，只算被测实现的调用，评审模型的开销单独统计。

LLM 评审（temperature 0）：有据性、语气、有用性等 1–5 分，以及是否编造。评审能看到参考资料（日记里真实存在的记录）和期望要点。评审用的提示词也在 `prompts/judge.md` 里做版本管理。

### 怎么读结果

- 先看 `recall` 的 Recall：这是新实现最应该赢的地方，尤其是标注「答案在 200 / 300 字之后」的 6 个用例。
- 再看 `chat` 的有据性和编造比例：工具用多了也可能编造，这两个指标要一起看。
- 然后看成本：新实现的请求体更大、模型调用次数更多，token 和延迟会上升，这是预期内的代价。
- `todo` 和 `organize` 两条链路新旧实现用同一份提示词，预期持平，用来确认没有回归。

## 7. 验证状态

已完成并有证据的（2026-12-16，2026-12-18 补充线上验证）：

- 101 个单测全部通过（`npm test`），覆盖 Agent 循环的每条保护措施、OTLP 报文结构、检索排序、工具校验、Prompt 回退、`.env` 读取、评测指标、token 统计、费用估算与报告；另有一个回归测试检查前端和各个运行时引用的模块文件都真实存在。
- 2026-12-18 用真实 DeepSeek 模型在本机跑通了流式对话、非流式降级和「AI 找」三条链路：流式对话返回了 `step` → `token` → `done` 的完整 NDJSON 事件流，工具调用后的回答能引用检索到的记录；「AI 找」只返回快照里真实存在的记录 id。
- 2026-12-18 推送到 GitHub 后，线上 https://diary.vanyalab.cc 自动部署成功：`/api/ai/status` 已返回 `agent.streaming`，线上流式对话（真实 DeepSeek）返回 150 个 token 事件、6 个步骤事件和 `done`；「AI 找」返回了期望的两个 id。无头 Chrome 加载线上页面后，`app.js`、`agent-stream.js`、`memory-snapshot.js` 全部加载成功，没有 JS 异常，点击「聊一聊」能打开对话抽屉。
- 2026-12-18 线上 Cloudflare Production 环境已配置 Langfuse，`/api/ai/status` 返回 `tracing: "redacted"`。从线上发一条流式对话（trace `aba36def819a381be53097184d8ea006`）后，用 Langfuse 接口读回 8 个 observation：1 个 `chat` agent、3 个 `deepseek-flash` generation（带 token/reasoning 用量）和 4 个 tool，环境为 `production`；system prompt 和工具结果已被替换成 `[redacted len=… sha=…]`，没有日记正文。非秘密的 `LANGFUSE_HOST` / `LANGFUSE_PROJECT_ID` / `LANGFUSE_REDACT` 已补进 `wrangler.jsonc`，`LANGFUSE_SECRET_KEY` 只存在于 Cloudflare Secret 与本地 `.env`。
- 用本地假模型在浏览器里跑通了完整交互：NDJSON 事件流、步骤提示、流式正文、待办提案、接受 / 忽略、刷新后持久化、中途停止、非流式降级接口、「AI 找」。
- **Langfuse Cloud 连通，并把数据读回来核对过**：
  - `npm run langfuse:smoke` 通过。用读取接口把 Trace 读回来，层级、输入输出、Token 用量、模型名、Session ID、Prompt 名称和版本都和发出去的一致。
  - 用真实产品代码路径（本地服务 + 假模型）跑了对话、「AI 找」、整理三条链路。对话 Trace 是根节点 → 2 次模型调用 + 2 次工具调用，三层嵌套正确。
  - 5 个 Prompt 推送成功。运行时按 `production` 标签拉取，和代码内置的版本逐字一致。
  - 评分写入成功。评测实验的分组属性（实验名、数据集 ID、用例 ID、期望输出）都落在 Trace 上。
- **评测流程彩排**：用假模型把 `--impl v1` 和 `--impl v2` 跑了一遍，没有中断。彩排发现并修了四个问题，都是单测和离线检查没覆盖到的：
  - 流式调用的 Token 被记成 0，真实评测里对话数据集的成本会被低估。
  - 报告里的 Langfuse 链接多了一个花括号，点不开。
  - 请求体大小标着 KB，显示的却是字节。
  - 失败的用例不计入 Token 和延迟，会低估成本。
  - 另外发现 `.env.example` 里声明了可选的单价配置，但代码里并没有实现，已补上费用估算。
  彩排的数字没有意义，结果已删除。
- 评测数据集离线校验通过（`--dry-run`）：40 个用例的 id 都能对上，截断类用例的关键事实位置正确。

**还没有做的：**

- 没有在真实模型（DeepSeek）上跑完整评测。工具调用的效果、JSON 模式与工具是否冲突、评审模型打分是否稳定、实际延迟和费用，都要等跑完评测才知道；目前只做了上面那三条线上冒烟。
- 没有新旧实现的对比数字。评测框架已就绪并通过彩排，需要先跑 `--impl v1` 和 `--impl v2`。
- 有两处只在 Langfuse 页面上才能确认，我只通过接口核对了数据、没看界面：Prompt 详情页是否关联到对应的 Trace；实验是否能按实验名分组浏览。
- Langfuse 不显示 DeepSeek 的费用（价目表里没有这个模型），Token 数是准的，费用靠评测里的估算。
- Cloudflare 的 Workers Observability 里 Logs / Traces 开关仍未开启，线上排查目前只看 Langfuse 的 redacted trace。

## 8. 已知取舍与后续方向

**请求体变大。** 新实现每次对话都上传完整快照（合成数据下约 40 KB，旧实现约 18 KB）。数据量再大时可以改成只传摘要索引，原文由模型点名后浏览器再取，代价是循环要跨多次请求。

**检索是词法的。** 「失眠」能找到「失眠」，但「睡不好」找不到「失眠」。如果评测显示同义改写是主要失分点，下一步才是语义检索。

**评审模型和被评模型是同一个。** 用同一个模型当评审有自我偏好风险。预算允许的话，评审换一个更强的模型。

**Vercel 的函数时长。** 多步循环可能超过 Hobby 计划的默认上限，需要在 `vercel.json` 里给 `api/ai/agent/chat` 配 `maxDuration`。主部署目标是 Cloudflare Workers，没有这个问题。

**隐私。** 开启完整追踪后，对话内容会上传到 Langfuse。页脚会据此更新说明；设置 `LANGFUSE_REDACT=true` 可以只上报长度和 id。

## 9. Langfuse 接入备忘

接入时查到的接口变化，网上大部分教程已经过时：

- 旧的 `/api/public/ingestion` 已于 2026-11-16 下线，现在用 `POST /api/public/otel/v1/traces`（OTLP/HTTP JSON）。
- 鉴权是 `Authorization: Bearer <secret key>` 加 `langfuse-project-id` 请求头，不再是公钥 + 私钥的 Basic Auth。
- 请求头带 `x-langfuse-ingestion-version: 4` 才是实时入库，不带可能延迟最多 10 分钟。
- 观测类型、输入输出、token、Prompt 版本都通过 `langfuse.observation.*` 属性表达。
- 实验分组用 `langfuse.experiment.*` 属性，每个用例是一条独立的 Trace。

读回数据时踩到的变化（2026-12-16 在日本区实测）：

- v3 的读取接口也已下线（`GET /api/public/traces/:id`、`GET /api/public/observations`、评分的读取），会返回 410。读节点用 `GET /api/public/v2/observations?traceId=…`，读评分用 `GET /api/public/v3/scores`。写入用的 `POST /api/public/scores` 不受影响。
- 读回时要显式指定字段，例如 `fields=core,basic,usage,io,metadata,model`。不带 `io` 不返回输入输出，不带 `model` 不返回模型名。
- 已经被识别的属性也会原样留在 metadata 的 `attributes.*` 下面，这是正常现象，不代表没被识别。判断有没有识别要看第一手的字段：`sessionId`、`usageDetails`、`model`、`input`、`output`。
- 按时间窗口列节点会有几秒延迟，按 `traceId` 读是即时的。
- 项目的模型价目表（`GET /api/public/models`）里没有 DeepSeek，所以 Langfuse 不计算费用，节点的 `modelId` 为空。模型名本身有存下来。
- 区域地址要写进 `LANGFUSE_HOST`：欧盟 `https://cloud.langfuse.com`（代码默认值）、美国 `https://us.cloud.langfuse.com`、日本 `https://jp.cloud.langfuse.com`。

字段映射的权威来源是官方文档：[OpenTelemetry for LLM Observability](https://langfuse.com/integrations/native/opentelemetry)、[Experiments via OpenTelemetry](https://langfuse.com/integrations/native/opentelemetry/experiments)。

## 10. 线上事故复盘：提交不完整导致的白屏（2026-12-18）

**现象。** 线上 https://diary.vanyalab.cc 打开后应用不可用；`/agent-stream.js`、`/memory-snapshot.js` 返回 404，`POST /api/ai/agent/chat` 返回 `接口不存在`。线上 `app.js` 与仓库 `main` 的版本逐字节一致，说明不是缓存问题。

**原因。** 上一条提交 `a4aca82` 里的 `public/app.js` 已经 `import './memory-snapshot.js'` 和 `import './agent-stream.js'`，但这两个文件、`lib/` 下的 Agent 代码和 `functions/api/ai/agent/chat.js` 都还留在工作区没有提交。推上去的 `main` 因此引用了不存在的模块，浏览器在加载入口脚本时就失败，整个应用的 JS 都没有执行。

**修复。** 把所有 Agent 相关文件补进提交 `45272bc`（前端模块、服务端循环、四个运行时入口、Prompt、评测、测试、文档），并修好 `test/eval.test.mjs` 的两处漏导入。新增 `test/assets.test.mjs`：递归检查代码里每个相对模块 import 是否真实存在、`index.html` 引用的静态资源是否存在、两个流式接口文件是否存在——以后再把「只提交了一半」的改动推上线，测试会先失败。

**验证。** 推送后线上自动部署，静态文件哈希与本机一致，`/api/ai/status` 返回 `agent.streaming: true`。线上真实 DeepSeek 流式对话返回完整 NDJSON（步骤 → 正文 → done），「AI 找」返回正确的记录 id；无头 Chrome 加载页面无 JS 异常，能打开对话抽屉。详见[验证状态](#验证状态)。
