/**
 * 算力池模型展示名：跨主机模型用「主机名 · 模型名」前缀，但路由 id 必须保持原名。
 * 运行：node --test test/
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCapabilityStore } from "../src/probe.js";
import { BaihuaLocalAdapter } from "../src/adapter.js";

const jsonResponse = (body) => ({ ok: true, async json() { return body; } });

async function withFetch(impl, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    await run();
  } finally {
    globalThis.fetch = previous;
  }
}

test("远端模型展示名带主机前缀，但请求使用的模型 id 不改", async () => {
  await withFetch(
    async (url) => {
      assert.equal(String(url), "http://pool.test/models");
      return jsonResponse({
        data: [
          {
            id: "qwen3-4b",
            object: "model",
            owned_by: "pool",
            name: "望月台 · qwen3-4b",
            sourceHost: "望月台",
          },
        ],
      });
    },
    async () => {
      const caps = createCapabilityStore({ poolUrl: "http://pool.test", defaultMaxTokens: 128 });
      await caps.probe();
      const entry = caps.get("qwen3-4b");
      assert.equal(entry.id, "qwen3-4b");
      assert.equal(entry.name, "望月台 · qwen3-4b");
      assert.equal(entry.sourceHost, "望月台");

      const adapter = new BaihuaLocalAdapter(caps, { defaultMaxTokens: 128, timeoutMs: 1000 });
      const listed = (await adapter.listModels("baihua-local")).find((m) => m.id === "qwen3-4b");
      assert.equal(listed.name, "望月台 · qwen3-4b");
      assert.equal(listed.id, "qwen3-4b");
      assert.match(listed.description, /望月台/);
      assert.equal(listed.inputModalities[0], "text");

      const resolved = await adapter.resolveModel("baihua-local", "qwen3-4b");
      assert.equal(resolved.name, "望月台 · qwen3-4b");
      assert.equal(resolved.id, "qwen3-4b");
    },
  );
});

test("本机直连来源优先，不被 pool 的远端前缀覆盖", async () => {
  await withFetch(
    async (url) => {
      if (String(url) === "http://mlx.test/models") {
        return jsonResponse({ data: [{ id: "qwen3-4b", object: "model", owned_by: "MLX" }] });
      }
      if (String(url) === "http://pool.test/models") {
        return jsonResponse({
          data: [{ id: "qwen3-4b", name: "望月台 · qwen3-4b", sourceHost: "望月台" }],
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    },
    async () => {
      const caps = createCapabilityStore({
        mlxUrl: "http://mlx.test",
        poolUrl: "http://pool.test",
        defaultMaxTokens: 128,
      });
      await caps.probe();
      const entry = caps.get("qwen3-4b");
      assert.equal(entry.source, "mlx");
      assert.equal(entry.name, "qwen3-4b");
      assert.equal(entry.sourceHost, undefined);

      const adapter = new BaihuaLocalAdapter(caps, { defaultMaxTokens: 128, timeoutMs: 1000 });
      assert.equal((await adapter.listModels("baihua-local"))[0].name, "qwen3-4b");
    },
  );
});

test("后出现的本机来源会清掉旧 pool 条目上的远端主机前缀", () => {
  const caps = createCapabilityStore({});
  caps.upsert({
    id: "qwen3-4b",
    source: "pool",
    endpoint: "http://pool.test",
    name: "望月台 · qwen3-4b",
    sourceHost: "望月台",
  });
  assert.equal(caps.get("qwen3-4b").name, "望月台 · qwen3-4b");

  caps.upsert({ id: "qwen3-4b", source: "mlx", endpoint: "http://mlx.test" });
  assert.equal(caps.get("qwen3-4b").source, "mlx");
  assert.equal(caps.get("qwen3-4b").name, "qwen3-4b");
  assert.equal(caps.get("qwen3-4b").sourceHost, undefined);
});
