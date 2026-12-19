import { createHash } from "node:crypto";
import { extname } from "node:path";
import { Jev, API_KEY_VARS, API_KEY_SETUP, DEFAULT_MODEL, USD_PER_MTOK, fromEnv, type JevOptions, type AskClient } from "./jev.ts";
import { OpenRouter, OPENROUTER_MODELS, OPENROUTER_JEV, OPENROUTER_ENDPOINT, OPENROUTER_KEY_SETUP, type OpenRouterModel } from "./openrouter.ts";
import { Gemini, GEMINI_ENDPOINT, GEMINI_USD_PER_MTOK, GEMINI_KEY_SETUP, isGeminiModel, type GeminiModel } from "./gemini.ts";
import { CLOUD_MODEL, CLOUD_SETUP, cloudCredentialsAvailable, cloudEndpoint, cloudModelIdentity, cloudProject, isCloudModel } from "./google-cloud.ts";
import { applyRuleSettings, ruleTextHash } from "./rules.ts";
import { resolveModel, type RuleSetting } from "./config.ts";
import type { Rule } from "./types.ts";

// Fit on the training split in experiments/models/2026-12-google-decisions/calibration.json.
const DECISION_1_THRESHOLDS: Record<string, { draft: string; original: number; fitted: number }> = {
  "typescript/fn-name-promises": { draft: "8315f73bf167", original: 0.55, fitted: 0.55 },
  "typescript/comment-describes-declaration": { draft: "8e0e32a4415a", original: 0.63, fitted: 0.26 },
};

export function modelRules(rules: Rule[], model: string | null, settings: Readonly<Record<string, Readonly<Partial<RuleSetting>>>> = {}): Rule[] {
  const calibrated = resolveModel(model) !== "google:gemini-decision-1" ? rules : rules.map(rule => {
    const key = `${rule.languageDir}/${rule.id}`;
    const calibration = DECISION_1_THRESHOLDS[key];
    if (!calibration || rule.at !== calibration.original || ruleTextHash(rule) !== calibration.draft) return rule;
    return { ...rule, at: calibration.fitted };
  });
  return Object.keys(settings).length ? applyRuleSettings(calibrated, settings, { select: false }).rules : calibrated;
}

export type ModelSpec = {
  implicitOpenRouter: boolean;
  inputUsdPerMillion: number;
  keyAvailable: boolean;
  setup: string;
} & (
  | { provider: "jev"; model: string }
  | { provider: "openrouter"; model: OpenRouterModel }
  | { provider: "google"; model: GeminiModel; cloudProject?: string }
);
export function isGoogleSelection(model: string | null | undefined): boolean {
  return !!model && /^google(?:-cloud)?:/.test(model);
}
export function modelSpec(requested: string | null = null, baseUrl: string | null = null): ModelSpec {
  const model = resolveModel(requested) ?? DEFAULT_MODEL;
  if (isCloudModel(model)) {
    if (model !== `google-cloud:${CLOUD_MODEL}`) throw new Error(`unknown Google Cloud decisions model: ${model}`);
    if (baseUrl) throw new Error("--base-url cannot override the Google Cloud endpoint");
    return { provider: "google", model: CLOUD_MODEL, cloudProject: cloudProject(), implicitOpenRouter: false,
      inputUsdPerMillion: GEMINI_USD_PER_MTOK, get keyAvailable() { return cloudCredentialsAvailable(); }, setup: CLOUD_SETUP };
  }
  if (model.startsWith("google:")) {
    const id = model.slice("google:".length);
    if (!isGeminiModel(id)) throw new Error(`unknown Google decisions model: ${id}`);
    if (baseUrl && baseUrl.replace(/\/+$/, "") !== GEMINI_ENDPOINT) throw new Error("--base-url cannot override the Google endpoint");
    return { provider: "google", model: id, implicitOpenRouter: false, inputUsdPerMillion: GEMINI_USD_PER_MTOK,
      keyAvailable: !!fromEnv(["GEMINI_API_KEY"]), setup: GEMINI_KEY_SETUP };
  }
  const routerKey = fromEnv(["OPENROUTER_API_KEY"]);
  const id = model.startsWith("openrouter:") ? model.slice("openrouter:".length)
    : model === DEFAULT_MODEL && routerKey ? OPENROUTER_JEV : null;
  if (id === null) return { provider: "jev", model, implicitOpenRouter: false, inputUsdPerMillion: USD_PER_MTOK, keyAvailable: !!fromEnv(API_KEY_VARS), setup: API_KEY_SETUP };
  if (!Object.hasOwn(OPENROUTER_MODELS, id)) throw new Error(`unknown OpenRouter decisions model: ${id}`);
  if (baseUrl && baseUrl.replace(/\/+$/, "") !== OPENROUTER_ENDPOINT) throw new Error("--base-url cannot override the OpenRouter endpoint");
  const nativeModel = id as OpenRouterModel;
  return { provider: "openrouter", model: nativeModel, implicitOpenRouter: !model.startsWith("openrouter:"), inputUsdPerMillion: OPENROUTER_MODELS[nativeModel].inputUsdPerMillion,
    keyAvailable: !!routerKey, setup: OPENROUTER_KEY_SETUP };
}
/** The model id a client created for `requested` reports as its `model`: what recorded answers are keyed on. */
export function answeringModel(requested: string | null = null, baseUrl: string | null = null): string {
  const spec = modelSpec(requested, baseUrl);
  return spec.provider === "google" && spec.cloudProject ? cloudModelIdentity(spec.cloudProject) : spec.model;
}
export function createModelClient(options: JevOptions = {}): AskClient {
  const requested = resolveModel(options.model ?? null) ?? DEFAULT_MODEL;
  if (options.apiKey != null && !options.model?.startsWith("openrouter:") && !isGoogleSelection(options.model)) {
    return new Jev({ ...options, model: requested.startsWith("openrouter:") || isGoogleSelection(requested) ? DEFAULT_MODEL : requested });
  }
  const spec = modelSpec(requested, options.baseUrl);
  if (spec.provider === "jev") return new Jev({ ...options, model: spec.model });
  const { model: _model, baseUrl, ...rest } = options;
  if (spec.provider === "google") return new Gemini({ ...rest, model: spec.model, cloudProject: spec.cloudProject });
  return new OpenRouter({ ...rest, model: spec.model });
}
/** Keep all existing Jev cache locations; native backends use a separate model-scoped file. */
export function modelCachePath(path: string | null, model: string | null = null): string | null {
  const spec = modelSpec(model);
  if (!path || spec.provider === "jev") return path;
  const endpoint = spec.provider === "openrouter" ? OPENROUTER_ENDPOINT : spec.cloudProject ? cloudEndpoint(spec.cloudProject) : GEMINI_ENDPOINT;
  const suffix = createHash("sha256").update(`native-v1\0${endpoint}\0${spec.model}`).digest("hex").slice(0, 12);
  const extension = extname(path);
  return `${extension ? path.slice(0, -extension.length) : path}.${spec.provider}-${suffix}${extension}`;
}
