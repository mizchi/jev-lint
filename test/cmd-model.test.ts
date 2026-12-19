import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import type { Confirm } from "../src/cli/confirm.ts";
import { main } from "../src/cli/main.ts";
import { Gemini } from "../src/gemini.ts";
import { Jev, JevError, requestSession } from "../src/jev.ts";
import { modelCachePath } from "../src/model.ts";
import { shippedRulesPath } from "../src/rules.ts";
import { testAsync } from "./harness.ts";

async function project(run: (requests: string[]) => Promise<void>) {
  const previous = process.cwd(), cwd = mkdtempSync(join(tmpdir(), "jev-model-cli-")), transport = globalThis.fetch;
  const keys = ["OPENROUTER_API_KEY", "TYPESAFE_API_KEY", "TYPESAFEAI_API_KEY", "GEMINI_API_KEY", "JEV_LINT_MODEL", "JEV_TEST_GOOGLE_KEY",
    "JEV_LINT_GOOGLE_CLOUD_PROJECT", "JEV_LINT_GOOGLE_ACCESS_TOKEN", "CLOUDSDK_CONFIG", "GOOGLE_APPLICATION_CREDENTIALS", "PATH"] as const;
  const environment = keys.map((key) => [key, process.env[key]] as const), requests: string[] = [];
  try {
    mkdirSync(join(cwd, "src")); writeFileSync(join(cwd, "src/a.ts"), "export function identity(n: number) { return n; }\n");
    process.chdir(cwd); execFileSync("git", ["init", "-q"]); execFileSync("git", ["add", "src"]); process.env.OPENROUTER_API_KEY = "native-fixture"; process.env.TYPESAFE_API_KEY = "jev-fixture"; delete process.env.JEV_LINT_MODEL;
    globalThis.fetch = async (url, init) => {
      const native = String(url) === "https://openrouter.ai/api/alpha/decisions";
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${native ? "native-fixture" : "jev-fixture"}`);
      const body = JSON.parse(String(init?.body)); requests.push(body.model);
      const answers = Object.fromEntries(Object.entries(body.questions).map(([id, value]) => {
        const q = value as { type: string; instructions: { candidate?: { key: string } } };
        if (q.type !== "choice") return [id, { type: "noul", noul: 0.1 }];
        const choice = q.instructions.candidate?.key === "typescript/fn-name-promises" ? "enable" : "defer";
        return [id, { type: "choice", choice, confidence: 1, probabilities: { enable: choice === "enable" ? 1 : 0, defer: choice === "defer" ? 1 : 0, skip: 0, insufficient_context: 0 } }];
      }));
      return Response.json({ model: body.model, answers, usage: { input_tokens: 100, output_tokens: 0, ...(native ? { cost: 0.0001 } : {}) } });
    };
    await run(requests);
  } finally {
    globalThis.fetch = transport; process.chdir(previous); rmSync(cwd, { recursive: true, force: true });
    for (const [key, value] of environment) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

const cloudModel = "google-cloud:gemini-decision-2";
const cloudArgs = ["run", "typescript/fn-name-promises", "src", "--cache", "cache", "--json"];

function stubGcloud(script: string) {
  process.env.JEV_LINT_GOOGLE_CLOUD_PROJECT = "lint-project";
  process.env.CLOUDSDK_CONFIG = process.cwd();
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  process.env.PATH = `${process.cwd()}:${process.env.PATH}`;
  writeFileSync("gcloud", `#!/bin/sh
case "$*" in
  "auth application-default print-access-token"*) ;;
  *) exit 2 ;;
esac
echo called >> calls
${script}
`, { mode: 0o755 });
}

function stubAdc() {
  stubGcloud('echo "$JEV_TEST_GOOGLE_KEY"');
  const token = randomUUID();
  process.env.JEV_TEST_GOOGLE_KEY = token;
  return token;
}

function cleanBatch() {
  return Response.json({ answers: { q0: { type: "noul", noul: 0.1 } }, usage: { total_input_tokens: 10, total_output_tokens: 0 } });
}

function hookProject() {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { stdio: "pipe" });
  git("commit", "-qm", "Add identity");
  git("branch", "base");
  git("branch", "--set-upstream-to=base");
  writeFileSync("AGENTS.md", "Export a named function from each module.\n");
  writeFileSync("src/b.ts", "export function add(x: number, y: number) { return x + y; }\n");
  git("add", "src");
  git("commit", "-qm", "Add addition");
  writeFileSync("src/c.ts", "export function square(x: number) { return x * x; }\n");
  git("add", "src");
  writeFileSync("hook.mjs", `
    import { appendFileSync } from "node:fs";
    import { main } from "${new URL("../src/cli/main.ts", import.meta.url).href}";
    globalThis.fetch = async url => {
      appendFileSync("sent", new URL(url).hostname + "\\n");
      return new Response(null, { status: 403 });
    };
    process.exitCode = await main(process.argv.slice(2));
  `);
  return git;
}

await testAsync("cmd-model: installed Cloud hooks run the local CLI only for the selected Cloud model", async () => {
  await project(async () => {
    stubAdc();
    hookProject();
    writeFileSync("npx", "#!/bin/sh\necho called >> npx-calls\nexit 23\n", { mode: 0o755 });
    mkdirSync("node_modules/.bin", { recursive: true });
    for (const hook of ["pre-commit", "pre-push"]) {
      assert.equal((await cli(["init", `--${hook}`, "--cloud-hook", "--json"])).code, 0);
      const run = (model: string, project = "lint-project", expected = 0) => {
        writeFileSync("sent", "");
        writeFileSync(".jev-lint.yaml", `model: ${model}\napiKeyEnv: JEV_TEST_GOOGLE_KEY\nrules: { typescript/fn-name-promises: on, git/commit-message-describes-diff: on, git/diff-follows-instructions: on }\n`);
        const result = spawnSync("sh", [`.git/hooks/${hook}`], { encoding: "utf8", env: { ...process.env,
          TYPESAFE_API_KEY: "", TYPESAFEAI_API_KEY: "", OPENROUTER_API_KEY: "", GEMINI_API_KEY: "",
          JEV_LINT_GOOGLE_CLOUD_PROJECT: project, JEV_LINT_MODEL: cloudModel, JEV_LINT_API_KEY_HOOK: "1" } });
        assert.equal(result.status, expected, result.stderr);
        return readFileSync("sent", "utf8");
      };
      assert.equal(run(cloudModel, ""), "");
      assert.equal(run(cloudModel, "lint-project", 2), "");
      const executable = "node_modules/.bin/jev-lint";
      writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" --experimental-strip-types hook.mjs "$@"\n`, { mode: 0o755 });
      assert.equal(run("google:gemini-decision-2"), "");
      assert.match(run(cloudModel), /^(aiplatform\.googleapis\.com\n)+$/);
      rmSync(executable);
    }
    assert.equal(existsSync("npx-calls"), false);
    assert.equal((await cli(["init", "--cloud-hook", "--json"])).code, 2);
    assert.equal((await cli([...cloudArgs, "--cloud-hook", "--dry-run"])).code, 2);
  });
});

await testAsync("cmd-model: Cloud hooks report unreadable or ambiguous settings when the model is unknown", async () => {
  await project(async requests => {
    stubAdc();
    process.env.JEV_LINT_MODEL = "jev-1.14.0";
    for (const cmd of [["review", "--staged"], ["commits", "@{upstream}..HEAD"]]) {
      const args = [...cmd, "--cloud-hook"];
      for (const bad of [`model: ${cloudModel}\nrules: [`, `model: [${cloudModel}]\n`]) {
        writeFileSync(".jev-lint.yaml", bad);
        const result = await cli(args);
        assert.equal(result.code, 2);
        assert.match(result.log, /config error/);
        assert.equal((await cli([...args, "--model", "jev-1.14.0"])).code, 0);
      }
      writeFileSync(".jev-lint.yaml", `model: ${cloudModel}\n`);
      writeFileSync(".jev-lint.yml", "model: jev-1.14.0\n");
      assert.equal((await cli(args)).code, 2);
      assert.equal((await cli([...args, "--model", "jev-1.14.0"])).code, 0);
      rmSync(".jev-lint.yml");
      assert.equal((await cli([...args, "--config", "missing.yml"])).code, 2);
    }
    assert.equal(existsSync("calls"), false);
    assert.deepEqual(requests, []);
  });
});

await testAsync("cmd-model: manual Git aliases need an explicit model when a hook could issue the same command", async () => {
  await project(async () => {
    stubAdc();
    hookProject();
    writeFileSync(".jev-lint.yaml", `model: ${cloudModel}\nrules: { typescript/fn-name-promises: on, git/commit-message-describes-diff: on }\n`);
    for (const [hook, command] of [["pre-commit", "review --staged"], ["pre-push", "commits '@{upstream}..HEAD'"]]) {
      const alias = (flags = "") => {
        writeFileSync("sent", "");
        const result = spawnSync("git", ["-C", "src", "-c",
          `alias.lint=!"${process.execPath}" --experimental-strip-types hook.mjs ${command} --fail-on error ${flags}`, "lint"], { encoding: "utf8" });
        return { status: result.status, log: result.stderr, sent: readFileSync("sent", "utf8") };
      };
      const checkImplicitAlias = () => {
        const ambiguous = alias();
        assert.equal(ambiguous.status, 3);
        assert.match(ambiguous.log, /--model/);
        assert.equal(ambiguous.sent, "");
      };
      checkImplicitAlias();
      assert.match(alias("--model " + cloudModel).sent, /aiplatform\.googleapis\.com/);
      for (const mode of [[], ["--cloud-hook"]]) {
        assert.equal((await cli(["init", "--" + hook, ...mode, "--force", "--json"])).code, 0);
        checkImplicitAlias();
        assert.match(alias("--model " + cloudModel).sent, /aiplatform\.googleapis\.com/);
      }
    }
  });
});

await testAsync("cmd-model: third-party Git hooks require Cloud opt-in even without a tracked hook", async () => {
  await project(async () => {
    stubAdc();
    const git = hookProject();
    git("add", "AGENTS.md");
    writeFileSync(".jev-lint.yaml", `model: ${cloudModel}\nrules: { typescript/fn-name-promises: on, git/commit-message-describes-diff: on, git/diff-follows-instructions: on }\n`);
    for (const [hook, command] of [
      ["pre-commit", "review --staged"], ["pre-commit", "commits --staged"],
      ["pre-push", "review --base base"], ["pre-push", "commits '@{upstream}..HEAD'"],
      ["pre-commit", "run git/diff-follows-instructions --staged"],
      ["pre-push", "run git/commit-message-describes-diff '@{upstream}..HEAD'"],
      ["pre-push", `run --file "${shippedRulesPath()}/git/commit-message-describes-diff/rule.yml" '@{upstream}..HEAD'`],
    ]) {
      const invoke = (prefix: string, flags: string) => {
        writeFileSync("sent", "");
        writeFileSync(`.git/hooks/${hook}`, `#!/bin/sh\n${prefix} "${process.execPath}" --experimental-strip-types hook.mjs ${command} --fail-on error ${flags} || [ "$?" -eq 3 ]\n`, { mode: 0o755 });
        git("hook", "run", hook);
        return readFileSync("sent", "utf8");
      };
      assert.equal(invoke("", ""), "");
      assert.equal(invoke("unset GIT_PREFIX; JEV_LINT_API_KEY_HOOK=1", ""), "");
      assert.equal(invoke("JEV_LINT_API_KEY_HOOK=1", "--cloud-hook --model openrouter:typesafe/jev-1.14"), "");
      assert.match(invoke("", "--cloud-hook"), /aiplatform\.googleapis\.com/, command);
    }
  });
});

await testAsync("cmd-model: checking out a Cloud hook cannot upgrade an ordinary installation", async () => {
  await project(async () => {
    stubAdc();
    const git = hookProject();
    mkdirSync("node_modules/.bin", { recursive: true });
    writeFileSync("node_modules/.bin/jev-lint", `#!/bin/sh\nexec "${process.execPath}" --experimental-strip-types hook.mjs "$@"\n`, { mode: 0o755 });
    writeFileSync(".jev-lint.yaml", `model: ${cloudModel}\nrules: { typescript/fn-name-promises: on, git/commit-message-describes-diff: on, git/diff-follows-instructions: on }\n`);
    for (const hook of ["pre-commit", "pre-push"]) {
      const body = `.jev-lint/hooks/${hook}`;
      const install = async (cloud: boolean) => {
        const args = ["init", "--" + hook, "--force", "--json", ...(cloud ? ["--cloud-hook"] : [])];
        assert.equal((await cli(args)).code, 0);
      };
      const sent = () => {
        writeFileSync("sent", "");
        git("hook", "run", hook);
        return readFileSync("sent", "utf8");
      };
      await install(true);
      const cloudBody = readFileSync(body, "utf8");
      assert.match(sent(), /aiplatform\.googleapis\.com/);
      await install(false);
      writeFileSync(body, cloudBody);
      assert.equal(sent(), "");
      await install(true);
      assert.match(sent(), /aiplatform\.googleapis\.com/);
    }
  });
});

await testAsync("cmd-model: ordinary Git hooks keep Cloud review opt-in even with an API key", async () => {
  await project(async () => {
    stubAdc();
    process.env.JEV_LINT_GOOGLE_ACCESS_TOKEN = randomUUID();
    const git = hookProject();
    writeFileSync("npx", `#!/bin/sh
if [ -n "$JEV_LINT_GOOGLE_CLOUD_PROJECT$JEV_LINT_GOOGLE_ACCESS_TOKEN" ]; then echo inherited >> npx-cloud; fi
shift 2
exec "${process.execPath}" --experimental-strip-types hook.mjs "$@"
`, { mode: 0o755 });
    const rules = "rules: { typescript/fn-name-promises: on, git/commit-message-describes-diff: on, git/diff-follows-instructions: on }\n";
    for (const hook of ["pre-commit", "pre-push"]) {
      assert.equal((await cli(["init", `--${hook}`, "--json"])).code, 0);
      writeFileSync("sent", "");
      writeFileSync("npx-cloud", "");
      writeFileSync(".jev-lint.yaml", `model: ${cloudModel}\n${rules}`);
      execFileSync("sh", [`.git/hooks/${hook}`], { stdio: "pipe" });
      assert.equal(readFileSync("npx-cloud", "utf8"), "");
      assert.equal(readFileSync("sent", "utf8"), "");
      const shim = `.git/hooks/${hook}`;
      const adcShim = readFileSync(shim, "utf8").replace(" JEV_LINT_GOOGLE_ACCESS_TOKEN", "");
      writeFileSync(shim, adcShim);
      assert.equal((await cli(["init", `--${hook}`, "--force", "--json"])).code, 0);
      const command = hook === "pre-commit" ? "review --staged" : "commits '@{upstream}..HEAD'";
      writeFileSync(`.jev-lint/hooks/${hook}`, `#!/bin/sh\nnpx -y jev-lint ${command} --fail-on error || [ "$?" -eq 3 ]\n`);
      process.env.JEV_LINT_MODEL = cloudModel;
      writeFileSync(".jev-lint.yaml", rules);
      git("hook", "run", hook);
      assert.equal(readFileSync("npx-cloud", "utf8"), "");
      assert.equal(readFileSync("sent", "utf8"), "");
      assert.equal(existsSync("calls"), false);
      writeFileSync(".jev-lint.yaml", "model: google:gemini-decision-2\napiKeyEnv: JEV_TEST_GOOGLE_KEY\n" + rules);
      git("hook", "run", hook);
      assert.match(readFileSync("sent", "utf8"), /generativelanguage\.googleapis\.com/);
      const tracked = `.jev-lint/hooks/${hook}`;
      const previous = readFileSync(tracked, "utf8");
      assert.equal((await cli(["init", `--${hook}`, "--cloud-hook", "--force", "--json"])).code, 0);
      writeFileSync(tracked, previous);
      writeFileSync("sent", "");
      git("hook", "run", hook);
      assert.equal(readFileSync("npx-cloud", "utf8"), "");
      assert.match(readFileSync("sent", "utf8"), /generativelanguage\.googleapis\.com/);
    }
  });
});

await testAsync("cmd-model: an unrelated Cloud hook skips configuration errors and cache migration", async () => {
  await project(async requests => {
    stubAdc();
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
    mkdirSync(".jev-lint");
    const legacy = ".jev-lint/baseline.json";
    writeFileSync(legacy, JSON.stringify({ schema: "jev-lint-cache-4", entries: { aaaaaaaaaaaaaaaaaaaaaaaa: { value: 1, kind: "noul" } } }));
    for (const args of [["review", "--staged"], ["commits", "@{upstream}..HEAD"]]) {
      writeFileSync(".jev-lint.yaml", "model: jev-1.14.0\n");
      assert.equal((await cli([...args, "--cloud-hook"])).code, 0);
      assert.ok(existsSync(legacy));
      assert.ok(!existsSync(".jev-lint/verdicts"));
      writeFileSync(".jev-lint.yaml", "model: jev-1.14.0\nunknown: true\n");
      assert.equal((await cli([...args, "--cloud-hook"])).code, 0);
      assert.equal((await cli(args)).code, 2);
      assert.equal((await cli([...args, "--cloud-hook", "--model", cloudModel])).code, 2);
    }
    assert.equal(existsSync("calls"), false);
    assert.deepEqual(requests, []);
  });
});

await testAsync("cmd-model: Gemini reports the endpoint that actually received each request", async () => {
  await project(async () => {
    stubAdc();
    for (const options of [{ apiKey: randomUUID() }, { cloudProject: "lint-project" }]) {
      let destination = "";
      const client = new Gemini({ model: "gemini-decision-2", ...options,
        fetch: async url => { destination = String(url); return cleanBatch(); },
      });
      client.baseUrl = "https://example.invalid";
      await client.ask({}, { q: { type: "noul", instructions: {}, criteria: { true: "yes", false: "no" } } });
      assert.notEqual(destination, client.baseUrl);
      assert.equal(client.endpointIdentity, destination);
    }
  });
});

await testAsync("cmd-model: Google Cloud uses local ADC only on cache misses and isolates each project", async () => {
  await project(async () => {
    const token = stubAdc();
    process.env.GEMINI_API_KEY = randomUUID();
    writeFileSync(".jev-lint.yaml", `model: ${cloudModel}\n`);
    writeFileSync("src/b.ts", "export function add(x: number, y: number) { return x + y; }\n");
    const sent: string[] = [];
    globalThis.fetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body));
      sent.push(String(url));
      const project = process.env.JEV_LINT_GOOGLE_CLOUD_PROJECT;
      if (String(url) !== `https://aiplatform.googleapis.com/v1beta1/projects/${project}/locations/global/decisions`
        || headers.get("authorization") !== `Bearer ${token}` || headers.has("x-goog-api-key")
        || headers.get("x-goog-user-project") !== project || body.model !== "gemini-decision-2") return new Response(null, { status: 403 });
      return Response.json({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.1 }])),
        usage: { total_input_tokens: 100, total_output_tokens: 0 } });
    };
    assert.equal((await cli([...cloudArgs, "--dry-run"])).code, 0);
    assert.equal(existsSync("calls"), false);
    const result = await cli([...cloudArgs, "--group", "file", "--record", "answers.json"]);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(sent.length, 2);
    assert.ok(!JSON.stringify(result).includes(token));
    assert.ok(!readFileSync("answers.json", "utf8").includes(token));
    assert.equal((await cli([...cloudArgs, "--group", "file"])).code, 0);
    assert.equal(sent.length, 2);
    assert.equal(readFileSync("calls", "utf8").trim(), "called");
    process.env.JEV_LINT_GOOGLE_CLOUD_PROJECT = "other-project";
    assert.equal((await cli([...cloudArgs, "--group", "file"])).code, 0);
    assert.equal(sent.length, 4);
    assert.notEqual(modelCachePath("cache", cloudModel), modelCachePath("cache", "google:gemini-decision-2"));
  });
});

await testAsync("cmd-model: Google Cloud stops queued sends at JSON 403 headers without reading the body", async () => {
  await project(async () => {
    stubAdc();
    let sends = 0, cancelled = false, started!: () => void, allow!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const permission = new Promise<void>(resolve => { allow = resolve; });
    const client = new Gemini({ cloudProject: "lint-project", model: "gemini-decision-2",
      beforeSend: async ({ request }) => { if (request === 1) { started(); await permission; } },
      fetch: async () => {
        if (++sends > 1) return cleanBatch();
        return new Response(new ReadableStream({
          pull(controller) { allow(); setImmediate(() => controller.close()); },
          cancel() { cancelled = true; },
        }, { highWaterMark: 0 }), { status: 403, headers: { "content-type": "Application/JSON; charset=utf-8" } });
      },
    });
    const session = requestSession(client);
    const questions = { n: { type: "noul" as const, instructions: {}, criteria: { true: "yes", false: "no" } } };
    const pending = session.askSplitting({}, questions);
    await waiting;
    const results = await Promise.allSettled([pending, session.askSplitting({}, questions)]);
    assert.equal(sends, 1);
    assert.ok(cancelled);
    for (const result of results) assert.ok(result.status === "rejected" && /403/.test(result.reason.message));
  });
});

await testAsync("cmd-model: Google Cloud continues after a proxy's HTML 403 but stops on API permission errors", async () => {
  await project(async () => {
    const token = stubAdc();
    writeFileSync("src/b.ts", "export function square(x: number) { return x * x; }\n");
    for (const html of [true, false]) {
      let sent = 0;
      globalThis.fetch = async () => {
        if (++sent === 1) return new Response(html ? `<html>${token}</html>` : JSON.stringify({ error: token }), { status: 403 });
        return cleanBatch();
      };
      const result = await cli([...cloudArgs, "--model", cloudModel, "--concurrency", "1", "--force"]);
      assert.equal(result.code, 3);
      assert.equal(sent, html ? 2 : 1);
      assert.equal(result.value.stats.missing, html ? 1 : 2);
      if (html) assert.match(JSON.stringify(result.value), /proxy or firewall/);
      assert.ok(!JSON.stringify(result).includes(token));
    }
  });
});

await testAsync("cmd-model: Google Cloud renews rejected ADC once and shares the new token across batches", async () => {
  await project(async () => {
    const expired = stubAdc();
    const fresh = randomUUID();
    writeFileSync("src/b.ts", "export function square(x: number) { return x * x; }\n");
    globalThis.fetch = async (_, init) => {
      const bearer = new Headers(init?.headers).get("authorization");
      if (bearer === `Bearer ${expired}`) {
        process.env.JEV_TEST_GOOGLE_KEY = fresh;
        return new Response(expired, { status: 401 });
      }
      if (bearer !== `Bearer ${fresh}`) return new Response(null, { status: 403 });
      return cleanBatch();
    };
    const result = await cli([...cloudArgs, "--model", cloudModel, "--concurrency", "2"]);
    assert.equal(result.code, 0);
    assert.equal(result.value.stats.missing, 0);
    assert.equal(readFileSync("calls", "utf8").trim().split("\n").length, 2);
  });
});

await testAsync("cmd-model: Google Cloud stops after a second ADC rejection without disclosing the response", async () => {
  await project(async () => {
    const token = stubAdc();
    let sent = 0;
    globalThis.fetch = async () => { sent++; return new Response(token, { status: 401 }); };
    const result = await cli([...cloudArgs, "--model", cloudModel]);
    assert.equal(sent, 2);
    assert.equal(result.code, 3);
    assert.match(JSON.stringify(result.value), /HTTP 401/);
    assert.ok(!JSON.stringify(result).includes(token));
  });
});

await testAsync("cmd-model: a document change during ADC lookup revokes permission to send the old snapshot", async () => {
  await project(async () => {
    stubGcloud('echo changed > target.md\necho "$JEV_TEST_GOOGLE_KEY"');
    process.env.JEV_TEST_GOOGLE_KEY = randomUUID();
    writeFileSync("source.md", "Node 24 is required.");
    writeFileSync("target.md", "Node 24 is required.");
    writeFileSync("manifest.json", JSON.stringify({
      schema: "jev-lint-documents-manifest-1",
      files: { a: { path: "source.md", role: "reference" }, b: { path: "target.md", role: "document" } },
      comparisons: [{ id: "runtime", topic: "Node", mode: "semantic", reference: { source: "a" }, target: { source: "b" } }],
    }));
    let sent = 0;
    globalThis.fetch = async () => { sent++; return new Response(null, { status: 403 }); };
    const result = await cli(["docs", "--document-manifest", "manifest.json", "--model", cloudModel, "--yes", "--json"]);
    assert.equal(result.value.snapshotChanged, true);
    assert.equal(sent, 0);
  });
});

await testAsync("cmd-model: Google Cloud rejects unsupported routes before loading credentials", async () => {
  await project(async requests => {
    stubGcloud("exit 1");
    for (const flags of [["--model", "google-cloud:gemini-decision-1"], ["--model", cloudModel, "--base-url", "https://example.com"]]) {
      assert.equal((await cli([...cloudArgs, ...flags])).code, 2);
    }
    for (const project of ["", "../wrong", "evil.example?x"]) {
      process.env.JEV_LINT_GOOGLE_CLOUD_PROJECT = project;
      assert.equal((await cli([...cloudArgs, "--model", cloudModel])).code, 2);
    }
    assert.equal(existsSync("calls"), false);
    assert.deepEqual(requests, []);
  });
});

await testAsync("cmd-model: Google Cloud reports unavailable ADC without exposing gcloud output or borrowing API keys", async () => {
  await project(async () => {
    stubGcloud('echo "$JEV_TEST_GOOGLE_KEY" >&2\nexit 1');
    const secret = randomUUID();
    process.env.JEV_TEST_GOOGLE_KEY = secret;
    process.env.GEMINI_API_KEY = randomUUID();
    writeFileSync(".jev-lint.yaml", "model: google:gemini-decision-2\napiKeyEnv: JEV_TEST_GOOGLE_KEY\n");
    let sent = 0;
    globalThis.fetch = async () => { sent++; return new Response(null, { status: 401 }); };
    const result = await cli([...cloudArgs, "--model", cloudModel]);
    assert.equal(result.code, 3);
    assert.equal(sent, 0);
    assert.match(JSON.stringify(result), /gcloud auth application-default login/);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.equal(readFileSync("calls", "utf8").trim(), "called");
  });
});

await testAsync("cmd-model: Google Cloud doctor checks local prerequisites without issuing tokens", async () => {
  await project(async () => {
    stubGcloud("exit 1");
    writeFileSync(".jev-lint.yaml", "rules: { typescript/fn-name-promises: on }\n");
    const args = ["doctor", "--model", cloudModel, "--json"];
    const missing = await cli(args);
    assert.equal(missing.code, 3);
    assert.match(JSON.stringify(missing.value), /gcloud auth application-default login/);
    writeFileSync("application_default_credentials.json", "{}");
    const ready = await cli(args);
    assert.equal(ready.code, 0, JSON.stringify(ready.value));
    assert.equal(existsSync("calls"), false);
  });
});

await testAsync("cmd-model: Google Cloud accepts a federated service account token without local ADC", async () => {
  await project(async () => {
    stubGcloud("exit 1");
    const token = randomUUID();
    process.env.JEV_LINT_GOOGLE_ACCESS_TOKEN = token;
    process.env.GEMINI_API_KEY = randomUUID();
    writeFileSync(".jev-lint.yaml", `model: ${cloudModel}\nrules: { typescript/fn-name-promises: on }\n`);
    let sent = 0;
    globalThis.fetch = async (url, init) => {
      sent++;
      const headers = new Headers(init?.headers);
      if (String(url) !== "https://aiplatform.googleapis.com/v1beta1/projects/lint-project/locations/global/decisions"
        || headers.get("authorization") !== `Bearer ${token}` || headers.has("x-goog-api-key")
        || headers.has("x-goog-user-project") || init?.redirect !== "error") return new Response(null, { status: 403 });
      return Response.json({ answers: { q0: { type: "noul", noul: 0.1 } }, usage: { total_input_tokens: 10, total_output_tokens: 0 } });
    };
    assert.equal((await cli(["doctor", "--json"])).code, 0);
    const result = await cli([...cloudArgs, "--record", "answers.json"]);
    assert.equal(result.code, 0);
    assert.equal(sent, 1);
    assert.equal(existsSync("calls"), false);
    assert.ok(!JSON.stringify(result).includes(token));
    assert.ok(!readFileSync("answers.json", "utf8").includes(token));
  });
});

await testAsync("cmd-model: Google Cloud rejects an empty or malformed explicit access token even with ADC available", async () => {
  await project(async () => {
    stubGcloud('echo "$JEV_TEST_GOOGLE_KEY"');
    process.env.JEV_TEST_GOOGLE_KEY = randomUUID();
    writeFileSync("application_default_credentials.json", "{}");
    writeFileSync(".jev-lint.yaml", `model: ${cloudModel}\nrules: { typescript/fn-name-promises: on }\n`);
    let sent = 0;
    globalThis.fetch = async () => { sent++; return new Response(null, { status: 401 }); };
    const secret = randomUUID();
    for (const token of ["", " ", secret + "\ninjected"]) {
      process.env.JEV_LINT_GOOGLE_ACCESS_TOKEN = token;
      assert.equal((await cli(["doctor", "--json"])).code, 3);
      const result = await cli(cloudArgs);
      assert.equal(result.code, 3);
      assert.match(JSON.stringify(result.value), /JEV_LINT_GOOGLE_ACCESS_TOKEN/);
      assert.ok(!JSON.stringify(result).includes(secret));
    }
    assert.equal(sent, 0);
    assert.equal(existsSync("calls"), false);
  });
});

await testAsync("cmd-model: a supplied token's 401 stops pending sends before the response body arrives", async () => {
  await project(async () => {
    stubGcloud("exit 1");
    process.env.JEV_LINT_GOOGLE_ACCESS_TOKEN = randomUUID();
    let sent = 0, cancelled = false;
    const session = requestSession(new Gemini({
      model: "gemini-decision-2", cloudProject: "lint-project",
      beforeSend: async ({ request }) => {
        if (request === 2) await new Promise<void>(resolve => setImmediate(resolve));
      },
      fetch: async () => {
        if (++sent > 1) return cleanBatch();
        return new Response(new ReadableStream({
          start(controller) { setImmediate(() => { if (!cancelled) controller.close(); }); },
          cancel() { cancelled = true; },
        }), { status: 401 });
      },
    }));
    const ask = () => session.askSplitting({}, { q: { type: "noul", instructions: {}, criteria: { true: "yes", false: "no" } } });
    const results = await Promise.allSettled([ask(), ask()]);
    assert.equal(sent, 1);
    assert.ok(cancelled);
    for (const result of results) {
      assert.equal(result.status, "rejected");
      assert.ok(result.reason instanceof JevError && result.reason.status === 401);
    }
    assert.equal(existsSync("calls"), false);
  });
});

await testAsync("cmd-model: Google Cloud authentication failures keep the token private and never retry with ADC", async () => {
  await project(async () => {
    stubGcloud("exit 1");
    const token = randomUUID();
    process.env.JEV_LINT_GOOGLE_ACCESS_TOKEN = token;
    for (const status of [401, 403]) {
      let sent = 0;
      globalThis.fetch = async () => { sent++; return new Response(token, { status }); };
      const result = await cli([...cloudArgs, "--model", cloudModel]);
      assert.equal(sent, 1);
      assert.equal(result.code, 3);
      assert.match(JSON.stringify(result.value), new RegExp(`HTTP ${status}`));
      assert.ok(!JSON.stringify(result).includes(token));
    }
    assert.equal(existsSync("calls"), false);
  });
});

await testAsync("cmd-model: apiKeyEnv cannot send the Google Cloud access token to an API key provider", async () => {
  await project(async () => {
    for (const name of ["TYPESAFE_API_KEY", "TYPESAFEAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY"]) delete process.env[name];
    process.env.JEV_LINT_GOOGLE_ACCESS_TOKEN = randomUUID();
    writeFileSync(".jev-lint.yaml", "apiKeyEnv: JEV_LINT_GOOGLE_ACCESS_TOKEN\n");
    let sent = 0;
    globalThis.fetch = async () => { sent++; return new Response(null, { status: 401 }); };
    for (const model of ["google:gemini-decision-2", "jev-1.14.0", "openrouter:liquid/d1.2-ultra"]) {
      assert.equal((await cli([...cloudArgs, "--model", model])).code, 3);
    }
    assert.equal(sent, 0);
  });
});

await testAsync("cmd-model: Gemini checks honor project credentials, cache reuse and missing verdicts", async () => {
  await project(async requests => {
    process.env.GEMINI_API_KEY = "google-fixture";
    writeFileSync(".jev-lint.yaml", "model: google:gemini-decision-1\napiKeyEnv: GEMINI_API_KEY\n");
    let missing = false;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://generativelanguage.googleapis.com/v1beta/decisions");
      assert.equal(new Headers(init?.headers).get("x-goog-api-key"), "google-fixture");
      const body = JSON.parse(String(init?.body)); requests.push(body.model);
      return Response.json({ answers: missing ? {} : Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.99 }])),
        usage: { total_input_tokens: 100, total_output_tokens: 0 } });
    };
    const args = ["run", "typescript/fn-name-promises", "src", "--cache", "cache", "--json"];
    const result = await cli(args);
    assert.ok(result.value.findings.length > 0);
    assert.equal(result.value.stats.missing, 0);
    assert.equal(process.env.TYPESAFE_API_KEY, "jev-fixture");
    await cli(args);
    assert.equal(requests.length, 1);
    assert.ok(existsSync(modelCachePath(join(process.cwd(), "cache"), "google:gemini-decision-1")!));
    missing = true;
    const incomplete = await cli([...args, "--force"]);
    assert.equal(incomplete.code, 3);
    assert.ok(incomplete.value.stats.missing > 0);
  });
});

await testAsync("cmd-model: Gemini and Jev use only their own credentials after a model override", async () => {
  await project(async () => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.TYPESAFEAI_API_KEY;
    const args = ["run", "typescript/fn-name-promises", "src", "--cache", "none", "--json", "--model"];
    let sent = 0;
    globalThis.fetch = async () => { sent++; return new Response(null, { status: 401 }); };
    for (const [configured, variable, selected, missing] of [
      ["google:gemini-decision-1", "GEMINI_API_KEY", "jev-1.14.0", "TYPESAFE_API_KEY"],
      ["google:gemini-decision-1", "JEV_TEST_GOOGLE_KEY", "jev-1.14.0", "TYPESAFE_API_KEY"],
      ["jev-1.14.0", "TYPESAFE_API_KEY", "google:gemini-decision-1", "GEMINI_API_KEY"],
    ]) {
      writeFileSync(".jev-lint.yaml", `model: ${configured}\napiKeyEnv: ${variable}\n`);
      process.env[variable] = randomUUID();
      delete process.env[missing];
      const result = await cli([...args, selected]);
      assert.equal(result.code, 3);
      assert.equal(sent, 0, `${variable} must stay with ${configured}`);
      assert.match(JSON.stringify(result.value), new RegExp(missing));
    }
  });
});

await testAsync("cmd-model: Gemini custom keys are scoped to a single command, including doctor", async () => {
  await project(async () => {
    delete process.env.GEMINI_API_KEY;
    process.env.JEV_TEST_GOOGLE_KEY = randomUUID();
    writeFileSync(".jev-lint.yaml", "model: google:gemini-decision-1\napiKeyEnv: JEV_TEST_GOOGLE_KEY\nrules: { typescript/fn-name-promises: on }\n");
    const doctor = await cli(["doctor", "--json"]);
    assert.equal(doctor.code, 0, doctor.log);
    const missing = await cli(["run", "typescript/fn-name-promises", "src", "--no-config", "--cache", "none", "--json", "--model", "google:gemini-decision-1"]);
    assert.equal(missing.code, 3);
    assert.match(JSON.stringify(missing.value), /GEMINI_API_KEY/);
  });
});

await testAsync("cmd-model: Gemini selection never borrows keys or automatically selects starter rules", async () => {
  await project(async requests => {
    const args = ["run", "typescript/fn-name-promises", "src", "--no-config", "--model", "google:gemini-decision-1", "--json"];
    const dry = await cli([...args, "--dry-run"]);
    assert.equal(dry.code, 0);
    const missing = await cli(args);
    assert.equal(missing.code, 3);
    assert.match(JSON.stringify(missing.value), /GEMINI_API_KEY/);
    process.env.GEMINI_API_KEY = "google-fixture";
    for (const command of [[], ["introspect"], ["init", "--introspect"]]) {
      const result = await cli([...command, "--no-config", "--model", "google:gemini-decision-1", "--json", "--yes"]);
      assert.equal(result.code, 2);
      assert.match(result.log, /starter selection|configured rules/i);
    }
    assert.deepEqual(requests, []);
  });
});
async function cli(args: string[], confirm?: Confirm) {
  const output: string[] = [], log: string[] = [];
  const code = await main(args, { confirm, out: (text) => output.push(text), log: (text) => log.push(text) });
  return { code, value: output.length ? JSON.parse(output.join("\n")) : null, log: log.join("\n") };
}

await testAsync("cmd-model: edited rules share configured thresholds across run, check and rules", async () => {
  await project(async () => {
    delete process.env.OPENROUTER_API_KEY;
    process.env.GEMINI_API_KEY = "google-fixture";
    const id = "typescript/comment-describes-declaration";
    const directory = join("rules", id);
    mkdirSync(directory, { recursive: true });
    const rule = YAML.parse(readFileSync(join(shippedRulesPath()!, id, "rule.yml"), "utf8"));
    rule.ask = "Does the comment describe its declaration?";
    const file = join(directory, "rule.yml");
    writeFileSync(file, YAML.stringify(rule));
    writeFileSync("src/a.ts", "/** Returns the input. */\nexport function identity(n: number) { return n; }\n");
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body));
      return Response.json({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.8 }])),
        usage: String(url).includes("googleapis") ? { total_input_tokens: 100, total_output_tokens: 0 } : { input_tokens: 100, output_tokens: 0 } });
    };
    for (const model of ["google:gemini-decision-1", "jev-1.14.0"]) {
      for (const key of ["comment-describes-declaration", id]) {
        writeFileSync(".jev-lint.yaml", YAML.stringify({ model, rules: { [key]: { threshold: 0.9 } } }));
        for (const command of [["run", id, "src", "--file", file], ["check", "src", "-R", "rules"]]) {
          const args = [...command, "--cache", "none", "--json"];
          const configured = await cli(args);
          assert.equal(configured.code, 0, `${model}: ${configured.log}`);
          assert.equal(configured.value.findings.length, 0);
          const overridden = await cli([...args, "--threshold", `${id}=0.7`]);
          assert.equal(overridden.code, 1, `${model}: ${overridden.log}`);
          assert.ok(overridden.value.findings.length > 0);
        }
        const listed = await cli(["rules", "-R", "rules", "--json"]);
        assert.equal(listed.code, 0, listed.log);
        assert.equal(listed.value.rules[0].cutoff, 0.9);
      }
    }
  });
});

await testAsync("cmd-model: Gemini calibrated defaults govern checks and explicit thresholds win", async () => {
  await project(async () => {
    process.env.GEMINI_API_KEY = "google-fixture";
    writeFileSync("src/a.ts", "/** Returns the input. */\nexport function identity(n: number) { return n; }\n");
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body));
      return Response.json({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.4 }])),
        usage: String(url).includes("googleapis") ? { total_input_tokens: 100, total_output_tokens: 0 } : { input_tokens: 100, output_tokens: 0 } });
    };
    const args = ["run", "typescript/comment-describes-declaration", "src", "--cache", "none", "--json", "--model", "google:gemini-decision-1"];
    assert.equal((await cli([...args, "--no-config"])).code, 1);
    assert.equal((await cli([...args, "--no-config", "--threshold", "comment-describes-declaration=0.5"])).code, 0);
    assert.equal((await cli([...args, "--no-config", "--threshold", "typescript/comment-describes-declaration=0.5"])).code, 0);
    writeFileSync(".jev-lint.yaml", "model: google:gemini-decision-1\nrules:\n  typescript/comment-describes-declaration: { threshold: 0.63 }\n");
    assert.equal((await cli(args)).code, 0);
    assert.equal((await cli(["check", "src", "--cache", "none", "--json"])).code, 0);
    assert.equal((await cli([...args, "--threshold", "typescript/comment-describes-declaration=0.3"])).code, 1);
    delete process.env.OPENROUTER_API_KEY;
    assert.equal((await cli([...args, "--no-config", "--model", "jev-1.14.0"])).code, 0);
  });
});

await testAsync("cmd-model: Gemini eval records and rule listings use the calibrated defaults", async () => {
  const shipped = shippedRulesPath()!;
  await project(async () => {
    process.env.GEMINI_API_KEY = "google-fixture";
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return Response.json({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.4 }])),
        usage: { total_input_tokens: 100, total_output_tokens: 0 } });
    };
    const dir = "rules/typescript/comment-describes-declaration";
    mkdirSync(dir, { recursive: true });
    for (const path of ["rule.yml", "fixtures", "expect.yml", "baseline.json"]) cpSync(join(shipped, "typescript/comment-describes-declaration", path), join(dir, path), { recursive: true });
    const args = ["--no-config", "--model", "google:gemini-decision-1", "--json"];
    const evaluation = await cli(["eval", dir, "--repeat", "1", ...args]);
    assert.equal(evaluation.value.suites[0].score.rules[0].at, 0.26);
    const record = JSON.parse(readFileSync(join(dir, "last.json"), "utf8"));
    assert.equal(record.rules[0].at, 0.26);
    assert.equal(record.model, "gemini-decision-1");
    const listing = await cli(["rules", "-R", dir, ...args]);
    assert.equal(listing.value.rules[0].cutoff, 0.26);
  });
});

await testAsync("cmd-model: Gemini Decision 2 uses its own cache and the rule's original threshold", async () => {
  await project(async requests => {
    process.env.GEMINI_API_KEY = randomUUID();
    writeFileSync("src/a.ts", "/** Returns the input. */\nexport function identity(n: number) { return n; }\n");
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://generativelanguage.googleapis.com/v1beta/decisions");
      const body = JSON.parse(String(init?.body));
      requests.push(body.model);
      return Response.json({ answers: { q0: { type: "noul", noul: 0.4 } },
        usage: { total_input_tokens: 100, total_output_tokens: 0 } });
    };
    const args = ["run", "typescript/comment-describes-declaration", "src", "--cache", "cache", "--json", "--model"];
    assert.equal((await cli([...args, "google:gemini-decision-1"])).code, 1);
    const second = await cli([...args, "google:gemini-decision-2", "--record", "record.json"]);
    assert.equal(second.code, 0, second.log);
    assert.equal(JSON.parse(readFileSync("record.json", "utf8")).model, "gemini-decision-2");
    assert.equal((await cli([...args, "google:gemini-decision-2"])).code, 0);
    assert.deepEqual(requests, ["gemini-decision-1", "gemini-decision-2"]);
  });
});

for (const provider of [
  { name: "Google", Client: Gemini, conflicting: "jev-1.14.0", at: 0.26, decision: "flag", code: 0 },
  { name: "Jev", Client: Jev, conflicting: "google:gemini-decision-1", at: 0.63, decision: "pass", code: 1 },
]) await testAsync(`cmd-model: injected ${provider.name} eval uses one threshold for records and reports`, async () => {
  await project(async () => {
    const id = "typescript/comment-describes-declaration", dir = join("rules", id);
    mkdirSync(join(dir, "fixtures"), { recursive: true });
    cpSync(join(shippedRulesPath()!, id, "rule.yml"), join(dir, "rule.yml"));
    writeFileSync(join(dir, "fixtures/a.ts"), "/** Returns zero. */\nexport function getZero() { return 1; }\n");
    writeFileSync(join(dir, "expect.yml"), "fixtures/a.ts:\n  - { line: 2, label: bad }\n");
    const client = new provider.Client({ apiKey: "fixture", fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return Response.json({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.4 }])),
        usage: provider.name === "Google" ? { total_input_tokens: 100, total_output_tokens: 0 } : { input_tokens: 100, output_tokens: 0 } });
    } });
    for (const source of ["default", "environment", "option"]) {
      if (source === "environment") process.env.JEV_LINT_MODEL = provider.conflicting;
      else delete process.env.JEV_LINT_MODEL;
      const modelFlags = source === "option" ? ["--model", provider.conflicting] : [];
      for (const cutoff of [
        { flags: [], at: provider.at, decision: provider.decision, code: provider.code },
        { flags: ["--threshold", `${id}=0.9`], at: 0.9, decision: "pass", code: 1 },
      ]) {
        let output = "";
        const code = await main(["eval", dir, "--no-config", "--repeat", "1", "--json", ...modelFlags, ...cutoff.flags],
          { client, out: text => { output += text; }, log: () => {} });
        const report = JSON.parse(output).suites[0];
        const record = JSON.parse(readFileSync(join(dir, "last.json"), "utf8"));
        assert.equal(report.unanswered, 0);
        assert.equal(record.rules[0].at, cutoff.at);
        assert.equal(report.score.rules[0].at, cutoff.at, `${provider.name}: ${source}`);
        assert.deepEqual(report.score.cases.map((c: { decision: string }) => c.decision), [cutoff.decision]);
        assert.equal(code, cutoff.code);
      }
    }
  });
});

await testAsync("cmd-model: switching native models never reuses another model's or Jev's verdict cache", async () => {
  await project(async (requests) => {
    const args = ["run", "typescript/fn-name-promises", "src", "--no-config", "--cache", "cache", "--json"];
    const a = "openrouter:liquid/d1.2", b = "openrouter:liquid/d1.2-ultra";
    assert.equal((await cli([...args, "--model", a])).code, 0);
    assert.equal(requests.length, 1); assert.ok(existsSync(modelCachePath(join(process.cwd(), "cache"), a)!));
    const cached = await cli([...args, "--model", a]); assert.equal(cached.code, 0); assert.equal(requests.length, 1);
    assert.equal((await cli([...args, "--model", b])).code, 0); assert.equal(requests.length, 2);
    assert.equal((await cli(args, async () => "approved")).code, 0);
    assert.ok(existsSync(modelCachePath(join(process.cwd(), "cache"), "openrouter:typesafe/jev-1.14")!));
    assert.equal((await cli([...args, "--model", "openrouter:typesafe/jev-1.14"])).code, 0);
    delete process.env.OPENROUTER_API_KEY;
    assert.equal((await cli(args)).code, 0); assert.ok(existsSync("cache"));
    assert.deepEqual(requests, ["liquid/d1.2", "liquid/d1.2-ultra", "typesafe/jev-1.14", "jev-1.14.0"]);
  });
});

await testAsync("cmd-model: native dry-run pricing is model-specific and makes no requests", async () => {
  await project(async (requests) => {
    const args = ["run", "typescript/fn-name-promises", "src", "--no-config", "--dry-run", "--json"];
    const free = await cli([...args, "--model", "openrouter:perplexity/pplx-decider-v1.3:free"]);
    assert.equal(free.code, 0); assert.equal(free.value.usd, 0);
    assert.ok(free.value.byRule.every((row: { usd: number }) => row.usd === 0));
    const paid = await cli([...args, "--model", "openrouter:baseten/mammoth-1"]);
    assert.equal(paid.code, 0); assert.equal(paid.value.usd, paid.value.tokens / 1_000_000 * 0.1);
    assert.equal(requests.length, 0);
  });
});

await testAsync("cmd-model: automatic startup uses the OpenRouter key for Jev selection and alternate-model checks", async () => {
  await project(async (requests) => {
    delete process.env.TYPESAFE_API_KEY; delete process.env.TYPESAFEAI_API_KEY;
    for (const source of ["CLI", "environment"]) {
      requests.length = 0;
      if (source === "environment") process.env.JEV_LINT_MODEL = "openrouter:liquid/d1.2";
      const args = ["--no-config", "--cache", "none", "--json", ...(source === "CLI" ? ["--model", "openrouter:liquid/d1.2"] : [])];
      const result = await cli(args, async (message) => {
        assert.match(message, /openrouter.*liquid\/d1\.2/); assert.equal(requests.length, 0); return "approved";
      });
      assert.equal(result.code, 0, result.log);
      assert.deepEqual(requests, ["typesafe/jev-1.14", "liquid/d1.2"]);
      assert.equal(result.value.introspection.usage.requests + result.value.check.spent.calls, requests.length);
      assert.equal(result.value.introspection.model, "typesafe/jev-1.14");
      assert.equal(result.value.check.spent.usd, 0.0001);
    }
  });
});

for (const source of ["CLI", "environment"]) {
  await testAsync(`cmd-model: standalone introspection rejects unsupported ${source} models before sending requests`, async () => {
    await project(async requests => {
      const configurations = [
        { name: "absent", text: null, flags: [] },
        { name: "ignored", text: "model: openrouter:typesafe/jev-1.14\n", flags: ["--no-config"] },
        { name: "project defaults", text: "cache: none\n", flags: [] },
        { name: "credential hint", text: "apiKeyEnv: OPENROUTER_API_KEY\n", flags: [] },
        { name: "invalid", text: "model: [invalid]\n", flags: [] },
      ];
      for (const model of ["openrouter:liquid/d1.2", "openrouter:perplexity/pplx-decider-v1.3:free"]) {
        if (source === "environment") process.env.JEV_LINT_MODEL = model;
        for (const config of configurations) {
          rmSync(".jev-lint.yaml", { force: true });
          if (config.text !== null) writeFileSync(".jev-lint.yaml", config.text);
          for (const command of [["introspect"], ["init", "--introspect", "--output", "proposal.yml"]]) {
            const args = [...command, "--json", ...config.flags, ...(source === "CLI" ? ["--model", model] : [])];
            const result = await cli(args);
            const label = `${source}, ${model}, ${config.name}, ${command.join(" ")}`;
            assert.deepEqual(requests, [], label);
            assert.equal(result.code, 2, `${label}: ${result.log}`);
            assert.match(result.log, /experimental OpenRouter models.*starter selection remains on Jev/);
            assert.ok(!existsSync("proposal.yml"), label);
          }
        }
      }
    });
  });
}

await testAsync("cmd-model: project model selection retains its starter fallback over the environment", async () => {
  await project(async requests => {
    process.env.JEV_LINT_MODEL = "openrouter:perplexity/pplx-decider-v1.3:free";
    writeFileSync(".jev-lint.yaml", "model: openrouter:liquid/d1.2\n");
    const result = await cli(["introspect", "--json"]);
    assert.equal(result.code, 0, result.log);
    assert.deepEqual(requests, ["typesafe/jev-1.14"]);
    assert.equal(result.value.model, "typesafe/jev-1.14");
  });
});

await testAsync("cmd-model: missing native credentials and unknown models never fall back to Jev", async () => {
  await project(async (requests) => {
    delete process.env.OPENROUTER_API_KEY;
    const missing = await cli(["--no-config", "--json", "--model", "openrouter:liquid/d1.2"]);
    assert.equal(missing.code, 3); assert.match(missing.log, /OPENROUTER_API_KEY/); assert.equal(requests.length, 0);
    const unknown = await cli(["check", "src", "--no-config", "--json", "--model", "openrouter:unknown"]);
    assert.equal(unknown.code, 2); assert.equal(requests.length, 0);
    const endpoint = await cli(["check", "src", "--no-config", "--json", "--model", "openrouter:liquid/d1.2", "--base-url", "https://example.com"]);
    assert.equal(endpoint.code, 2); assert.equal(requests.length, 0);
    const selection = await cli(["introspect", "--json", "--model", "openrouter:liquid/d1.2"]);
    assert.equal(selection.code, 2); assert.equal(requests.length, 0);
  });
});

await testAsync("cmd-model: introspect and default checking accept just the OpenRouter key", async () => {
  await project(async (requests) => {
    delete process.env.TYPESAFE_API_KEY; delete process.env.TYPESAFEAI_API_KEY;
    const result = await cli(["introspect", "--json"], async () => "approved");
    assert.equal(result.code, 0, result.log);
    assert.equal(result.value.model, "typesafe/jev-1.14");
    const check = await cli(["run", "typescript/fn-name-promises", "src", "--no-config", "--model", "jev-1.14.0", "--cache", "none", "--json"], async () => "approved");
    assert.equal(check.code, 0, check.log);
    assert.deepEqual(requests, ["typesafe/jev-1.14", "typesafe/jev-1.14"]);
  });
});

await testAsync("cmd-model: ambient OpenRouter needs consent for each run, even with --yes or a TypeSafe key", async () => {
  await project(async (requests) => {
    const args = ["run", "typescript/fn-name-promises", "src", "--cache", "none", "--json", "--yes"];
    let prompts = 0;
    const approve: Confirm = async (message) => {
      prompts++;
      assert.match(message, /OPENROUTER_API_KEY/);
      assert.match(message, /typesafe\/jev-1\.14/);
      assert.ok(!message.includes("native-fixture"));
      assert.equal(requests.length, 0);
      return "approved";
    };
    const blocked = await cli(args, async () => "unavailable");
    assert.equal(blocked.code, 2);
    assert.match(blocked.log, /--model openrouter:typesafe\/jev-1\.14/);
    writeFileSync(".jev-lint.yaml", "files: [src]\n");
    const declined = await cli(args, async () => "declined");
    assert.equal(declined.value.status, "cancelled");
    assert.equal(requests.length, 0);
    assert.equal((await cli(args, approve)).code, 0);
    assert.equal(prompts, 1);
    assert.deepEqual(requests, ["typesafe/jev-1.14"]);
  });
});

await testAsync("cmd-model: explicit project or environment model and offline plans need no provider prompt", async () => {
  await project(async (requests) => {
    const args = ["run", "typescript/fn-name-promises", "src", "--cache", "none", "--json"];
    const unexpected: Confirm = async () => { throw new Error("unexpected confirmation"); };
    assert.equal((await cli([...args, "--dry-run"], unexpected)).code, 0);
    assert.deepEqual(requests, []);
    writeFileSync(".jev-lint.yaml", "model: openrouter:typesafe/jev-1.14\n");
    assert.equal((await cli(args, unexpected)).code, 0);
    process.env.JEV_LINT_MODEL = "openrouter:typesafe/jev-1.14";
    assert.equal((await cli([...args, "--no-config"], unexpected)).code, 0);
    assert.deepEqual(requests, ["typesafe/jev-1.14", "typesafe/jev-1.14"]);
  });
});

await testAsync("cmd-model: automatic startup covers implicit OpenRouter consent for both phases once", async () => {
  await project(async (requests) => {
    const args = ["--no-config", "--cache", "none", "--json", "--yes"];
    const declined = await cli(args, async () => "declined");
    assert.equal(declined.value.status, "cancelled");
    assert.deepEqual(requests, []);
    let prompts = 0;
    const approved = await cli(args, async (message) => {
      prompts++;
      assert.match(message, /OPENROUTER_API_KEY/);
      assert.equal(requests.length, 0);
      return "approved";
    });
    assert.equal(approved.code, 0, approved.log);
    assert.equal(prompts, 1);
    assert.deepEqual(requests, ["typesafe/jev-1.14", "typesafe/jev-1.14"]);
  });
});

await testAsync("cmd-model: standalone introspection honors project OpenRouter selection, and init treats --config as output", async () => {
  await project(async (requests) => {
    writeFileSync(".jev-lint.yaml", "model: openrouter:typesafe/jev-1.14\n");
    const explicit = await cli(["introspect", "src", "--json"], async () => "declined");
    assert.equal(explicit.code, 0, explicit.log);
    assert.equal(requests.length, 1);
    const blocked = await cli(["introspect", "src", "--json", "--no-config"], async () => "unavailable");
    assert.equal(blocked.value.status, "confirmation-required");
    rmSync(".jev-lint.yaml");
    const init = await cli(["init", "--introspect", "--config", "proposal.yml", "--json"], async () => "declined");
    assert.equal(init.value.status, "cancelled");
    assert.ok(!existsSync("proposal.yml"));
    assert.equal(requests.length, 1);
  });
});

await testAsync("cmd-model: unattended document review and calibration cannot send project data on key detection", async () => {
  await project(async (requests) => {
    writeFileSync("guide.md", "Use Node 24.");
    writeFileSync("reference.md", "Use Node 24.");
    writeFileSync("manifest.json", JSON.stringify({
      schema: "jev-lint-documents-manifest-1",
      files: { guide: { path: "guide.md", role: "document" }, reference: { path: "reference.md", role: "reference" } },
      comparisons: [{ id: "runtime", topic: "Node version", mode: "semantic", reference: { source: "reference" }, target: { source: "guide" } }],
    }));
    writeFileSync(".jev-lint.yaml", "files: [src]\nrules: {typescript/fn-name-promises: on}\n");
    for (const args of [["docs", "--document-manifest", "manifest.json"], ["calibrate"], ["gaps"]]) {
      const result = await cli([...args, "--yes", "--record", "result.json", "--json"], async () => "unavailable");
      assert.equal(result.value?.status, "confirmation-required", result.log);
      assert.equal(result.code, 2);
      assert.deepEqual(requests, []);
      assert.ok(!existsSync("result.json"));
    }
  });
});

await testAsync("cmd-model: naming OPENROUTER_API_KEY in config explicitly selects its provider", async () => {
  await project(async (requests) => {
    writeFileSync(".jev-lint.yaml", "apiKeyEnv: OPENROUTER_API_KEY\n");
    const args = ["run", "typescript/fn-name-promises", "src", "--cache", "none", "--json"];
    const explicit = await cli(args, async () => "unavailable");
    assert.equal(explicit.code, 0, explicit.log);
    assert.deepEqual(requests, ["typesafe/jev-1.14"]);
    assert.equal(process.env.TYPESAFE_API_KEY, "jev-fixture");
    const ignored = await cli([...args, "--no-config"], async () => "unavailable");
    assert.equal(ignored.code, 2);
    assert.equal(requests.length, 1);
  });
});

await testAsync("cmd-model: free onboarding one-liner selects and issues rules without paid requests", async () => {
  await project(async requests => {
    delete process.env.TYPESAFE_API_KEY;
    const result = await cli(["--model", "openrouter:perplexity/pplx-decider-v1.3:free", "--json"], async () => "approved");
    assert.equal(result.code, 0, result.log);
    assert.match(result.value.starterConfig, /fn-name-promises/);
    assert.deepEqual(requests, ["perplexity/pplx-decider-v1.3:free", "perplexity/pplx-decider-v1.3:free"]);
  });
});

await testAsync("cmd-model: ambient OpenRouter alone suggests a free trial without making a paid request", async () => {
  await project(async requests => {
    delete process.env.TYPESAFE_API_KEY; delete process.env.TYPESAFEAI_API_KEY;
    const result = await cli(["--yes", "--json"], async () => { throw new Error("unexpected prompt"); });
    assert.equal(result.code, 3);
    assert.equal(result.value.status, "setup-required");
    assert.match(result.value.freeCommand, /pplx-decider-v1\.3:free$/);
    assert.match(result.log, /strongly recommend Jev with TYPESAFE_API_KEY/);
    assert.deepEqual(requests, []);
  });
});
