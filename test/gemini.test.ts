import { strict as assert } from "node:assert";
import { createModelClient, modelCachePath, modelSpec } from "../src/model.ts";
import type { JevOptions } from "../src/jev.ts";
import type { Question } from "../src/types.ts";
import { readAnswer, readChoice } from "../src/questions.ts";
import { test, testAsync } from "./harness.ts";

const model = "google:gemini-decision-1";
const questions: Record<string, Question> = {
  "lint:contradiction": { type: "noul", instructions: { statement: "The comment contradicts the code." }, criteria: { true: "contradiction", false: "consistent" } },
  score: { type: "score", instructions: { task: "Rate severity." }, criteria: ["none", "minor", "major"] },
  route: { type: "choice", instructions: { task: "Choose an action." }, criteria: { report: "A defect exists.", skip: "No defect exists." } },
};
const response = () => ({ answers: {
  q0: { type: "noul", noul: 0.99, confidence: 0.98 },
  q1: { type: "score", score: 1.12 },
  q2: { type: "choice", choice: "report", confidence: 0.9, probabilities: { report: 0.9, skip: 0.1 } },
}, usage: { total_input_tokens: 100, total_output_tokens: 0, total_tokens: 100 } });
const client = (options: JevOptions = {}) => createModelClient({ model, apiKey: "fixture", retries: 0, ...options });

await testAsync("gemini: translates the public Decisions API contract and preserves verdict IDs", async () => {
  const state = { source: "// returns null\nfunction get() { throw new Error(); }" };
  const c = client({ fetch: async (url, init) => {
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/decisions");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-goog-api-key"), "fixture");
    assert.equal(headers.has("authorization"), false);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "gemini-decision-1");
    assert.deepEqual(JSON.parse(body.input), state);
    assert.deepEqual(JSON.parse(body.questions.q0.instructions), questions["lint:contradiction"]!.instructions);
    assert.deepEqual(body.questions.q0.criteria, { true_description: "contradiction", false_description: "consistent" });
    assert.deepEqual(body.questions.q1.criteria, ["none", "minor", "major"]);
    assert.deepEqual(body.questions.q2.criteria, { report: "A defect exists.", skip: "No defect exists." });
    return Response.json(response());
  } });
  const result = await c.askSplitting(state, questions);
  assert.equal(readAnswer(result.answers, "lint:contradiction", "noul")?.value, 0.99);
  assert.equal(readAnswer(result.answers, "score", "score", 2)?.value, 1.12);
  assert.equal(readChoice(result.answers, "route", ["report", "skip"])?.choice, "report");
  assert.equal(c.spent.inputTokens, 100);
  assert.equal(c.spent.outputTokens, 0);
  assert.equal(c.spent.usd, 0.00001);
});

test("gemini: selection is explicit and caches are isolated from other providers", () => {
  assert.equal(modelSpec(model).provider, "google");
  assert.equal(modelSpec(model).implicitOpenRouter, false);
  assert.notEqual(modelCachePath("cache", model), modelCachePath("cache", "jev-1.14.0"));
  assert.notEqual(modelCachePath("cache", model), modelCachePath("cache", "openrouter:typesafe/jev-1.14"));
  assert.throws(() => client({ model: "google:unknown" }), /unknown.*model/i);
  assert.throws(() => client({ baseUrl: "https://example.com" }), /base.url|endpoint/i);
});

await testAsync("gemini: mapping criteria preserve their meaning in string descriptions", async () => {
  const criterion = { what: "The comment promises a value the function never returns.", examples: ["Promises null but always throws."], not_for: "Different wording with the same meaning." };
  const c = client({ fetch: async (_url, init) => {
    const { criteria } = JSON.parse(String(init?.body)).questions.q0;
    for (const description of [criteria.true_description, criteria.false_description]) {
      assert.equal(typeof description, "string");
      for (const text of [criterion.what, ...criterion.examples, criterion.not_for]) assert.ok(description.includes(text));
    }
    return Response.json(response());
  } });
  await c.askSplitting("source", { n: { type: "noul", instructions: { task: "Check the comment." }, criteria: { true: criterion, false: criterion } } });
});

await testAsync("gemini: missing credentials never borrow another provider's key", async () => {
  const c = client({ apiKey: "", fetch: async () => { throw new Error("must not send"); } });
  assert.deepEqual((await c.askSplitting({}, {})).answers, {});
  await assert.rejects(() => c.askSplitting({}, questions), /GEMINI_API_KEY/);
  assert.equal(c.spent.calls, 0);
});

await testAsync("gemini: malformed usage and verdict envelopes cannot become successful requests", async () => {
  for (const value of [null, { ...response(), answers: [] }, { ...response(), usage: {} },
    { ...response(), usage: { total_input_tokens: 100, total_output_tokens: 1 } },
    ...[-1, "100", 1.2].map(total_input_tokens => ({ ...response(), usage: { total_input_tokens, total_output_tokens: 0 } }))]) {
    const c = client({ fetch: async () => Response.json(value) });
    await assert.rejects(() => c.askSplitting({}, questions), /invalid/i);
    assert.equal(c.spent.calls, 0);
  }
  const c = client({ fetch: async () => new Response("{invalid JSON") });
  await assert.rejects(() => c.askSplitting({}, questions), /invalid JSON/i);
  assert.equal(c.spent.calls, 0);
});

await testAsync("gemini: question limits split without losing the input or original IDs", async () => {
  const many = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`question:${i}`, questions["lint:contradiction"]!]));
  let calls = 0;
  const c = client({ fetch: async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.input, "shared source");
    assert.ok(Object.keys(body.questions).length <= 1000);
    return Response.json({ ...response(), answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.4 }])) });
  } });
  const result = await c.askSplitting("shared source", many);
  assert.ok(calls > 1);
  assert.deepEqual(Object.keys(result.answers!).sort(), Object.keys(many).sort());
  assert.equal(c.spent.inputTokens, calls * 100);
});

await testAsync("gemini: an oversized input fails before sending", async () => {
  const c = client({ fetch: async () => { throw new Error("must not send"); } });
  await assert.rejects(() => c.askSplitting("あ".repeat(100000), { n: questions["lint:contradiction"]! }), /context/i);
  assert.equal(c.spent.calls, 0);
});

await testAsync("gemini: existing retry and cancellation controls cover quota failures", async () => {
  let calls = 0;
  const c = client({ rateLimitRetries: 1, fetch: async () => ++calls === 1
    ? new Response("quota", { status: 429, headers: { "retry-after": "0" } }) : Response.json(response()) });
  await c.askSplitting({}, questions);
  assert.equal(calls, 2);
  assert.equal(c.spent.rateLimited, 1);
  const unavailable = client({ rateLimitRetries: 0, fetch: async () => new Response("quota", { status: 429 }) });
  await assert.rejects(() => unavailable.askSplitting({}, questions), /429/);
  assert.equal(unavailable.spent.calls, 0);
  const cancelled = client({ signal: AbortSignal.abort(), fetch: async () => { throw new Error("must not send"); } });
  await assert.rejects(() => cancelled.askSplitting({}, questions), /abort/i);
});

await testAsync("gemini: measured tokens settle the existing nominal cost budget", async () => {
  const small = { n: questions["lint:contradiction"]! };
  let sends = 0;
  const c = client({ budget: { maxUsd: 0.001 }, fetch: async () => {
    sends++;
    return Response.json({ ...response(), usage: { total_input_tokens: 10000, total_output_tokens: 0 } });
  } });
  await c.askSplitting("source", small);
  await assert.rejects(() => c.askSplitting("source", small), /budget/);
  assert.equal(sends, 1);
  assert.equal(c.spent.calls, 1);
  const withinBudget = client({ budget: { maxUsd: 0.001 }, fetch: async () => Response.json(response()) });
  await withinBudget.askSplitting("source", small);
  await withinBudget.askSplitting("source", small);
  assert.equal(withinBudget.spent.calls, 2);
});
