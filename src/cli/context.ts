/**
 * The config file, found and folded into the options.
 *
 * Flags override the file, which overrides built-in defaults. For the cache,
 * JEV_LINT_CACHE sits between flags and the file so a backend can select its
 * own verdict cache without changing the project's committed configuration.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_CACHE_PATH, OLD_CACHE_PATH } from "../cache.ts";
import { CLOUD_ACCESS_TOKEN_ENV, isCloudModel } from "../google-cloud.ts";
import { applyConfig, findConfig, initialHook, initialPushHook, loadConfig, precommitRules, resolveModelSelection, type Config, type LoadedConfig, type ModelSelection } from "../config.ts";
import type { Log, Options } from "./args.ts";
import { createModelClient, modelCachePath, modelSpec, type ModelSpec } from "../model.ts";
import { FREE_DECIDER, OPENROUTER_JEV } from "../openrouter.ts";
import { API_KEY_VARS, fromEnv, type AskClient, type JevOptions } from "../jev.ts";
import { describeMigration, legacyCacheDir, legacyCacheFileFor, migrateLegacyFile } from "../legacy-ledger.ts";

/**
 * TEMPORARY (until LEGACY_MIGRATION.removeIn): the 0.9 cache was one `.json`
 * file. A setting that still names one is read as the directory it became,
 * and a legacy file found where the ledger now lives is converted and removed.
 * A dry run reports what it would migrate and writes nothing.
 */
function migrateCacheSetting(path: string, dryRun: boolean, log: Log): string {
  const asDir = legacyCacheDir(path);
  const dir = asDir ?? path;
  if (asDir) log(`cache: ${path} names a 0.9 single-file cache; since 0.10 the cache is a ledger directory, so ${dir} is used. Point \`cache:\` at the directory`);
  const legacy = asDir ? path : legacyCacheFileFor(dir);
  if (existsSync(legacy)) {
    try {
      const result = migrateLegacyFile(legacy, { to: dir, dryRun });
      log(dryRun && result.kind === "cache" ? `would ${describeMigration(result).replace(/^migrated/, "migrate")}` : describeMigration(result));
    } catch (err) { log(`cache: could not migrate ${legacy} (${String(err).slice(0, 120)}); it is kept and not read`); }
  }
  return dir;
}

export interface Context {
  config: Config;
  configPath: string | null;
  /** The directory the config is in, or the cwd: where `.jev-lint/` lives. */
  baseDir: string;
  /** The positionals as typed, before the config's `paths:` fill `opts.paths`. */
  argPaths: string[];
  cachePath: string | null;
}

export function apiKeyHookMode(opts: Options, command: string): "marked" | "ambiguous" | null {
  if (opts.cloudHook || (command !== "review" && command !== "commits")) return null;
  const hook = opts.staged ? "pre-commit" : command === "commits" && opts.paths[0] === "@{upstream}..HEAD" ? "pre-push" : null;
  if (!hook) return null;
  if (process.env.JEV_LINT_API_KEY_HOOK === "1") return "marked";
  if (process.env.GIT_PREFIX === undefined || opts.failOn !== "error" || opts.model !== null) return null;
  try {
    const body = readFileSync(join(".jev-lint", "hooks", hook), "utf8");
    const generate = hook === "pre-commit" ? initialHook : initialPushHook;
    if (body === generate(false) || body === generate(true)) return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  return "ambiguous";
}

export function resolveContext(opts: Options, rest: string[], log: Log, { ledgerMigration = false, precommit = false, apiKeyHook = false }: {
  ledgerMigration?: boolean; precommit?: boolean; apiKeyHook?: boolean;
} = {}): Context | null | undefined {
  const skipCloudHook = (loaded?: LoadedConfig) => {
    if (!opts.cloudHook) return false;
    const { model, source } = resolveModelSelection(opts.model, loaded?.config);
    if (loaded?.errors.length !== 0 && source !== "option" && source !== "config") return false;
    return !isCloudModel(model);
  };
  // Parsed defaults cannot reveal which flags were passed. Both the config
  // and the cache environment override must preserve explicit CLI choices.
  const explicit = new Set(rest.filter((a) => a.startsWith("-")));
  // `paths:` in the config is what `check` looks at with no argument. It is
  // not what `eval` looks at: its positional arguments are rule directories,
  // and with none it walks the rule sources.
  const argPaths = [...opts.paths];
  let configPath: string | null;
  try {
    configPath = opts.config === "none" ? null : (opts.config ?? findConfig());
  } catch (err: unknown) {
    if (skipCloudHook()) return undefined;
    // Two spellings in one directory. Stopping is the point: running with
    // one of them silently would be a configuration nobody chose.
    log(`config error: ${String((err as Error).message)}`);
    return null;
  }
  if (opts.config && opts.config !== "none" && !existsSync(opts.config)) {
    if (skipCloudHook()) return undefined;
    log(`config not found: ${opts.config}`);
    return null;
  }
  const loaded = loadConfig(configPath);
  if (skipCloudHook(loaded)) return undefined;
  const { config, errors: configErrors, warnings: configWarnings } = loaded;
  // Loudly, and fatally. A config with a typo in it is a configuration that
  // does something other than what it says, which is worse than no config.
  for (const e of configErrors) log(`config error: ${e}`);
  if (configErrors.length > 0) return null;
  for (const w of configWarnings) log(`config warning: ${w}`);
  applyConfig(opts, config, explicit);
  if (apiKeyHook && isCloudModel(opts.model)) return undefined;
  if (precommit && config.hooks?.precommit) {
    Object.assign(opts, { ruleSettings: precommitRules(config) });
    if (!opts.quiet) log(`using hooks.precommit rules (${config.hooks.precommit.extends ? "extends" : "independent"})`);
  }
  const envCache = process.env.JEV_LINT_CACHE;
  if (envCache && !explicit.has("--cache") && !explicit.has("-c")) opts.cache = envCache;
  if (configPath && !opts.quiet) log(`using ${configPath}`);

  const baseDir = configPath ? dirname(resolve(configPath)) : process.cwd();
  if (ledgerMigration) return { config, configPath, baseDir, argPaths, cachePath: null };
  // The cache moved in 0.5. The old file is not read -- its keys are of
  // another schema anyway -- and it is named so it does not sit there as a
  // second, stale cache.
  if (existsSync(join(baseDir, OLD_CACHE_PATH)) && !opts.quiet) {
    log(`${OLD_CACHE_PATH} is 0.4's cache; since 0.5 it is ${DEFAULT_CACHE_PATH}, so delete the old file`);
  }
  let cachePath: string | null;
  try {
    protectSettings(opts, config);
    cachePath = modelCachePath(opts.cache === "none" ? null : resolve(baseDir, opts.cache), opts.model);
  } catch (error) { log(`model error: ${(error as Error).message}`); return null; }
  if (cachePath) cachePath = migrateCacheSetting(cachePath, opts.dryRun, log);
  return { config, configPath, baseDir, argPaths, cachePath };
}

/** Docs and introspection have their own inputs, but use the project's model selection. */
export function standaloneModel(opts: Options, directory: string): string | null {
  return standaloneSelection(opts, directory).model;
}

function standaloneSelection(opts: Options, directory: string): ModelSelection & { config?: Config } {
  if (opts.config === "none") return resolveModelSelection(opts.model);
  const { config, errors } = loadConfig(opts.config ?? findConfig(directory));
  if (errors.length) {
    if (opts.config) throw new Error(errors.join("\n"));
    // Introspection can propose a replacement for a malformed project config.
    // Only a valid project config can authorize its provider.
    return resolveModelSelection(opts.model);
  }
  return { ...resolveModelSelection(opts.model, config), config };
}

// A model override can change providers. Keep each named key with its own provider.
function keyVariable(config: Config, spec: ModelSpec): string | undefined {
  const name = config.apiKeyEnv;
  if (!name || spec.implicitOpenRouter || name.toUpperCase() === CLOUD_ACCESS_TOKEN_ENV) return undefined;
  if ((spec.provider === "google" && spec.cloudProject) || isCloudModel(config.model)) return undefined;
  // The native clients already read their canonical variables.
  if (name === "GEMINI_API_KEY" || name === "OPENROUTER_API_KEY") return undefined;
  if (API_KEY_VARS.some(key => key === name)) return spec.provider === "jev" ? name : undefined;
  if (config.model && modelSpec(config.model).provider !== spec.provider) return undefined;
  return name;
}

function protectSettings(opts: Options, config: Config = {}): Options {
  const apiKeyEnv = keyVariable(config, modelSpec(opts.model, opts.baseUrl));
  const ruleSettings = opts.ruleSettings === null ? null : Object.freeze(Object.fromEntries(
    Object.entries(opts.ruleSettings).map(([id, setting]) => [id, Object.freeze({ ...setting })]),
  ));
  for (const [name, value] of Object.entries({ model: opts.model, apiKeyEnv, ruleSettings, at: Object.freeze({ ...opts.at }) })) {
    Object.defineProperty(opts, name, { value, writable: false, configurable: false, enumerable: true });
  }
  return opts;
}

export function standaloneOptions(opts: Options, directory: string, { starter = false }: { starter?: boolean } = {}): Options {
  const selection = standaloneSelection(opts, directory);
  let model = selection.model;
  if (starter) {
    const spec = modelSpec(model, opts.baseUrl);
    if (spec.provider === "google") throw new Error("Google starter selection is not supported; use run or check with configured rules.");
    if (spec.provider === "openrouter" && spec.model !== OPENROUTER_JEV) {
      if (selection.source !== "config") throw new Error("experimental OpenRouter models are available for lint verdicts; starter selection remains on Jev");
      model = `openrouter:${OPENROUTER_JEV}`;
    }
  }
  return protectSettings({ ...opts, model }, selection.config);
}

export function automaticStarterOptions(opts: Options): Options {
  const spec = modelSpec(opts.model, opts.baseUrl);
  const model = spec.provider === "openrouter" && spec.model !== FREE_DECIDER ? `openrouter:${OPENROUTER_JEV}` : opts.model;
  return protectSettings({ ...opts, model, baseUrl: spec.provider === "openrouter" ? null : opts.baseUrl });
}

export function configuredClient(opts: Options, request: Omit<JevOptions, "model" | "baseUrl"> = {}): AskClient {
  const apiKey = opts.apiKeyEnv ? fromEnv([opts.apiKeyEnv]) : null;
  return createModelClient({ apiKey, ...request, model: opts.model, baseUrl: opts.baseUrl });
}

export function configuredModel(opts: Options): ModelSpec {
  const spec = modelSpec(opts.model, opts.baseUrl);
  return opts.apiKeyEnv && fromEnv([opts.apiKeyEnv]) ? { ...spec, keyAvailable: true } : spec;
}
