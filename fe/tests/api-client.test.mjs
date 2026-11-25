import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../app/ui/api-client.ts", import.meta.url), "utf8");
const javascript = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
function client(fetch) {
  const exports = {};
  vm.runInNewContext(javascript, {
    exports, require: () => ({ API_BASE: "/api" }), fetch, AbortSignal,
  });
  return exports;
}
function reply(data, status = 200, errors = null, message = "Request completed successfully") {
  return Response.json({ code: status, message, data, errors }, { status });
}

test("unwraps object/list/null without changing domain payload, and keeps request options", async () => {
  for (const data of [{ ready: false, output: { items: [], metadata: {} } }, [1, 2], null]) {
    const api = client(async (url, options) => {
      assert.equal(url, "/api/results");
      assert.equal(options.cache, "no-store");
      assert.equal(options.method, "POST");
      assert.equal(options.body, "{}");
      return reply(data);
    });
    assert.deepEqual(await api.apiRequest("/results", { method: "POST", body: "{}" }), data);
  }
});
test("preserves status and field errors and supports direct local countdown requests", async () => {
  const errors = [{ code: "INVALID_VALUE", field: "query.limit", message: "Must be at least 1" }];
  const api = client(async (url) => {
    assert.equal(url, "http://127.0.0.1:2004/health");
    return reply(null, 422, errors, "Validation failed");
  });
  await assert.rejects(api.requestApiUrl("http://127.0.0.1:2004/health"), (error) => {
    assert.equal(error.status, 422);
    assert.equal(error.errors[0].field, "query.limit");
    assert.match(error.message, /Validation failed[\s\S]*query.limit/);
    return true;
  });
});
test("handles proxy HTML, malformed or old response shapes and mismatched status safely", async () => {
  for (const response of [new Response("<html>bad gateway</html>", { status: 502 }),
    Response.json({ detail: "old" }, { status: 400 }), Response.json({ ready: true }),
    Response.json({ code: 201, message: "ok", data: {}, errors: null })]) {
    const api = client(async () => response);
    await assert.rejects(api.apiRequest("/results"), (error) => error.name === "ApiError");
  }
});
test("handles network errors, preserves caller cancellation, and accepts 204", async () => {
  const api = client(async () => { throw new TypeError("network"); });
  await assert.rejects(api.apiRequest("/health"), (error) => error.status === 0);
  const controller = new AbortController();
  controller.abort();
  const cancelled = client(async () => { throw controller.signal.reason; });
  await assert.rejects(cancelled.apiRequest("/health", { signal: controller.signal }),
    (error) => error === controller.signal.reason);
  assert.equal(await client(async () => new Response(null, { status: 204 })).apiRequest("/empty"), undefined);
});
