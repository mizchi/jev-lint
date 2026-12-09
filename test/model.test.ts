import { strict as assert } from "node:assert";
import { createModelClient, modelSpec, modelCachePath, modelRules } from "../src/model.ts";
import { readFileSync } from "node:fs";
import { discoverEvals, loadSuite, scoreEval } from "../src/evals.ts";
import { ruleTextHash } from "../src/rules.ts";
import { OpenRouter } from "../src/openrouter.ts";
import { test } from "./harness.ts";

test("model: Google defaults reproduce training-only calibration and preserve custom rules", () => {
  const data = JSON.parse(readFileSync(new URL("../experiments/models/2026-12-google-decisions/calibration.json", import.meta.url), "utf8"));
  for (const evaluation of data.evaluations) {
    const suite = discoverEvals([`rules/${evaluation.suite}`])[0];
    const { rules, labels } = loadSuite(suite);
    assert.equal(ruleTextHash(rules[0]), evaluation.draft);
    const cases = evaluation.cases as { file: string; line: number; split: string; values: number[] }[];
    const passes = [0, 1, 2].map(i => cases.filter(c => c.split === "train").map(c => ({ rule: rules[0].id, file: c.file, line: c.line, value: c.values[i] })));
    const calibrated = modelRules(rules, data.model);
    assert.equal(calibrated[0].at, scoreEval(passes, labels, rules).rules[0].fitted);
    assert.equal(modelRules(rules, "jev-1.14.0"), rules);
    for (const changed of [{ ...rules[0], ask: "A different question." }, { ...rules[0], at: 0.9 }, { ...rules[0], languageDir: "javascript" }]) {
      assert.equal(modelRules([changed], data.model)[0], changed);
    }
  }
});

test("model: an explicit native prefix selects OpenRouter while the Jev default is preserved", () => {
  const selected = "openrouter:perplexity/pplx-decider-v1.3:free";
  assert.equal(modelSpec(selected).provider, "openrouter");
  assert.equal(modelSpec(selected).model, "perplexity/pplx-decider-v1.3:free");
  assert.equal(modelSpec(selected).inputUsdPerMillion, 0);
  assert.ok(createModelClient({ model: selected, apiKey: "fixture" }) instanceof OpenRouter);
  assert.equal(modelSpec("jev-1.14.0").provider, "jev");
});

test("model: native caches cannot read Jev verdicts or another model's cache", () => {
  const a = modelCachePath("cache.json", "openrouter:liquid/d1.2-ultra");
  assert.notEqual(a, "cache.json");
  assert.notEqual(a, modelCachePath("cache.json", "openrouter:perplexity/pplx-decider-v1.3:free"));
  assert.equal(modelCachePath("cache.json", "jev-1.14.0"), "cache.json");
  assert.equal(modelCachePath(null, "openrouter:liquid/d1.2-ultra"), null);
});

test("model: invalid native IDs and endpoint overrides fail before requests", () => {
  assert.throws(() => modelSpec("openrouter:unknown/model"), /unknown.*model/i);
  assert.throws(() => createModelClient({ model: "openrouter:liquid/d1.2-ultra", baseUrl: "https://example.com", apiKey: "fixture" }), /base.url|endpoint/i);
});

test("model: ambient router settings cannot redirect an explicitly supplied direct API key", () => {
  const previous = process.env.JEV_LINT_MODEL, routerKey = process.env.OPENROUTER_API_KEY;
  try {
    process.env.JEV_LINT_MODEL = "openrouter:typesafe/jev-1.14";
    process.env.OPENROUTER_API_KEY = "router-fixture";
    assert.ok(!(createModelClient({ apiKey: "direct-fixture" }) instanceof OpenRouter));
    assert.ok(createModelClient({ model: "openrouter:typesafe/jev-1.14", apiKey: "router-fixture" }) instanceof OpenRouter);
  } finally {
    if (previous === undefined) delete process.env.JEV_LINT_MODEL; else process.env.JEV_LINT_MODEL = previous;
    if (routerKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = routerKey;
  }
});
