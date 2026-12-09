import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configBoundaryViolations } from "../tools/config-boundaries.ts";
import { test } from "./harness.ts";

test("config-boundaries: commands cannot bypass configuration resolution", () => {
  const snippets = [
    'import { loadConfig as read } from "../config.ts";',
    'import { resolveModelSelection as select } from "../config.ts";',
    'import { bindApiKeyEnv as bind } from "../config.ts";',
    'import { createModelClient as create } from "../model.ts";',
    'import { Jev as Client } from "../jev.ts"; const client = new Client();',
    'import * as provider from "../gemini.ts"; const client = new provider.Gemini();',
    'import * as config from "../config.ts";',
    'export { resolveModel } from "../config.ts";',
    'const config = await import("../config.ts");',
    'const model = process.env.JEV_LINT_MODEL;',
    'const environment = process["env"];',
    'const { env: environment } = process;',
    'import { env } from "node:process";',
    'opts.model ??= "jev-1.14.0";',
    'const alias = opts; alias["at"]["rule"] = 0.1;',
    'Object.assign(opts, { model: "jev-1.14.0" });',
    'const changed = { ...opts, model: "jev-1.14.0" };',
    'const changed = { ...opts, ["ruleSettings"]: {} };',
  ];
  for (const code of snippets) {
    const violations = configBoundaryViolations("src/cli/cmd-example.ts", code);
    assert.ok(violations.length > 0, code);
    assert.ok(violations.every(v => v.line > 0 && v.column > 0 && v.message.length > 0));
  }
});

test("config-boundaries: commands may forward settings and use unrelated environment flags", () => {
  for (const code of [
    'import type { Config } from "../config.ts";',
    'import { type RuleSetting, CONFIG_NAMES } from "../config.ts";',
    'const client = createModelClient({ model: opts.model });',
    'import { Jev } from "../jev.ts"; const direct = client instanceof Jev;',
    'const next = { ...opts, paths: ["src"] };',
    'const text = "process.env.JEV_LINT_MODEL";',
    'const color = process.env.NO_COLOR;',
    'Object.assign(opts.paths, { 0: "src" });',
    'Object.defineProperty(opts.paths, "0", { value: "src" });',
    'Object.assign(opts, { paths: ["src"] });',
    'Object.defineProperty(opts, "paths", { value: ["src"] });',
  ]) assert.deepEqual(configBoundaryViolations("src/cli/main.ts", code), [], code);
  for (const path of ["src/cli/context.ts", "src/cli/args.ts"])
    assert.deepEqual(configBoundaryViolations(path, 'opts.model = "jev-1.14.0";'), []);
  assert.deepEqual(configBoundaryViolations("src/cli/context.ts", 'import { loadConfig } from "../config.ts"; const value = process.env.JEV_LINT_CACHE;'), []);
});

test("config-boundaries: object helpers cannot mutate nested protected settings", () => {
  for (const target of ['opts.at', 'opts["at"]', 'opts.ruleSettings.rule', 'opts["ruleSettings"]["typescript/fn-name-promises"]']) {
    for (const code of [
      `Object.assign(${target}, { "typescript/fn-name-promises": 0.1 });`,
      `Object.defineProperty(${target}, "severity", { value: "off" });`,
    ]) {
      assert.ok(configBoundaryViolations("src/cli/cmd-example.ts", code).length > 0, code);
      assert.deepEqual(configBoundaryViolations("src/cli/context.ts", code), [], code);
    }
  }
});

test("config-boundaries: the lint command fails on a new bypass and passes after removal", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-config-boundaries-"));
  try {
    mkdirSync(join(dir, "src/cli"), { recursive: true });
    const path = join(dir, "src/cli/cmd-example.ts");
    const run = () => spawnSync(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../tools/config-boundaries.ts", import.meta.url))], { cwd: dir, encoding: "utf8" });
    writeFileSync(path, 'const model = process.env.JEV_LINT_MODEL;\n');
    const blocked = run();
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /src\/cli\/cmd-example.ts:1:\d+:/);
    writeFileSync(path, 'const model = opts.model;\n');
    assert.equal(run().status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
