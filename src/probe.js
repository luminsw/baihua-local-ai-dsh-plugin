/**
 * probe.js — 百花本地 AI 服务探测与能力表。
 *
 * 职责：
 *  - 探测 OVMS（OpenVINO Model Server）OpenAI 兼容端点
 *  - 探测百花 AI 的 OpenAI 兼容 shim（按模型名路由到本地/云端提供方）
 *  - 探测百花视觉服务（如配置）
 *  - 可选：探测遗留 openvino_llm_server.py 端口段（8001-8030）
 *  - 为每个模型建立能力条目（类型/参数量/量化/上下文窗口/来源/端点），并维护可选的
 *    一次"轻量测速"延迟缓存。
 *
 * 探测原则：全部静默容错——任何服务不可达都不影响插件加载，能力表如实反映"当前可用"。
 *
 * 2026-09 架构变更提示：Windows 原生 OVMS 服务已退役，OVMS 改跑在 k3s（工作负载
 * bh-openvino，仅集群内 ClusterIP:8000）；宿主机只暴露 Traefik :80。因此 ovmsUrl
 * 默认为空（不探测），本地模型应经 shim / 算力池通道（都在 :80 上）暴露。
 */
import net from "node:net";

/** 按模型 id 推断上下文窗口（token）。本地小模型普遍 8K-32K，Qwen2.5/Qwen3 系列官方 32K。
 *  这是一个保守估计表，可在插件配置的 contextWindows 里逐模型覆盖。 */
const DEFAULT_CONTEXT_WINDOWS = {
  "qwen2.5": 32768,
  "qwen2.5-vl-3b": 32768,
  "qwen2.5-vl-7b": 32768,
  "qwen3-4b": 32768,
  "qwen3-embedding-0.6b": 32768,
  "bge-small-zh": 512,
};

/** 按模型 id 推断参数规模（用于能力展示与"小任务选型"参考）。 */
const DEFAULT_PARAMS = {
  "qwen2.5": "7B",
  "qwen2.5-vl-3b": "3B",
  "qwen2.5-vl-7b": "7B",
  // 本机 k3s bh-openvino 当前托管的两个模型（k8s/22a-openvino.yaml 的 model_config_list）
  "qwen3-4b": "4B",
  "qwen3-embedding-0.6b": "0.6B",
  "bge-small-zh": "24M",
};

/** 从 id 粗判参数规模（mlx-community/Qwen3-4B-4bit → 4B）；精确表优先。 */
function inferParams(id) {
  const m = /(?:^|[/_\-])(\d+(?:\.\d+)?)\s*B(?![a-z0-9])/i.exec(String(id ?? ""));
  return m ? `${m[1]}B` : "?";
}

/** 从 id 粗判量化位宽（…-4bit → 4bit）。 */
function inferQuant(id) {
  const m = /(\d+)\s*bit/i.exec(String(id ?? ""));
  return m ? `${m[1]}bit` : undefined;
}

/** 按 id 子串推断上下文窗口（mlx 的 id 常带 mlx-community/ 前缀，精确表匹配不到）。 */
function inferContextWindow(id, fallback) {
  const low = String(id ?? "").toLowerCase();
  if (low.includes("bge")) return 512;
  if (low.includes("qwen3") || low.includes("qwen2.5") || low.includes("qwen2")) return 32768;
  return fallback ?? 8192;
}

function classifyModel(id) {
  const low = id.toLowerCase();
  if (low.includes("vl") || low.includes("vision")) return "vision";
  if (low.includes("bge") || low.includes("embed") || low.includes("e5")) return "embedding";
  return "text";
}

/** 同一模型 id 被多个来源发现时的优先级：越直接、越本机越优先。
 *  典型场景：MLX 直连（:8010）和百花算力池（:80）都会列出同一个 Qwen3-4B，
 *  应保留 MLX 直连的 endpoint，而不是被后探测的 pool 覆盖。 */
const SOURCE_PRIORITY = { mlx: 0, ovms: 1, shim: 2, pool: 3 };

function isKnownLocalOwner(owner) {
  const o = (owner ?? "").toLowerCase();
  return ["ollama", "llama.cpp", "llamafile", "lmstudio", "openvino", "ovms"].some((k) => o.includes(k));
}

async function fetchJson(url, { timeoutMs = 5000, signal, headers } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
  const onAbort = () => ac.abort(signal?.reason ?? new Error("cancelled"));
  signal?.addEventListener("abort", onAbort);
  try {
    const res = await fetch(url, { signal: ac.signal, headers });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** TCP 端口存活探测（用于遗留 openvino_llm_server 扫描）。 */
async function portOpen(host, port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    setTimeout(() => done(false), timeoutMs);
  });
}

/** 探测 OVMS：GET {base}/models → { data: [{ id, owned_by }] } */
async function probeOvms(ovmsBase, caps, signal) {
  try {
    const json = await fetchJson(`${ovmsBase}/models`, { signal });
    const list = Array.isArray(json?.data) ? json.data : [];
    for (const m of list) {
      const id = String(m.id ?? "");
      if (!id) continue;
      caps.upsert({
        id,
        source: "ovms",
        endpoint: ovmsBase,
        type: classifyModel(id),
        owner: String(m.owned_by ?? "OVMS"),
      });
    }
  } catch (err) {
    caps.noteError("ovms", err);
  }
}

/** 探测 Apple Silicon 的 MLX 本地推理（mlx-lm server，OpenAI 兼容）：GET {base}/models。
 *  与 OVMS 同形（/models → data[]），模型 id 通常是 "mlx-community/Qwen3-4B-4bit"。
 *  探测失败静默（macOS 上 MLX 未启动是常态）。 */
async function probeMlx(mlxBase, caps, signal) {
  try {
    const json = await fetchJson(`${mlxBase}/models`, { signal });
    const list = Array.isArray(json?.data) ? json.data : [];
    for (const m of list) {
      const id = String(m.id ?? "");
      if (!id) continue;
      caps.upsert({
        id,
        source: "mlx",
        endpoint: mlxBase,
        type: classifyModel(id),
        owner: String(m.owned_by ?? "MLX"),
        quant: inferQuant(id),
      });
    }
  } catch (err) {
    caps.noteError("mlx", err);
  }
}

/** 探测百花 AI shim：GET {base}/models → { data: [{ id, owned_by }] }。
 *  只收录"看起来是本地"的提供方（ollama/llama.cpp/lmstudio/openvino 等），
 *  云端模型（deepseek 等）不在 token 节省目标内，跳过。 */
async function probeShim(shimBase, caps, signal) {
  try {
    const json = await fetchJson(`${shimBase}/models`, { signal });
    const list = Array.isArray(json?.data) ? json.data : [];
    for (const m of list) {
      const id = String(m.id ?? "");
      const owner = String(m.owned_by ?? "");
      if (!id) continue;
      if (!isKnownLocalOwner(owner)) continue; // 云端模型跳过
      caps.upsert({
        id,
        source: "shim",
        endpoint: shimBase,
        type: classifyModel(id),
        owner,
      });
    }
  } catch (err) {
    caps.noteError("shim", err);
  }
}

/** 探测视觉服务：GET {base}/health → { ok, models:[{id,name,exists}], loaded:[...] } */
async function probeVision(visionBase, caps, signal) {
  try {
    const json = await fetchJson(`${visionBase}/health`, { signal });
    if (json?.ok !== true) return;
    const models = Array.isArray(json.models) ? json.models : [];
    const loaded = Array.isArray(json.loaded) ? json.loaded : [];
    for (const m of models) {
      const id = String(m.id ?? "");
      if (!id) continue;
      caps.upsert({
        id,
        source: "vision",
        endpoint: visionBase,
        type: "vision",
        owner: "baihua-vision",
        name: String(m.name ?? ""),
        loaded: loaded.includes(id),
      });
    }
  } catch (err) {
    caps.noteError("vision", err);
  }
}

/** 探测百花算力池统一网关：GET {base}/models → 全网可用模型（本机+对端，按模型名全网路由/failover）。
 *  与 shim 不同：pool 收录全部模型（含 deepseek 官方路由），供 DSH 直接选用全网算力。 */
async function probePool(poolBase, caps, signal, token = "") {
  try {
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const json = await fetchJson(`${poolBase}/models`, { signal, headers });
    const list = Array.isArray(json?.data) ? json.data : [];
    for (const m of list) {
      const id = String(m.id ?? "");
      if (!id) continue;
      const name = String(m.name ?? "").trim() || id;
      const sourceHost = String(m.sourceHost ?? "").trim() || undefined;
      caps.upsert({
        id,
        source: "pool",
        endpoint: poolBase,
        type: classifyModel(id),
        owner: "baihua-pool",
        token,
        name,
        sourceHost,
      });
    }
  } catch (err) {
    caps.noteError("pool", err);
  }
}

/** 探测遗留 openvino_llm_server.py 实例端口段（一模型一端口，OpenAI 兼容）。 */
async function probeLlmServers({ host = "127.0.0.1", ports = [], basePath = "/v1" }, caps, signal) {
  for (const port of ports) {
    if (signal?.aborted) return;
    let open = false;
    try {
      open = await portOpen(host, port);
    } catch {
      open = false;
    }
    if (!open) continue;
    try {
      const json = await fetchJson(`http://${host}:${port}${basePath}/models`, { signal, timeoutMs: 3000 });
      const list = Array.isArray(json?.data) ? json.data : [];
      for (const m of list) {
        const id = String(m.id ?? "");
        if (!id) continue;
        caps.upsert({
          id,
          source: `llm-server:${port}`,
          endpoint: `http://${host}:${port}${basePath}`,
          type: classifyModel(id),
          owner: "openvino_llm_server",
        });
      }
    } catch {
      /* 端口开着但非 OpenAI 兼容，跳过 */
    }
  }
}

/**
 * 能力表：进程内单例。探测结果写入这里；adapter / tool / 状态端点都从这里读。
 */
export function createCapabilityStore(config) {
  // 支持传 config 对象或 getter（设置页表单改了即时生效）
  const cfg = () => (typeof config === "function" ? config() : config);
  /** id -> 能力条目 */
  const byId = new Map();
  /** id -> 最近一次"被探测到"的轮次（用于清理已消失的模型/来源） */
  const seenGen = new Map();
  /** source -> 最近一次探测错误（用于状态展示） */
  const errors = new Map();
  let lastProbeAt = 0;
  let probing = false;
  let generation = 0;

  function effectiveContext(id, fallback) {
    const override = cfg().contextWindows?.[id];
    if (typeof override === "number" && override > 0) return override;
    return DEFAULT_CONTEXT_WINDOWS[id] ?? inferContextWindow(id, fallback);
  }

  function upsert(entry) {
    const prev = byId.get(entry.id);
    const prevPriority = prev ? (SOURCE_PRIORITY[prev.source] ?? 9) : 99;
    const entryPriority = SOURCE_PRIORITY[entry.source] ?? 9;
    // 已有一个更"直接"的来源（如 MLX 直连）时，不让 pool/shim 覆盖它的 endpoint/来源，
    // 也不要让 pool 的「远端主机 · 模型」展示名盖到本机模型上。
    if (prev && prevPriority < entryPriority) {
      entry = {
        ...entry,
        source: prev.source,
        endpoint: prev.endpoint,
        owner: prev.owner ?? entry.owner,
        token: prev.token,
        name: prev.name || prev.id,
        sourceHost: prev.sourceHost,
      };
    } else if (prev && prevPriority > entryPriority) {
      // 新发现的来源更直接：若它没有自己的展示名，回退到模型 id，丢掉旧的远端前缀。
      entry = { ...entry, name: entry.name ?? entry.id, sourceHost: entry.sourceHost };
    }
    seenGen.set(entry.id, generation);
    byId.set(entry.id, {
      ...prev,
      ...entry,
      contextWindow: entry.contextWindow ?? effectiveContext(entry.id, prev?.contextWindow),
      maxTokens: entry.maxTokens ?? cfg().defaultMaxTokens,
      params: entry.params ?? DEFAULT_PARAMS[entry.id] ?? inferParams(entry.id),
      healthy: true,
      lastProbeAt: Date.now(),
    });
  }

  function noteError(source, err) {
    errors.set(source, { at: Date.now(), message: err instanceof Error ? err.message : String(err) });
  }

  /** 全量探测一轮。 */
  async function probe(signal) {
    if (probing) return;
    probing = true;
    try {
      // 新一轮：清空上一轮的健康状态与错误，并把"被探测到"的轮次推进
      generation += 1;
      const gen = generation;
      errors.clear();
      for (const e of byId.values()) e.healthy = false;
      if (cfg().mlxUrl) await probeMlx(cfg().mlxUrl, caps, signal);
      if (cfg().ovmsUrl) await probeOvms(cfg().ovmsUrl, caps, signal);
      if (cfg().baihuaShimUrl) await probeShim(cfg().baihuaShimUrl, caps, signal);
      if (cfg().visionUrl) await probeVision(cfg().visionUrl, caps, signal);
      if (cfg().poolUrl) await probePool(cfg().poolUrl, caps, signal, cfg().poolToken ?? "");
      if (cfg().llmServerPorts?.length) {
        await probeLlmServers(
          { host: cfg().llmServerHost ?? "127.0.0.1", ports: cfg().llmServerPorts, basePath: cfg().llmServerBasePath ?? "/v1" },
          caps,
          signal,
        );
      }
      // 本轮没再被探测到的条目直接删掉：否则服务下线/来源关闭后，能力表里会长期留着
      // healthy:false 的"幽灵模型"，误导小任务选型与状态卡片。
      for (const id of [...byId.keys()]) {
        if (seenGen.get(id) !== gen) {
          byId.delete(id);
          seenGen.delete(id);
        }
      }
      lastProbeAt = Date.now();
    } finally {
      probing = false;
    }
  }

  /** 列出全部能力条目（按来源分组排序）。 */
  function list() {
    return [...byId.values()].sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : a.id < b.id ? -1 : 1));
  }

  /** 可对话的文本模型（小任务选型用）。 */
  function chatModels() {
    return list().filter((m) => m.healthy && (m.type === "text" || m.type === "vision"));
  }

  /**
   * 为小任务挑选"最合适"的文本模型：
   *  1. 优先 MLX（Apple Silicon 原生，本机零网络依赖）；
   *  2. 其次 OVMS（白花自研、零依赖、可稳定并发）；
   *  3. 再其次 shim 收录的本地提供方；
   *  4. 再其次算力池网关（可能路由到云端 deepseek，靠后排）；
   *  5. 最后遗留 llm-server。
   * 同来源内选参数量最小者（小任务求快、省显存）。
   */
  function pickChatModel() {
    const order = { mlx: 0, ovms: 1, shim: 2, pool: 3 };
    const pool = chatModels()
      .filter((m) => m.type === "text")
      .sort((a, b) => {
        const oa = order[a.source] ?? 4;
        const ob = order[b.source] ?? 4;
        if (oa !== ob) return oa - ob;
        return (parseParams(a.params) ?? 1e9) - (parseParams(b.params) ?? 1e9);
      });
    return pool[0] ?? null;
  }

  function get(id) {
    return byId.get(id) ?? null;
  }

  function stats() {
    return {
      lastProbeAt,
      probing,
      sources: [...new Set(list().map((m) => m.source))],
      errors: Object.fromEntries(errors),
    };
  }

  const caps = { upsert, noteError, probe, list, chatModels, pickChatModel, get, stats };
  return caps;
}

function parseParams(p) {
  const m = /^(\d+(?:\.\d+)?)\s*([BMK])?$/i.exec(String(p ?? ""));
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? "B").toUpperCase();
  return unit === "B" ? n : unit === "K" ? n / 1024 : unit === "M" ? n / 1024 : n;
}
