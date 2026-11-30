import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import Fastify from "fastify";
import { complete, proxyResponses, restrictGptTools, SseUsage, usageFrom } from "../src/llm.js";
import { Vault } from "../src/security.js";
import { settings } from "../src/config.js";
import type { Database } from "../src/db.js";
import { tempDir, vaultFile } from "./helpers.js";

test("GPT agent requests allow only declared functions so hosted image calls cannot bypass image tasks", async () => {
  const requests: any[] = [];
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const restricted = body.tool_choice?.type === "allowed_tools";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "completed", output: restricted
      ? [{ type: "function_call", name: "start_task", arguments: JSON.stringify({ expected_output: "image" }) }]
      : [{ type: "image_generation_call", result: "unhandled-image" }] }));
  });
  const dir = tempDir();
  const s = settings({ PI_BOT_DATABASE_URL: "unused", PI_BOT_JWT_SECRET: "j".repeat(40), PI_BOT_VAULT_FILE: vaultFile(dir.path), PI_BOT_LOCAL_WORK_ROOT: "/pibot-test-workspaces" });
  const db = { tx: async (fn: any) => fn({ insert: async () => ({}) }) } as unknown as Database;
  const app = Fastify();
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const model = { model_id: "model", provider_model: "gpt-6.2-sol", max_tokens: 1000,
    base_url: `http://127.0.0.1:${(provider.address() as any).port}/v1`, secret: new Vault(s.vaultFile).seal("sk-test", "model") };
  app.post<{ Body: Record<string, unknown> }>("/", (req, reply) =>
    proxyResponses(db, s, { sub: "user", src: "cloud" }, model, req.body, reply, new AbortController().signal,
      { run: { lane: "conversation" } }));
  try {
    const tools = [{ type: "function", name: "start_task", parameters: { type: "object" } }];
    const response = await app.inject({ method: "POST", url: "/", payload: { input: "将化学方程式生成图片", tools } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().output[0].name, "start_task");
    assert.deepEqual(requests[0].tools, tools);
    assert.deepEqual(requests[0].tool_choice, { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "start_task" }] });
  } finally {
    await app.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    dir.cleanup();
  }
});

test("GPT tool restrictions preserve explicit choices and other providers", () => {
  const tools = [{ type: "function", name: "image_annotate" }];
  for (const choice of [undefined, "auto", "required"]) {
    const body = { tools, ...(choice ? { tool_choice: choice } : {}) };
    assert.deepEqual(restrictGptTools(body, "gpt-6.2-sol").tool_choice,
      { type: "allowed_tools", mode: choice ?? "auto", tools });
    assert.equal(restrictGptTools(body, "qwen3.8-max"), body);
  }
  for (const tool_choice of ["none", { type: "function", name: "image_annotate" }, { type: "allowed_tools", mode: "auto", tools }]) {
    const body = { tools, tool_choice };
    assert.equal(restrictGptTools(body, "gpt-6.2-sol"), body);
  }
  assert.equal(restrictGptTools({}, "gpt-6.2-sol").tool_choice, "none");
  assert.equal(restrictGptTools({ tools: [] }, "gpt-6.2-sol").tool_choice, "none");
  const hosted = { tools: [{ type: "web_search" }] };
  assert.equal(restrictGptTools(hosted, "gpt-6.2-sol"), hosted);
});

test("Qwen chat and report requests explicitly disable default thinking without changing task requests", async () => {
  const requests: any[] = [];
  const provider = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "completed", output: [] }));
  });
  const dir = tempDir();
  const s = settings({ PI_BOT_DATABASE_URL: "unused", PI_BOT_JWT_SECRET: "j".repeat(40), PI_BOT_VAULT_FILE: vaultFile(dir.path), PI_BOT_LOCAL_WORK_ROOT: "/pibot-test-workspaces" });
  const db = { tx: async (fn: any) => fn({ insert: async () => ({}) }) } as unknown as Database;
  const app = Fastify();
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const model = { model_id: "model", provider: "bailian", provider_model: "qwen3.8-flash", capabilities:{reasoning:"configurable",reasoning_off:{reasoning:{effort:"none"}}}, max_tokens: 1000,
    base_url: `http://127.0.0.1:${(provider.address() as any).port}/v1`, secret: new Vault(s.vaultFile).seal("sk-test", "model") };
  app.post<{ Params: { lane: string }; Body: Record<string, unknown> }>("/:lane", (req, reply) =>
    proxyResponses(db, s, { sub: "user", src: "device" }, model, req.body, reply, new AbortController().signal,
      { run: { lane: req.params.lane === "report" ? "conversation" : req.params.lane, origin: req.params.lane } }));
  const input = { input: "核对任务状态", tools: [{ type: "function", name: "task_status" }] };
  try {
    for (const lane of ["conversation", "report"]) {
      assert.equal((await app.inject({ method: "POST", url: `/${lane}`, payload: input })).statusCode, 200);
      assert.deepEqual(requests.at(-1).reasoning, { effort: "none" });
      assert.deepEqual(requests.at(-1).tools, input.tools);
    }
    await app.inject({ method: "POST", url: "/task", payload: input });
    assert.equal(requests.at(-1).reasoning, undefined);
    for (const override of [{ reasoning: { effort: "low" } }, { enable_thinking: true }]) {
      await app.inject({ method: "POST", url: "/conversation", payload: { ...input, ...override } });
      for (const [key, value] of Object.entries(override)) assert.deepEqual(requests.at(-1)[key], value);
      if (!("reasoning" in override)) assert.equal(requests.at(-1).reasoning, undefined);
    }
    // This is the default persisted shape of models created before presets existed.
    model.capabilities = { reasoning: "unknown" } as typeof model.capabilities;
    model.provider_model = "qwen3.8-max";
    await app.inject({ method: "POST", url: "/conversation", payload: input });
    assert.deepEqual(requests.at(-1).reasoning, { effort: "none" });
    assert.equal(requests.at(-1).max_output_tokens, 1000);
    await app.inject({ method: "POST", url: "/task", payload: input });
    assert.equal(requests.at(-1).reasoning, undefined);
    for (const override of [{ reasoning_effort: "low" }, { thinking_budget: 1024 }]) {
      await app.inject({ method: "POST", url: "/conversation", payload: { ...input, ...override } });
      assert.equal(requests.at(-1).reasoning, undefined);
      for (const [key, value] of Object.entries(override)) assert.deepEqual(requests.at(-1)[key], value);
    }
    model.capabilities.reasoning = "required";
    model.provider_model = "qwen3.8-2.4t-a95b";
    await app.inject({ method: "POST", url: "/conversation", payload: input });
    assert.equal(requests.at(-1).reasoning, undefined, "thinking-only models must keep their supported parameters");
    model.provider = "custom";
    model.provider_model = "other-model";
    await app.inject({ method: "POST", url: "/conversation", payload: input });
    assert.equal(requests.at(-1).reasoning, undefined);
  } finally {
    await app.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    dir.cleanup();
  }
});

test("Responses usage supports JSON and terminal events, including cached and reasoning tokens", () => {
  const usage = { input_tokens: 42, output_tokens: 12, input_tokens_details: { cached_tokens: 20 }, output_tokens_details: { reasoning_tokens: 8 } };
  assert.deepEqual(usageFrom({ usage }), { input: 42, output: 12, cached:20, reasoning:8 });
  for (const type of ["response.completed", "response.incomplete", "response.failed"])
    assert.deepEqual(usageFrom({ type, response: { usage } }), { input: 42, output: 12, cached:20, reasoning:8 });
  assert.equal(usageFrom({ usage: null }), null);
  assert.equal(usageFrom({ usage: { input_tokens: "bad" } }), null);
});

test("SSE usage survives CRLF, multiline frames, partial chunks and an unterminated final frame", () => {
  const parser = new SseUsage();
  const body = ': keepalive\r\nevent: response.created\r\ndata: {"response":{"usage":null}}\r\n\r\n'
    + 'event: response.completed\r\ndata: {"type":"response.completed",\r\ndata: "response":{"usage":{"input_tokens":42,"output_tokens":12}}}\r\n\r\n'
    + 'data: {"response":{"usage":{"input_tokens":50,"output_tokens":15}}}';
  for (let i = 0; i < body.length; i += 7) parser.push(body.slice(i, i + 7));
  assert.deepEqual(parser.usage, { input: 42, output: 12 });
  parser.end();
  assert.deepEqual(parser.usage, { input: 50, output: 15 });
});

test("one-shot Responses requests parse all output messages and reject failed or incomplete responses", async () => {
  const requests: any[] = [];
  let result: object = { status: "completed", output: [
    { type: "reasoning", summary: [] },
    { type: "message", content: [{ type: "output_text", text: "第一段" }, { type: "refusal", refusal: "ignored" }] },
    { type: "function_call", name: "ignored" },
    { type: "message", content: [{ type: "output_text", text: "第二段" }] },
  ], usage: { input_tokens: 30, output_tokens: 6 } };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, body: JSON.parse(raw), authorization: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const model = { base_url: `http://127.0.0.1:${(server.address() as any).port}/v1///`, provider_model: "grok-test", max_tokens: 1000 };
  const input = [{ role: "system", content: "压缩记忆" }, { role: "user", content: "记住蓝鲸" }];
  try {
    assert.deepEqual(await complete(model, "sk-test", input, 2000), { text: "第一段第二段", usage: { input: 30, output: 6 } });
    assert.deepEqual(requests[0], { path: "/v1/responses", authorization: "Bearer sk-test", body: { model: "grok-test", input, max_output_tokens: 1000, stream: false, store: false } });
    result = { status: "failed", error: { message: "provider secret" } };
    await assert.rejects(complete(model, "sk-test", input, 16), /^Error: 模型生成失败$/);
    result = { status: "failed", error: { code: "rate_limit_exceeded", message: "private provider message" } };
    await assert.rejects(complete(model, "sk-test", input, 16), /^Error: 模型生成失败 \(rate_limit_exceeded\)$/);
    result = { status: "incomplete", output: [], incomplete_details: { reason: "max_output_tokens" } };
    await assert.rejects(complete(model, "sk-test", input, 16), /已达到输出 token 上限（思考内容也计入额度）/);
    result = { status: "incomplete", output: [], incomplete_details: { reason: "content_filter" } };
    await assert.rejects(complete(model, "sk-test", input, 16), /^Error: 模型输出不完整$/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("one-shot failures retain safe timeout/network diagnostics and omit invalid response payloads", async () => {
  const nativeFetch = globalThis.fetch;
  const model = {
    base_url: "http://127.0.0.1/v1",
    provider_model: "test",
    max_tokens: 2000,
  };
  try {
    globalThis.fetch = async () => {
      throw new DOMException("private timeout URL", "TimeoutError");
    };
    await assert.rejects(
      complete(model, "sk-test", [], 2000),
      /^Error: 模型请求超时$/,
    );
    globalThis.fetch = async () => {
      throw new Error("private endpoint", { cause: { code: "ECONNREFUSED" } });
    };
    await assert.rejects(
      complete(model, "sk-test", [], 2000),
      /^Error: 无法连接模型服务 \(ECONNREFUSED\)$/,
    );
    globalThis.fetch = async () =>
      new Response("PRIVATE-PROVIDER-BODY sk-test", { status: 200 });
    await assert.rejects(
      complete(model, "sk-test", [], 2000),
      /^Error: 模型服务返回的响应不是有效 JSON$/,
    );
    globalThis.fetch = async () => {
      const response = new Response();
      response.json = async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new DOMException("private body timeout", "AbortError");
      };
      return response;
    };
    await assert.rejects(
      complete(model, "sk-test", [], 2000, 5),
      /^Error: 模型请求超时$/,
    );
  } finally {
    globalThis.fetch = nativeFetch;
  }
});

test("ordinary tasks get one reminder when each threshold is crossed and can run beyond the old limit", async () => {
  const requests: any[] = [];
  const provider = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    requests.push(JSON.parse(input));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "completed", usage: { input_tokens: 1000, output_tokens: 0 } }));
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const dir = tempDir();
  const s = settings({ PI_BOT_DATABASE_URL: "unused", PI_BOT_JWT_SECRET: "j".repeat(40), PI_BOT_VAULT_FILE: vaultFile(dir.path), PI_BOT_LOCAL_WORK_ROOT: "/pibot-test-workspaces" });
  const run = { run_id: "ordinary", lane: "task", tokens_used: 299_000, model_calls: 29, usage_notice_tokens: 0, usage_notice_calls: 0, missing_usage_calls: 1 };
  const db = { tx: async (fn: any) => fn({
    one: async (_sql: string, [, tokens, calls]: number[]) => {
      if (tokens <= run.usage_notice_tokens && calls <= run.usage_notice_calls) return undefined;
      run.usage_notice_tokens = Math.max(tokens, run.usage_notice_tokens);
      run.usage_notice_calls = Math.max(calls, run.usage_notice_calls);
      return { run_id: run.run_id };
    },
    rows: async (_sql: string, [, tokens, missing]: number[]) => {
      run.tokens_used += tokens;
      run.model_calls++;
      run.missing_usage_calls += missing;
      return [];
    },
    insert: async () => ({}),
  }) } as unknown as Database;
  const app = Fastify();
  const model = { model_id: "model", provider_model: "test", max_tokens: 1000,
    base_url: `http://127.0.0.1:${(provider.address() as any).port}/v1`, secret: new Vault(s.vaultFile).seal("sk-test", "model") };
  app.post<{ Body: Record<string, unknown> }>("/", (req, reply) =>
    proxyResponses(db, s, { sub: "user", src: "cloud" }, model, req.body, reply, new AbortController().signal, { run: { ...run } }));
  const call = async () => {
    const result = await app.inject({ method: "POST", url: "/", payload: { input: "继续检查", tools: [{ name: "read_file", type: "function" }] } });
    assert.equal(result.statusCode, 200);
    assert.notEqual(requests.at(-1).tool_choice, "none");
    return requests.at(-1).input;
  };
  try {
    assert.equal(await call(), "继续检查");
    assert.equal(run.tokens_used, 300_000);
    const threshold = await call();
    assert.equal(threshold.filter((item: any) => item.role === "developer").length, 1);
    assert.match(threshold.at(-1).content, /300000 token、30 次.*部分调用未返回用量/);
    assert.equal(await call(), "继续检查");
    run.tokens_used = 900_000;
    run.model_calls = 50;
    assert.match((await call()).at(-1).content, /900000 token、50 次/);
    assert.equal(await call(), "继续检查");
    run.model_calls = 60;
    assert.match((await call()).at(-1).content, /902000 token、60 次/);
  } finally {
    await app.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
    dir.cleanup();
  }
});
