import { strict as assert } from "node:assert";
import { Jev, JevError, Pacer, API_KEY_VARS, DEFAULT_BASE_URL, DEFAULT_MODEL, fromEnv, requestSession } from "../src/jev.ts";
import { Clef } from "../src/clef.ts";
import { Gemini } from "../src/gemini.ts";
import { OpenRouter } from "../src/openrouter.ts";
import { randomUUID } from "node:crypto";
import { questionId } from "../src/questions.ts";
import type { Question } from "../src/types.ts";
import { configurable } from "./builders.ts";
import { test, testAsync } from "./harness.ts";

await testAsync("jev: the stable default and explicit overrides reach the transport unchanged", async () => {
  const previous = process.env.JEV_LINT_MODEL;
  const sent: string[] = [];
  const transport: typeof fetch = async (_url, request) => {
    const body = JSON.parse(String(request?.body));
    sent.push(body.model);
    return Response.json({ model: body.model, answers: { q0000: { type: "noul", noul: 0.2 } } });
  };
  const questions = { q0000: { type: "noul" as const, instructions: { claim: "The input is empty." }, criteria: { true: "Empty.", false: "Nonempty." } } };
  try {
    delete process.env.JEV_LINT_MODEL;
    assert.equal(DEFAULT_MODEL, "jev-1.14.0");
    await new Jev({ apiKey: "fixture", fetch: transport }).ask({}, questions);
    process.env.JEV_LINT_MODEL = "jev-preview";
    await new Jev({ apiKey: "fixture", fetch: transport }).ask({}, questions);
    await new Jev({ apiKey: "fixture", fetch: transport, model: "jev-1.13.0" }).ask({}, questions);
    assert.deepEqual(sent, ["jev-1.14.0", "jev-preview", "jev-1.13.0"]);
  } finally {
    if (previous === undefined) delete process.env.JEV_LINT_MODEL;
    else process.env.JEV_LINT_MODEL = previous;
  }
});

await testAsync("jev: no API key is an auth error, not a crash mid-run", async () => {
  const jev = new Jev({ apiKey: "" });
  await assert.rejects(
    () =>
      jev.ask({}, {
        q0000: { type: "noul", instructions: {}, criteria: { true: "y", false: "n" } },
      }),
    (err: unknown) => {
      assert.ok(err instanceof JevError);
      assert.equal((err as JevError).kind, "auth");
      assert.match(err.message, /https:\/\/console\.typesafe\.ai\/keys/);
      assert.match(err.message, /export TYPESAFE_API_KEY=/);
      return true;
    },
  );
});

test("jev: a billing refusal is an auth error, since retrying will not help", () => {
  // 402 came back on every one of 69 requests in a run -- 23 batches times 3
  // passes -- because it was classified `other`, and `other` is per batch.
  assert.equal(Jev.classify(402, ""), "auth");
  assert.equal(Jev.classify(401, ""), "auth");
  assert.equal(Jev.classify(403, ""), "auth");
  assert.equal(Jev.classify(400, "max_tokens_exceeded"), "too_big");
  assert.equal(Jev.classify(400, "bad json"), "other");
  assert.equal(Jev.classify(500, ""), "other");
});

test("jev: a 403 whose body is an HTML page is one batch refused by a proxy, not the account", () => {
  // A web application firewall in front of the API answered 403 with its
  // own HTML page for a couple of files, and the run stopped on the first
  // one, leaving most of its subjects without a verdict. The key was fine:
  // every other batch answered.
  const page = '<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->';
  assert.equal(Jev.classify(403, page), "other");
  assert.equal(Jev.classify(403, "  <html><body>Forbidden</body></html>"), "other");
  assert.equal(Jev.classify(403, '{"error":"forbidden"}'), "auth", "the API's own refusal still stops the run");
});

await testAsync("jev: an HTML 403 reaches the caller as a per-batch failure naming the proxy", async () => {
  const fakeFetch = (async () =>
    new Response("<!DOCTYPE html><html><body>Access denied</body></html>", { status: 403 })) as typeof fetch;
  const jev = new Jev({ apiKey: "k", retries: 0, fetch: fakeFetch });
  await assert.rejects(
    () =>
      jev.ask({}, {
        q0000: { type: "noul", instructions: {}, criteria: { true: "y", false: "n" } },
      }),
    (err: unknown) => {
      assert.ok(err instanceof JevError);
      assert.equal((err as JevError).kind, "other");
      assert.match((err as JevError).message, /not from the API/);
      return true;
    },
  );
});

const request = { q: { type: "noul" as const, instructions: {}, criteria: { true: "yes", false: "no" } } };

await testAsync("jev: a refusal preserves the verdict of an already dispatched request", async () => {
  let finish!: () => void;
  let sent = 0;
  const session = requestSession(new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
    if (++sent > 1) return new Response(null, { status: 401 });
    return new Response(new ReadableStream({
      start(controller) {
        const signal = init!.signal!;
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        finish = () => {
          if (signal.aborted) return;
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ answers: { q: { type: "noul", noul: 0.8 } } })));
          controller.close();
        };
      },
    }));
  } }));
  const pending = session.askSplitting({}, request);
  await new Promise<void>(resolve => setImmediate(resolve));
  await assert.rejects(session.askSplitting({}, request), /401/);
  finish();
  assert.ok((await pending).answers?.q);
  await assert.rejects(session.askSplitting({}, request), /401/);
  assert.equal(sent, 2);
});

await testAsync("jev: a refusal releases a pending preparation that ignores its signal", async () => {
  let preparing = false;
  class Delayed extends Jev {
    protected override async beforeRequest() {
      if (!preparing) { preparing = true; await new Promise<void>(() => {}); }
    }
  }
  const session = requestSession(new Delayed({ apiKey: randomUUID(), fetch: async () => new Response(null, { status: 401 }) }));
  const pending = session.askSplitting({}, request).catch(error => error);
  await assert.rejects(session.askSplitting({}, request), /401/);
  const result = await Promise.race([pending, new Promise<void>(resolve => setImmediate(resolve))]);
  assert.ok(result instanceof JevError && result.status === 401);
});

await testAsync("jev: a refusal interrupts retry waits with the same error", async () => {
  for (const status of [429, 503]) {
    const controller = new AbortController();
    let sent = 0;
    const session = requestSession(new Jev({
      apiKey: randomUUID(), signal: controller.signal,
      fetch: async () => {
        if (++sent > 1) return new Response(null, { status: 401 });
        return new Response(null, { status, headers: { "retry-after": "60" } });
      },
    }));
    const pending = session.askSplitting({}, request);
    await new Promise<void>(resolve => setImmediate(resolve));
    const timeout = setTimeout(() => controller.abort(), 2000);
    const results = await Promise.allSettled([pending, session.askSplitting({}, request)]).finally(() => clearTimeout(timeout));
    for (const result of results) {
      assert.equal(result.status, "rejected");
      assert.ok(result.reason instanceof JevError && result.reason.status === 401);
    }
    assert.equal(sent, 2);
  }
});

const broken = (status: number, cause: Error) => new Response(new ReadableStream({
  start(controller) { controller.error(cause); },
}), { status, headers: { "retry-after": "0" } });

await testAsync("jev: temporary credential failures retry before sending, with the same budget as a broken response", async () => {
  for (const failure of [new JevError("lookup failed", { kind: "transient" }), new DOMException("lookup timed out", "TimeoutError")]) {
    let attempts = 0, sent = 0;
    class TemporaryFailure extends Jev {
      protected override async beforeRequest() { if (!attempts++) throw failure; }
    }
    const cause = new Error("sensitive body");
    const client = new TemporaryFailure({ apiKey: "fixture", retries: 1, fetch: async () => {
      sent++;
      return broken(503, cause);
    } });
    await assert.rejects(client.ask({}, request), (err: unknown) => err instanceof JevError && err.status === 503
      && err.kind === "transient" && err.cause === cause && !err.message.includes(cause.message));
    assert.equal(sent, 1);
    assert.equal(client.spent.retried, 1);
  }
});

await testAsync("jev: a broken server error can recover on the next request", async () => {
  let sent = 0;
  const client = new Jev({ apiKey: randomUUID(), retries: 1, fetch: async () =>
    ++sent === 1 ? broken(503, new Error()) : Response.json({ answers: { q: { type: "noul", noul: 0.5 } } }) });
  assert.ok((await client.ask({}, request)).answers?.q);
  assert.equal(sent, 2);
});

await testAsync("jev: a broken response keeps the refusal status and cause with a redacted message", async () => {
  for (const status of [401, 403]) {
    const cause = new Error("private response detail");
    const client = new Jev({ apiKey: "fixture", fetch: async () => broken(status, cause) });
    await assert.rejects(client.ask({}, request),
      (error: unknown) => error instanceof JevError && error.kind === "auth" && error.status === status
        && error.cause === cause && !error.message.includes(cause.message) && !JSON.stringify(error).includes(cause.message));
    assert.equal(client.spent.retried, 0);
  }
});

await testAsync("jev: an unreadable HTML 403 affects only the blocked request", async () => {
  for (const [status, type, refused] of [[403, "Text/HTML; charset=UTF-8", false], [403, "application/json", true], [401, "text/html", true]] as const) {
    let sent = 0;
    const session = requestSession(new Jev({ apiKey: randomUUID(), fetch: async () => {
      if (++sent > 1) return Response.json({ answers: { q: { type: "noul", noul: 0.5 } } });
      const failed = broken(status, new Error());
      failed.headers.set("content-type", type);
      return failed;
    } }));
    await assert.rejects(session.askSplitting({}, request), (e: unknown) => e instanceof JevError && e.status === status);
    assert.equal(session.refused, refused);
    if (!refused) assert.ok((await session.askSplitting({}, request)).answers?.q);
  }
});

for (const Provider of [Jev, Gemini, OpenRouter, Clef]) {
  await testAsync(`jev: ${Provider.name} never repeats a request after success headers`, async () => {
    for (const timeout of [false, true]) {
      let sends = 0;
      const cause = new Error("private response detail");
      const transport: typeof fetch = async (_, init) => {
        sends++;
        if (!timeout) return broken(200, cause);
        return new Response(new ReadableStream({
          start(controller) {
            init!.signal!.addEventListener("abort", () => controller.error(init!.signal!.reason), { once: true });
          },
        }), { headers: { "retry-after": "0" } });
      };
      const options = { apiKey: randomUUID(), accountId: "example", retries: 1, timeoutMs: 20, fetch: transport };
      const client = new Provider(options);
      await assert.rejects(client.ask({}, request), (err: unknown) => err instanceof JevError && err.status === 200
        && (timeout || err.cause === cause) && !err.message.includes(cause.message));
      assert.equal(sends, 1);
      assert.equal(client.spent.retried, 0);
    }
  });
}

await testAsync("jev: a stalled response body is still subject to the request timeout", async () => {
  let aborted = false;
  const client = new Jev({ apiKey: "fixture", timeoutMs: 25, retries: 0, fetch: async (_, init) =>
    new Response(new ReadableStream({
      start(controller) {
        const fallback = setTimeout(() => controller.close(), 1000);
        init!.signal!.addEventListener("abort", () => {
          aborted = true;
          clearTimeout(fallback);
          controller.error(init!.signal!.reason);
        }, { once: true });
      },
    }), { status: 403 }) });
  await assert.rejects(client.ask({}, { q: { type: "noul", instructions: {}, criteria: { true: "yes", false: "no" } } }),
    (error: unknown) => error instanceof JevError && error.kind === "auth" && error.status === 403);
  assert.ok(aborted);
});

await testAsync("jev: an empty question set costs nothing and makes no request", async () => {
  let called = false;
  const jev = new Jev({ apiKey: "k", onRequest: () => (called = true) });
  const res = await jev.ask({}, {});
  assert.deepEqual(res.answers, {});
  assert.equal(called, false);
  assert.equal(jev.calls, 0);
});

await testAsync("jev: a too-big request is halved until it fits, and answers merge", async () => {
  const jev = new Jev({ apiKey: "k", retries: 0 });
  const seen: string[][] = [];
  let calls = 0;
  jev.ask = async (_state: unknown, questions: Record<string, Question>) => {
    calls += 1;
    const names = Object.keys(questions);
    // A stand-in server whose limit is two questions: over it, it answers
    // as the real one does to a request over its token limit.
    // jev-lint-ignore-next-line error-message-matches-condition
    if (names.length > 2) {
      throw new JevError("max_tokens_exceeded", { status: 400, kind: "too_big" });
    }
    seen.push(names);
    return {
      answers: Object.fromEntries(names.map((n) => [n, { type: "noul", noul: 0.5 }])),
      usage: { input_tokens: 10 },
    };
  };
  const questions = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [
      questionId(i),
      { type: "noul", instructions: {}, criteria: { true: "y", false: "n" } },
    ]),
  ) as Record<string, Question>;
  const res = await jev.askSplitting({}, questions);
  assert.equal(Object.keys(res.answers!).length, 8, "every question must come back");
  assert.equal(res.usage!.input_tokens, 40);
  assert.ok(seen.every((s) => s.length <= 2));
  assert.ok(calls > 1);
});

await testAsync("jev: a sibling refusal preserves completed answers across nested splits", async () => {
  let finish!: () => void, started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const sent: string[] = [];
  const client = new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
    const names = Object.keys(JSON.parse(String(init?.body)).questions);
    if (names.length > 1) return new Response("max_tokens_exceeded", { status: 400 });
    const id = names[0];
    sent.push(id);
    if (id === "other") return new Response(null, { status: 401 });
    if (id === "b") { started(); await new Promise<void>(resolve => { finish = resolve; }); }
    return Response.json({ answers: { [id]: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12 } });
  } });
  const session = requestSession(client);
  const split = session.askSplitting({}, { a: request.q, b: request.q, c: request.q, d: request.q });
  await waiting;
  await assert.rejects(session.askSplitting({}, { other: request.q }), /401/);
  finish();
  const result = await split;
  assert.deepEqual(Object.keys(result.answers!), ["a", "b"]);
  assert.equal(result.usage?.input_tokens, client.spent.inputTokens);
  await assert.rejects(session.askSplitting({}, request), /401/);
  assert.deepEqual(sent, ["a", "b", "other"]);
});

await testAsync("jev: an empty answer page still accounts for completed work before a split refusal", async () => {
  for (const refused of ["a", "b"]) {
    const client = new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
      const ids = Object.keys(JSON.parse(String(init?.body)).questions);
      if (ids.length > 1) return new Response("max_tokens_exceeded", { status: 400 });
      if (ids[0] === refused) return new Response(null, { status: 401 });
      return Response.json({ answers: {}, usage: { input_tokens: 8, output_tokens: 1 } });
    } });
    const session = requestSession(client);
    const split = session.askSplitting({}, { a: request.q, b: request.q });
    if (refused === "a") await assert.rejects(split, /401/);
    else {
      const result = await split;
      assert.equal(result.refusal?.status, 401);
      assert.deepEqual(result.answers, {});
      assert.ok(client.spent.inputTokens > 0);
      assert.equal(result.usage?.input_tokens, client.spent.inputTokens);
      assert.equal(result.usage?.output_tokens, client.spent.outputTokens);
    }
    assert.equal(session.refused, true);
  }
});

await testAsync("jev: unrelated split failures still reach the caller", async () => {
  const session = requestSession(new Jev({ apiKey: randomUUID(), retries: 0, fetch: async (_, init) => {
    const names = Object.keys(JSON.parse(String(init?.body)).questions);
    if (names.length > 1) return new Response("max_tokens_exceeded", { status: 400 });
    if (names[0] === "b") return new Response(null, { status: 503 });
    return Response.json({ answers: { a: { type: "noul", noul: 0.9 } } });
  } }));
  await assert.rejects(session.askSplitting({}, { a: request.q, b: request.q }), /503/);
  assert.equal(session.refused, false);
});

await testAsync("jev: a single question that is still too big is not retried forever", async () => {
  const jev = new Jev({ apiKey: "k" });
  jev.ask = async () => {
    throw new JevError("max_tokens_exceeded", { status: 400, kind: "too_big" });
  };
  await assert.rejects(
    () =>
      jev.askSplitting({}, {
        q0000: { type: "noul", instructions: {}, criteria: { true: "y", false: "n" } },
      }),
    /max_tokens_exceeded/,
  );
});

await testAsync("jev: a 429 is waited out at a lower rate and the request goes again, not lost", async () => {
  // The server rate-limits with a bare 429 -- no retry-after, no ratelimit
  // headers -- on input tokens, not requests. The client mirrors the bucket
  // and paces itself; a 429 means the mirror was optimistic: it empties,
  // the rate drops, and the request that met it waits and goes again. It is
  // not a failure of the request and does not spend the retry budget.
  const pacer = new Pacer(1_000_000, 1_000_000);
  const jev = new Jev({ apiKey: "k", retries: 0, pacer, fetch: fakeFetch, rateLimitWaitMs: 1 });
  let calls = 0;
  async function fakeFetch(): Promise<Response> {
    calls += 1;
    if (calls <= 3) {
      return new Response('{"detail":{"error_type":"api_usage_error","message":"Rate limit exceeded."}}', { status: 429 });
    }
    return new Response(JSON.stringify({ answers: { q0000: { type: "noul", noul: 0.5 } }, usage: { input_tokens: 1 } }), { status: 200 });
  }
  const q = { q0000: { type: "noul", instructions: {}, criteria: { true: "y", false: "n" } } } as Record<string, Question>;
  const res = await jev.askSplitting({}, q);
  assert.ok(res.answers?.q0000, "the verdict came back after the 429s");
  assert.equal(jev.rateLimited, 3, "each refusal is counted");
  assert.equal(jev.retried, 0, "a 429 does not spend the retry budget");
  assert.ok(pacer.rate < 1_000_000 * 0.75 ** 2, `the rate dropped a quarter per 429, got ${pacer.rate}`);
  assert.ok(pacer.available() < 500_000, "the mirror was emptied and has only begun to refill");
});

test("jev: the pacer charges the estimate, refills at its rate, and makes a request wait", () => {
  const t0 = 1_000_000;
  const pacer = new Pacer(100_000, 300_000, t0);
  assert.equal(pacer.delay(250_000, t0), 0, "within the burst: no wait");
  assert.equal(pacer.delay(300_000, t0), 0);
  assert.equal(pacer.delay(2_000_000, t0), 0, "a request larger than the burst goes when the bucket is full, not never");
  // Charge 250k: 50k left; 100k more is 500 ms away at 100k/s. The three
  // instants below must go FORWARDS. This test used to read the clock back
  // from t0+500 to t0+250 and expect 250 ms, which only worked because
  // `refill` subtracted the negative elapsed time -- it was asserting the
  // backwards-clock bug, not the refill rate. Half the wait is now measured
  // by asking half way there.
  pacer.settle(0, 250_000);
  assert.equal(pacer.delay(100_000, t0), 500);
  assert.equal(pacer.delay(100_000, t0 + 250), 250, "half the refill, half the wait");
  assert.equal(pacer.delay(100_000, t0 + 500), 0);
  // The server counted more than the estimate: the difference is charged.
  pacer.settle(1_000, 21_000);
  assert.equal(pacer.delay(100_000, t0 + 500), 200);
  // A 429 empties the mirror and slows the refill.
  pacer.throttled(t0 + 500);
  assert.equal(pacer.rate, 75_000);
  assert.equal(pacer.available(t0 + 500), 0);
  assert.equal(pacer.delay(75_000, t0 + 500), 1000);
});

test("jev: the pacer treats a backwards clock as no elapsed time, not as a debt", () => {
  // `at` comes from `Date.now()` on every call, so an NTP step or a laptop
  // waking from suspend can hand `refill` a `now` that is earlier than the
  // last one. Unclamped, the elapsed term goes negative and SUBTRACTS from
  // the mirror: at the shipped 200,000 tokens/s a one-second step back takes
  // 200,000 tokens out of a bucket the server never touched, and the client
  // waits for a limit that is not being imposed -- silently, since no 429 is
  // involved and `rateLimited` stays zero. Reported from jev-test-filter,
  // which hit it by mixing `take()` against the wall clock with frozen-clock
  // `delay(n, t)` calls.
  const pacer = new Pacer(1000, 1000, 1_000_000);
  assert.equal(pacer.available(999_000), 1000, "a second backwards is not a second's worth of debt");
  // And the clock is still believed: `at` moves to the earlier instant, so a
  // second that passes from THERE refills from there. Refusing to move `at`
  // back would leave it in the future after a permanent step and stall the
  // bucket until the clock caught up.
  pacer.settle(0, 1000);
  assert.equal(pacer.available(999_500), 500, "half a second from the new instant is half the rate");
});

await testAsync("jev: a 429 that never clears is given up on, with the server's message", async () => {
  const jev = new Jev({ apiKey: "k", retries: 0, fetch: always429, rateLimitWaitMs: 1, rateLimitRetries: 3 });
  let calls = 0;
  async function always429(): Promise<Response> {
    calls += 1;
    return new Response('{"detail":{"message":"Rate limit exceeded."}}', { status: 429 });
  }
  const q = { q0000: { type: "noul", instructions: {}, criteria: { true: "y", false: "n" } } } as Record<string, Question>;
  await assert.rejects(() => jev.ask({}, q), /HTTP 429/);
  assert.equal(calls, 4, "one attempt plus rateLimitRetries");
});

await testAsync("jev: usage is priced at the published input rate", async () => {
  const jev = new Jev({ apiKey: "k" });
  jev.inputTokens = 1_000_000;
  assert.ok(Math.abs(jev.usd - 0.042) < 1e-9);
});

test("jev: the key and the endpoint prefer TYPESAFE_ and fall back to TYPESAFEAI_", () => {
  // The prevailing spelling wins, and an environment that only has the older
  // name keeps working -- an existing setup should not become a config error.
  assert.deepEqual(API_KEY_VARS, ["TYPESAFE_API_KEY", "TYPESAFEAI_API_KEY"]);
  assert.equal(fromEnv(API_KEY_VARS, { TYPESAFEAI_API_KEY: "old" }), "old");
  assert.equal(fromEnv(API_KEY_VARS, { TYPESAFE_API_KEY: "new", TYPESAFEAI_API_KEY: "old" }), "new");
  assert.equal(fromEnv(API_KEY_VARS, { TYPESAFE_API_KEY: "   ", TYPESAFEAI_API_KEY: "old" }), "old",
    "blank is not set");
  assert.equal(fromEnv(API_KEY_VARS, {}), null);
});

test("jev: the endpoint is configurable and a trailing slash does not double up", () => {
  assert.equal(new Jev({ apiKey: "k" }).baseUrl, DEFAULT_BASE_URL);
  assert.equal(new Jev({ apiKey: "k", baseUrl: "https://proxy.example/v1/" }).baseUrl,
    "https://proxy.example/v1", "or the request path would contain //");
});
