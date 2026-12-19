# baihua-local-ai-dsh-plugin

让 DeepSeek Harness (DSH) 自动**检测并使用百花（Baihua）提供的本机 AI**，把"小而有界"的任务分给本地模型完成，**降低线上 token 消耗**。与兄弟插件 baihua-dsh-plugin（百花 Web → DSH 的桥）方向相反：**本插件是 DSH → 百花本地 AI**。

## 关于百花（Baihua）

[百花](https://github.com/luminsw/baihua) 是一个面向本地/局域网的家庭服务端，提供知识库（笔记/搜索/Anki 卡片）、家庭数据（记账/任务/打卡/病历本）、AI 推理（本机 OpenVINO/OVMS + 云端模型路由 + 算力池互联）与 `bh` 运维 CLI；由 `Baihua.Family`(8788)、`Baihua.AI`(8791)、`Baihua.Vault`(8790)、`Baihua.Web`(5177) 四个服务组成。

**定位：百花 = 能力提供方（本机模型 / 知识库 / 家庭数据），DSH = 编排与交互面。** 本插件负责把本机算力
（macOS 的 MLX :8010、Windows/Linux 的 OVMS :8000、百花 AI shim、视觉服务）接入 DSH，
让主 agent 与 subagent 优先用本机模型处理小任务，省线上 token。

同族插件：

- [`baihua-dsh-plugin`](https://github.com/luminsw/baihua-dsh-plugin) — 百花 Web → DSH 桥（agent 会话 + `bh_*` 运维 + 百花数据工具 + 设置页状态卡片）

- [`hysteria-dsh-plugin`](https://github.com/luminsw/hysteria-dsh-plugin) — 本机 Hysteria 2 代理管理

## 它能做什么

| 能力 | 说明 |
|---|---|
| 探测 | 启动即探测、之后周期刷新（默认 60s）：MLX（Apple Silicon，mlx-lm server）、OVMS（OpenVINO Model Server）、百花 AI OpenAI 兼容 shim、视觉服务、可选遗留 openvino_llm_server 端口段 |
| 能力表 | 每个模型记录：类型（文本/视觉/嵌入）、参数量、量化、上下文窗口、来源端点、健康状态；支持按模型 id 覆盖上下文估计 |
| LLM 提供方注册 | 把检测到的本地文本模型注册为 DSH 提供方路由（默认 baihua-local），模型选择器可见、subagent 可用 provider: "baihua-local" 覆盖直接使用 |
| 小任务工具 | local_ai_small_task：主 agent 把短摘要/分类/取词/起标题/简短改写等小任务交给本机 AI，带输入长度与输出 token 双重护栏 |
| 辅助调用路由 | 可选把会话标题等小辅助 LLM 调用自动改走本地模型（失败自动回退远程） |
| 状态端点 | GET /dsh-local-ai/status 查看探测结果、能力表、错误 |

## 安装

本插件是标准 DSH **组合包（bundle）**：`package.json` 声明了 `dsh.bundle`，
安装后由 profile 组合自动应用其 `cordis.patch.yml` 层，无需手动改补丁。

```bash
# 1. 用 DSH 的 plugin 命令安装（自动激活组合层；--profile 指向实际使用的 profile）
dsh plugin --profile web add github:luminsw/baihua-local-ai-dsh-plugin
```

> ⚠️ 从 git 安装会拉取源码并运行包的 `prepare` 脚本；pnpm ≥ 10 首次需要显式授权
> （`dsh plugin` 会提示把包键加入该 profile 的 `pnpm-workspace.yaml` 的
> `allowBuilds`，然后重新执行 `add`）。

# 2. （可选）在 $DSH_HOME/cordis.patch.yml 的 insert 列表按 id 覆盖配置：

```yaml
    # baihua-local-ai-dsh-plugin：让 DSH 自动使用百花本机 AI（OpenVINO 等），省线上 token
    - id: dsh-baihua-local-ai
      config: { }
```

> 配置写好后重启 DSH web（或等待 HMR 热加载补丁生效）。确认加载：访问
> http://127.0.0.1:3080/dsh-local-ai/status，应返回探测到的模型列表。

> 旧方式（复制到 `profiles/node_modules` 再手改 `cordis.patch.yml`）仍然可用，
> 但不享受 `dsh plugin` 的层管理；推荐统一走上面的 bundle 安装。

## 配置项

| 键 | 默认值 | 说明 |
|---|---|---|
| provider | baihua-local | 注册到 ctx.llm 的提供方路由键 |
| mlxUrl | macOS 自动 `http://127.0.0.1:8010/v1` | Apple Silicon 的 MLX 推理端点（mlx-lm server，OpenAI 兼容 /v1）；其它平台留空=不探测 |
| ovmsUrl | http://127.0.0.1:8000/v1 | OVMS OpenAI 兼容端点 |
| baihuaShimUrl | http://127.0.0.1:8791/mg/ai/v1 | 百花 AI OpenAI 兼容 shim |
| visionUrl | http://127.0.0.1:8801 | 百花视觉服务 |
| poolUrl | （空） | 百花算力池统一网关（/mg/pool/v1，全网路由 + failover）。本机插件访问本机算力池用 `http://127.0.0.1/mg/pool/v1`；跨机才填对方局域网 IP |
| poolToken | （空） | 算力池网关鉴权 token（BAIHUA_AI_EXTERNAL_TOKEN 未配置时可留空） |
| llmServerPorts | [] | 遗留 openvino_llm_server 端口段（如 [8001,8002]） |
| probeIntervalMs | 60000 | 探测周期 |
| defaultMaxTokens | 1024 | 本地模型单请求输出上限 |
| smallTaskMaxTokens | 512 | 小任务工具输出上限 |
| disableThinking | true | 小任务禁用"思考"：给用户消息追加 Qwen3 软开关 `/no_think`。本机 qwen3-4b 是思考型模型，不禁用时实测 200 tok / 10.1 s 全是 `<think>` 推理、拿不到答案；禁用后 25 tok / 1.3 s 直接给答案。换非 Qwen3 模型时该软开关会被忽略，无副作用 |
| smallTaskMaxPromptChars | 8000 | 小任务输入硬上限（本地上下文有限） |
| smallTaskTemperature | 0.4 | 小任务采样温度（低=稳/省） |
| contextWindows | {} | 按模型覆盖上下文：{"qwen2.5": 32768} |
| routeAuxiliaryCalls | session-title | off / session-title / all（含 compaction） |
| token | 空 | 状态端点 Bearer 鉴权（与兄弟插件约定一致） |

## 在 DSH 里怎么用

### 方式一：小任务工具（推荐，零配置）

主 agent 在需要处理短内容时调用 local_ai_small_task：

- 适合：把一段话总结成一句话、给文本分类/打标签、提取关键词、起标题、简短改写、简单 Q&A
- 不适合：长文档、多步推理、写代码、任何需要长上下文的任务（工具会在输入超限时明确拒绝，提示改用远程）

### 方式二：提供方路由（高级）

在模型选择器中可看到"百花本地 AI（MLX/OpenVINO/算力池）"提供方下的本地模型；subagent/工作流可用
provider: "baihua-local" + model: "qwen2.5" 覆盖，让子任务完全跑在本机。

### 方式三：辅助调用自动路由（默认开启 session-title）

会话标题生成等小调用自动走本地模型；本地失败时无缝回退远程，不会打断会话。

### 方式四：本地视觉模型（看图对话，需要 DSH 重启加载）

适配器会把 OVMS 的视觉对话模型（`qwen2.5-vl-3b` / `qwen2.5-vl-7b`）注册为
`inputModalities: [text, image]` 的模型。把 agent/subagent 指向
`provider: "baihua-local" + model: "qwen2.5-vl-3b"`，它就能使用 `read_image` 读图、
看图对话（图片经 `ctx.attachments` 取字节 → base64 → OVMS qwen2.5-vl）。
MLX（mlx-lm）当前只接文本模型，图片能力仍走 OVMS/shim。

## 工作原理

```
+------------------+   探测    +--------------------------------+
|  DSH (Cordis)    | -------> | MLX :8010    (Qwen3 等，macOS)    |
|  baihua-local-ai | 能力表    | OVMS :8000   (qwen2.5 / vl / bge) |
|   - llm adapter  | <------- | 视觉 :8801   (Qwen2.5-VL 识别)   |
|   - 小任务工具    |  推理请求  | shim :8791   (按模型名路由)      |
+------------------+          | llm-server 端口段（可选）        |
                             +--------------------------------+
```

- 探测：GET {endpoint}/models（MLX/OVMS/shim）+ GET {vision}/health；全部静默容错。
- 来源优先级：MLX（本机直连）> OVMS > shim > 算力池；同一模型被多处列出时保留最直接的端点。
 - 跨主机的 pool 模型展示名带「主机名 · 模型名」前缀（如 `望月台 · qwen3-4b`）；请求用的模型 id 仍是原名（`qwen3-4b`），不受展示名影响。
- 选型：小任务优先 MLX（Apple Silicon 原生、零网络依赖），其次 OVMS，同来源取参数量最小者；上下文窗口按模型族保守估计（mlx 的 `mlx-community/Qwen3-4B-4bit` 也认 32K），可配置覆盖。
- 护栏：输入字符上限（smallTaskMaxPromptChars）+ 输出 token 上限（smallTaskMaxTokens/适配器 defaultMaxTokens）；任何本地失败都以明确错误返回，主 agent 自动回退远程。
- 思考型模型：小任务默认禁用思考（`/no_think`），并把 `<think>…</think>` / 未闭合推理块从结果里剥掉；
  若剥完只剩推理（预算被推理吃光），抛明确错误而不是把推理当答案返回。判断依据见 `disableThinking` 配置项说明。

## 依赖的百花能力（如缺则先加强百花）

本插件直接调用 **OVMS 的 OpenAI 兼容 API**（/v1/chat/completions，已实测流式+非流式+真实 usage），
因此对百花服务本身**零要求**即可工作。可选路径（baihuaShimUrl）依赖百花 AI 的
/mg/ai/v1 shim；当前已针对 shim 加强：

- 透传 max_tokens / temperature / top_p（此前固定默认值，请求参数被忽略）
- 非流式响应返回真实 usage（此前恒为 0）

> 百花侧改动在 services/Baihua.AI/Controllers/OpenAiCompatController.cs，重新编译并重启
> Baihua.AI 服务后生效。插件主体不受此影响。

## 验证

```bash
# 独立冒烟（不需要 DSH 上下文；macOS 需 MLX 在跑，其它平台需 OVMS/百花服务）
node scripts/smoke.mjs

# 依赖 DSH 包的冒烟（需已复制进 profiles/node_modules）
node ~/.dsh/profiles/node_modules/baihua-local-ai-dsh-plugin/scripts/smoke-dsh.mjs

# 视觉链路冒烟（mock 附件 + 抓包校验 wire 格式 + 真实 OVMS VL 推理）
node ~/.dsh/profiles/node_modules/baihua-local-ai-dsh-plugin/scripts/smoke-vision.mjs
```

## 已知限制

- 本地模型上下文有限（qwen2.5 约 32K，且 OVMS 实际有效长度更保守）——所以只分小任务。
- 视觉模型（qwen2.5-vl-*）支持文本+图片；多轮带图历史、图片 URL 直传暂未实现（图片一律转 base64 data URL）。
- 工具调用（function calling）暂不转发给本地模型。
- 视觉服务（:8801）只做图片识别，不作为 LLM 提供方注册；能力表里如实标注。
- 云端模型（shim 里的 deepseek 等）不会进入本地能力表，避免误路由。
