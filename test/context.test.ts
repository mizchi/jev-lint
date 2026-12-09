import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cache, DEFAULT_CACHE_PATH } from "../src/cache.ts";
import { parseArgs } from "../src/cli/args.ts";
import { resolveContext, standaloneModel } from "../src/cli/context.ts";
import { test } from "./harness.ts";

test("context: normal and standalone commands share model precedence", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-model-context-")));
  const previous = process.env.JEV_LINT_MODEL;
  const config = join(dir, ".jev-lint.yaml");
  const scenarios = [
    { file: "jev-1.14.0", env: undefined, flag: undefined, expected: "jev-1.14.0" },
    { file: "google:gemini-decision-1", env: "jev-1.13.0", flag: "jev-1.14.0", expected: "jev-1.14.0" },
    { file: "jev-1.14.0", env: "google:gemini-decision-1", flag: undefined, expected: "jev-1.14.0" },
    { file: undefined, env: "jev-1.14.0", flag: undefined, expected: "jev-1.14.0" },
    { file: undefined, env: undefined, flag: undefined, expected: "google:gemini-decision-1" },
  ];
  try {
    for (const scenario of scenarios) {
      if (scenario.env === undefined) delete process.env.JEV_LINT_MODEL;
      else process.env.JEV_LINT_MODEL = scenario.env;
      writeFileSync(config, `apiKeyEnv: GEMINI_API_KEY\n${scenario.file ? `model: ${scenario.file}\n` : ""}`);
      const args = ["--config", config, "--cache", "none", ...(scenario.flag ? ["--model", scenario.flag] : [])];
      const opts = parseArgs(args, { color: false });
      assert.ok(resolveContext(opts, args, () => {}));
      assert.equal(opts.model, scenario.expected, JSON.stringify(scenario));
      assert.equal(standaloneModel(parseArgs(args, { color: false }), dir), scenario.expected, JSON.stringify(scenario));
    }
  } finally {
    if (previous === undefined) delete process.env.JEV_LINT_MODEL; else process.env.JEV_LINT_MODEL = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("context: resolved model and rule settings cannot be overwritten", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-frozen-context-")));
  try {
    const config = join(dir, ".jev-lint.yaml");
    writeFileSync(config, "model: google:gemini-decision-1\nrules: { typescript/fn-name-promises: { threshold: 0.9 } }\n");
    const args = ["--config", config, "--cache", "none", "--threshold", "typescript/fn-name-promises=0.8"];
    const opts = parseArgs(args, { color: false });
    const context = resolveContext(opts, args, () => {});
    assert.ok(context);
    assert.throws(() => Object.assign(opts, { model: "jev-1.14.0" }), TypeError);
    assert.throws(() => Object.assign(opts, { ruleSettings: {} }), TypeError);
    assert.throws(() => Object.assign(opts.ruleSettings!["typescript/fn-name-promises"], { at: 0.1 }), TypeError);
    assert.throws(() => Object.assign(opts.at, { "typescript/fn-name-promises": 0.1 }), TypeError);
    context.config.rules!["typescript/fn-name-promises"].at = 0.2;
    assert.equal(opts.ruleSettings!["typescript/fn-name-promises"].at, 0.9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const cases: Array<{ name: string; env?: string; config?: string; flags?: string[]; expected: string | null }> = [
  { name: "default", expected: DEFAULT_CACHE_PATH },
  { name: "config", config: "configured", expected: "configured" },
  { name: "environment overrides config", env: "backend", config: "configured", expected: "backend" },
  { name: "environment enables a disabled config", env: "backend", config: "none", expected: "backend" },
  { name: "environment disables persistence", env: "none", config: "configured", expected: null },
  { name: "empty environment falls back to config", env: "", config: "configured", expected: "configured" },
  { name: "empty environment falls back to default", env: "", expected: DEFAULT_CACHE_PATH },
  { name: "long flag overrides environment", env: "backend", flags: ["--cache", "flag"], expected: "flag" },
  { name: "short flag overrides environment", env: "backend", flags: ["-c", "flag"], expected: "flag" },
  { name: "flag disables persistence", env: "backend", flags: ["--cache", "none"], expected: null },
  { name: "explicit default overrides environment", env: "backend", flags: ["--cache", DEFAULT_CACHE_PATH], expected: DEFAULT_CACHE_PATH },
];

for (const scenario of cases) {
  test(`context: cache path ${scenario.name}`, () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-context-")));
    const before = process.env.JEV_LINT_CACHE;
    try {
      if (scenario.env === undefined) delete process.env.JEV_LINT_CACHE;
      else process.env.JEV_LINT_CACHE = scenario.env;
      const config = join(dir, ".jev-lint.yaml");
      writeFileSync(config, scenario.config ? `cache: ${scenario.config}\n` : "{}\n");
      const args = ["--config", config, ...(scenario.flags ?? [])];
      const context = resolveContext(parseArgs(args, { color: false }), args, () => {});
      assert.ok(context);
      assert.equal(context.cachePath, scenario.expected === null ? null : join(dir, scenario.expected));
    } finally {
      if (before === undefined) delete process.env.JEV_LINT_CACHE;
      else process.env.JEV_LINT_CACHE = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("context: environment cache paths work without a config and preserve absolute paths", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-context-")));
  const before = process.env.JEV_LINT_CACHE;
  const cwd = process.cwd();
  try {
    mkdirSync(join(dir, "nested"));
    process.chdir(join(dir, "nested"));
    for (const path of ["relative", join(dir, "absolute")]) {
      process.env.JEV_LINT_CACHE = path;
      const args = ["--no-config"];
      const context = resolveContext(parseArgs(args, { color: false }), args, () => {});
      assert.ok(context);
      assert.equal(context.cachePath, path === "relative" ? join(dir, "nested", path) : path);
    }
  } finally {
    process.chdir(cwd);
    if (before === undefined) delete process.env.JEV_LINT_CACHE;
    else process.env.JEV_LINT_CACHE = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("context: a 0.9 cache file is migrated into the ledger once, and a .json cache setting is read as its directory", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-context-")));
  const before = process.env.JEV_LINT_CACHE;
  try {
    delete process.env.JEV_LINT_CACHE;
    mkdirSync(join(dir, ".jev-lint"));
    const legacy = join(dir, ".jev-lint", "baseline.json");
    writeFileSync(legacy, JSON.stringify({ schema: "jev-lint-cache-4", entries: { aaaaaaaaaaaaaaaaaaaaaaaa: { value: 1, kind: "noul" } } }));
    const config = join(dir, ".jev-lint.yaml");
    writeFileSync(config, "{}\n");
    const logs: string[] = [];
    const args = ["--config", config];
    const context = resolveContext(parseArgs(args, { color: false }), args, (s) => logs.push(s));
    assert.ok(context);
    assert.equal(context.cachePath, join(dir, ".jev-lint", "verdicts"));
    assert.ok(!existsSync(legacy), "the legacy file is gone once its verdicts read back");
    assert.match(logs.join("\n"), /migrated 1 verdict\(s\).*removed in 0\.13\.0/);
    assert.deepEqual(Cache.load(context.cachePath!).get("aaaaaaaaaaaaaaaaaaaaaaaa", "noul"), { value: 1, confidence: null, kind: "noul" });
    logs.length = 0;
    assert.ok(resolveContext(parseArgs(args, { color: false }), args, (s) => logs.push(s)));
    assert.equal(logs.filter((l) => /migrated/.test(l)).length, 0, "a second run migrates nothing");

    writeFileSync(config, "cache: .jev-lint/baseline.json\n");
    const configured = resolveContext(parseArgs(args, { color: false }), args, (s) => logs.push(s));
    assert.equal(configured?.cachePath, join(dir, ".jev-lint", "verdicts"));
    assert.match(logs.join("\n"), /names a 0\.9 single-file cache/);
  } finally {
    if (before === undefined) delete process.env.JEV_LINT_CACHE;
    else process.env.JEV_LINT_CACHE = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
