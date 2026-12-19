import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { Jev } from "../src/jev.ts";
import { RequestControl } from "../src/request-control.ts";
import { testAsync } from "./harness.ts";

const questions = { q: { type: "noul" as const, instructions: {}, criteria: { true: "yes", false: "no" } } };

await testAsync("request-control: consent is checked again for every outbound request", async () => {
  let permitted = true, sent = 0, checked = 0;
  const client = new Jev({ apiKey: "test", beforeSend: async () => { checked++; if (!permitted) throw new Error("withdrawn"); },
    fetch: async () => { sent++; return Response.json({ answers: { q: { type: "noul", noul: 0.1 } } }); } });
  await client.ask({}, questions);
  permitted = false;
  await assert.rejects(client.ask({}, questions), /withdrawn/);
  assert.equal(sent, 1);
  assert.equal(checked, 2);
});

await testAsync("request-control: authorize enforces budgets and releases a denied permit", async () => {
  const blocked = new RequestControl({ budget: { maxRequests: 0 } });
  await assert.rejects(blocked.authorize(1, 0), /budget/);
  let allowed = false;
  const control = new RequestControl({
    budget: { maxRequests: 1 },
    beforeSend: async () => { if (!allowed) throw new Error("withdrawn"); },
  });
  await assert.rejects(control.authorize(1, 0), /withdrawn/);
  allowed = true;
  await control.authorize(1, 0);
  await assert.rejects(control.authorize(1, 0), /budget/);
});

await testAsync("request-control: cancellation before authorize completes releases the permit", async () => {
  const client = new AbortController();
  const control = new RequestControl({ signal: client.signal, budget: { maxRequests: 1 } });
  const local = new AbortController();
  queueMicrotask(() => local.abort(new Error("local stop")));
  await assert.rejects(control.authorize(1, 0, local.signal), /local stop/);
  queueMicrotask(() => client.abort(new Error("client stop")));
  await assert.rejects(control.authorize(1, 0, new AbortController().signal), /client stop/);
});

await testAsync("request-control: denying a pending charge leaves the exact remaining USD budget", async () => {
  const stop = new AbortController();
  const control = new RequestControl({
    budget: { maxUsd: 0.31 },
    beforeSend: async ({ request }) => { if (request === 2) await new Promise<void>(() => {}); },
  });
  await control.authorize(1, 0.1);
  const denied = control.authorize(1, 0.2, stop.signal);
  await assert.rejects(control.authorize(1, 0.02), /budget/);
  stop.abort(new Error("withdrawn"));
  await assert.rejects(denied, /withdrawn/);
  await control.authorize(1, 0.21);
  await assert.rejects(control.authorize(1, 0.01), /budget/);
});

await testAsync("request-control: concurrent spending survives a denied reservation", async () => {
  const stop = new AbortController();
  const control = new RequestControl({
    budget: { maxUsd: 1 },
    beforeSend: async ({ request }) => { if (request === 1) await new Promise<void>(() => {}); },
  });
  const denied = control.authorize(1, 0.25, stop.signal);
  await control.authorize(1, 0.5);
  stop.abort(new Error("withdrawn"));
  await assert.rejects(denied, /withdrawn/);
  await assert.rejects(control.authorize(1, 0.51), /budget/);
  await control.authorize(1, 0.5);
});

await testAsync("request-control: refused consent returns only the unsent reservation", async () => {
  const state = { source: "x".repeat(3000) };
  for (const budget of [{ maxRequests: 2 }, { maxInputTokens: 2300 }, { maxUsd: 0.0001 }]) {
    const permits = new Set<number>();
    let sends = 0;
    const client = new Jev({
      apiKey: randomUUID(), budget,
      beforeSend: async ({ request }) => {
        assert.ok(!permits.has(request));
        permits.add(request);
        if (permits.size === 2) throw new Error("withdrawn");
      },
      fetch: async () => { sends++; return Response.json({ answers: {} }); },
    });
    await client.ask(state, questions);
    await assert.rejects(client.ask(state, questions), /withdrawn/);
    await client.ask(state, questions);
    await assert.rejects(client.ask(state, questions), /budget/);
    assert.equal(sends, 2);
  }
});

await testAsync("request-control: concurrent requests cannot overspend the request budget", async () => {
  let sent = 0;
  const client = new Jev({ apiKey: "test", budget: { maxRequests: 1 }, fetch: async () => { sent++; return Response.json({ answers: {} }); } });
  const outcomes = await Promise.allSettled([client.ask({}, questions), client.ask({}, questions)]);
  assert.equal(outcomes.filter((o) => o.status === "rejected").length, 1);
  assert.equal(sent, 1);
});

await testAsync("request-control: cancellation and an exhausted token or cost budget prevent sending", async () => {
  for (const options of [{ signal: AbortSignal.abort() }, { budget: { maxInputTokens: 0 } }, { budget: { maxUsd: 0 } }, { budget: { maxMs: 0 } }]) {
    let sent = false;
    const client = new Jev({ apiKey: "test", ...options, fetch: async () => { sent = true; return Response.json({}); } });
    await assert.rejects(client.ask({}, questions));
    assert.equal(sent, false);
  }
});

await testAsync("request-control: cancellation during backoff prevents another request", async () => {
  const controller = new AbortController();
  let sent = 0, checked = 0;
  const client = new Jev({ apiKey: "test", signal: controller.signal, beforeSend: async () => { checked++; }, fetch: async () => {
    sent++; controller.abort(); return new Response("retry", { status: 500 });
  } });
  await assert.rejects(client.ask({}, questions));
  assert.equal(sent, 1);
  assert.equal(checked, 1);
});

await testAsync("request-control: a retry must obtain fresh authorization before sending again", async () => {
  let checked = 0, sent = 0;
  const client = new Jev({ apiKey: "test", retries: 1, beforeSend: async () => { if (++checked > 1) throw new Error("withdrawn"); },
    fetch: async () => { sent++; return new Response("retry", { status: 500, headers: { "retry-after": "0" } }); } });
  await assert.rejects(client.ask({}, questions), /withdrawn/);
  assert.equal(checked, 2);
  assert.equal(sent, 1);
});

await testAsync("request-control: actual token usage retires remaining budget before another request", async () => {
  let sent = 0;
  const client = new Jev({ apiKey: "test", budget: { maxInputTokens: 1000 }, fetch: async () => {
    sent++; return Response.json({ answers: {}, usage: { input_tokens: 1500 } });
  } });
  await client.ask({}, questions);
  await assert.rejects(client.ask({}, questions), /budget/);
  assert.equal(sent, 1);
});

await testAsync("request-control: malformed token usage cannot free budget or fabricate spend", async () => {
  for (const input_tokens of [-1, 1.5, "0", Infinity]) {
    const client = new Jev({ apiKey: "test", fetch: async () => Response.json({ answers: {}, usage: { input_tokens } }) });
    await assert.rejects(client.ask({}, questions), /usage/);
  }
});
