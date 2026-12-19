/**
 * `jev-lint init`: a starter config, or a git hook.
 */
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_NAMES, cloudGrant, customCloudHook, hookShim, initialConfig, initialHook, initialPushHook, isLegacyShim } from "../config.ts";
import { API_KEY_VARS, fromEnv } from "../jev.ts";
import { loadRules, shippedRulesPath } from "../rules.ts";
import type { Options, Log } from "./args.ts";

/**
 * `jev-lint init`: write a config to start from.
 *
 * Refuses to overwrite without `--force`, because the file it would replace is
 * the one holding someone's calibrated cutoffs.
 */
export function cmdInit(opts: Options, out: Log, log: Log): number {
  if (opts.preCommit) return cmdInitHook(opts, out, log, "pre-commit");
  if (opts.prePush) return cmdInitHook(opts, out, log, "pre-push");
  const target = opts.config && opts.config !== "none" ? opts.config : CONFIG_NAMES[0];
  if (existsSync(target) && !opts.force) {
    log(`${target} already exists; pass --force to overwrite it`);
    return 2;
  }
  // The starter lists every shipped rule, on: the catalogue, to prune.
  const shippedDir = shippedRulesPath();
  const keys = shippedDir ? loadRules([shippedDir]).rules.map((r) => r.languageDir ? `${r.languageDir}/${r.id}` : r.id).sort() : [];
  try {
    writeFileSync(target, initialConfig(keys));
  } catch (err: unknown) {
    log(`could not write ${target}: ${String(err).slice(0, 160)}`);
    return 2;
  }

  const keyVariable = ["OPENROUTER_API_KEY", ...API_KEY_VARS].find((name) => fromEnv([name]));
  if (opts.format === "json") {
    out(JSON.stringify({ wrote: target, keySet: !!keyVariable }, null, 2));
    return 0;
  }
  out(`wrote ${target}`);
  out("");
  if (keyVariable) {
    out(`${keyVariable} is set. Next:`);
  } else {
    out(`Set your API key, then run:`);
    out(`  export ${API_KEY_VARS[0]}=...`);
  }
  out(`  npx jev-lint check src --dry-run   # what it would ask, and the price`);
  out(`  npx jev-lint check src             # ask it`);
  out("");
  out("Every shipped rule is enabled in the file; remove or turn off those you do not want.");
  out("The shipped rules' cutoffs were fitted to this");
  out("package's own corpus -- see `jev-lint gaps` and `jev-lint calibrate`");
  out("before trusting them on your code.");
  return 0;
}

function installHookFile(path: string, contents: string, mode: number, replace: boolean) {
  const dir = mkdtempSync(join(dirname(path), ".jev-lint-"));
  const temp = join(dir, "hook");
  try {
    writeFileSync(temp, contents, { mode, flag: "wx" });
    if (replace) renameSync(temp, path);
    else linkSync(temp, path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * `init --pre-commit` / `init --pre-push`: write the hook's body into the
 * repository and a shim into git's own hooks directory.
 *
 * Both paths are asked of git rather than assumed (`.git/hooks` for the
 * shim, the working tree's root for the body), because a worktree's hooks
 * live in the main repository and `core.hooksPath` can move them anywhere.
 *
 * The body and the shim are overwritten independently, not as one
 * all-or-nothing write, because the most common case this command has to
 * handle is a fresh clone of a repository that already commits its body:
 * `.jev-lint/hooks/<name>` arrived with the clone, `<git hooks dir>/<name>`
 * did not, and refusing to act just because the body is "already there"
 * would leave the one thing `init` is for -- installing the shim -- undone.
 */
export function cmdInitHook(opts: Options, out: Log, log: Log, which: "pre-commit" | "pre-push"): number {
  let hooksDir: string;
  let grant: string;
  let root: string;
  try {
    // git's own "not a git repository" is caught and reworded below.
    const gitPath = (...args: string[]) => execFileSync("git", ["rev-parse", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
    hooksDir = gitPath("--git-path", "hooks");
    grant = gitPath("--git-path", cloudGrant(which));
    root = gitPath("--show-toplevel");
  } catch {
    log(`not inside a git repository, so there is nowhere to put a ${which} hook`);
    return 2;
  }
  const bodyDir = join(root, ".jev-lint", "hooks");
  const body = join(bodyDir, which);
  const shimPath = join(hooksDir, which);
  const relBody = `.jev-lint/hooks/${which}`;

  const bodyExists = existsSync(body);
  const shim = hookShim();
  const granted = existsSync(grant);
  let installed: string | undefined;
  try {
    const file = lstatSync(shimPath, { throwIfNoEntry: false });
    if (file) installed = file.isFile() ? readFileSync(shimPath, "utf8") : "";
  } catch { installed = ""; }
  const legacy = installed !== undefined && isLegacyShim(installed);
  const shimIsOurs = installed === shim || legacy;
  const writeBody = !bodyExists || opts.force;
  const writeShim = installed === undefined || (legacy && opts.force);

  if (!opts.force && (legacy || (granted && !opts.cloudHook && installed === shim))) {
    log(`Review ${relBody} and repeat init with --force to refresh the hook and its local mode.`);
    return 2;
  }

  if (!writeBody && !writeShim && (!opts.cloudHook || granted)) {
    log(`${body} already exists; pass --force to overwrite it`);
    return 2;
  }

  try {
    const generate = which === "pre-commit" ? initialHook : initialPushHook;
    if (writeBody) {
      mkdirSync(bodyDir, { recursive: true });
      installHookFile(body, generate(opts.cloudHook), 0o755, bodyExists);
    } else {
      const tracked = readFileSync(body, "utf8");
      if (opts.cloudHook ? tracked !== generate(true) : tracked.includes("--cloud-hook")) {
        log(`${relBody} does not match the requested --cloud-hook setting. Review the file and repeat init with the matching mode or --force to replace it.`);
        return 2;
      }
    }
    if (writeShim) {
      mkdirSync(hooksDir, { recursive: true });
      installHookFile(shimPath, shim, 0o755, legacy);
    }
    if (opts.cloudHook) installHookFile(grant, generate(true), 0o600, granted);
    if (!opts.cloudHook && granted) rmSync(grant);
  } catch (err: unknown) {
    log(`could not install ${which}: ${String(err).slice(0, 160)}`);
    return 2;
  }

  if (opts.format === "json") {
    out(JSON.stringify({ wrote: writeBody ? body : null, shim: writeShim ? shimPath : null, hook: which }, null, 2));
    return 0;
  }
  if (writeBody) {
    out(`wrote ${body}`);
  } else {
    out(`${body} already exists; left as is (pass --force to overwrite it)`);
  }
  if (writeShim) {
    out(writeBody ? `and ${shimPath}, which finds and runs it` : `wrote ${shimPath}, which finds and runs it`);
  } else if (shimIsOurs) {
    out(`${shimPath} already points at it`);
  } else {
    out(`${shimPath} already exists and was left alone; add this line to it:`);
    const command = opts.cloudHook ? customCloudHook(which) : `"$(git rev-parse --show-toplevel)"/${relBody}`;
    out(`  ${command}`);
  }
  out("");
  out("The hook itself is tracked in the repository, so it is reviewed like");
  out("any other file; git's own copy is a shim that finds it and exits 0");
  out("silently when it is not there -- a clone that has the shim before it");
  out("has the body can still commit.");
  out("");
  if (!writeBody) return 0;
  if (opts.cloudHook) {
    out("The hook uses ./node_modules/.bin/jev-lint when JEV_LINT_GOOGLE_CLOUD_PROJECT");
    out("is set and a Google Cloud model is selected.");
    return 0;
  }
  if (which === "pre-commit") {
    out("It reviews the staged diff and judges it against AGENTS.md (CLAUDE.md fallback)");
    out("on every commit, prints what it finds, and blocks only on a rule with");
    out("`severity: error` -- no shipped rule has it. With no API key in the");
    out("environment, or a request that fails outright, it steps aside. Skip it");
    out("once with `git commit --no-verify`; remove it by deleting the body.");
  } else {
    out("It judges the commits not yet on the upstream -- does each message");
    out("describe its diff -- prints what it finds, and blocks only on a rule");
    out("with `severity: error`. With no API key, no upstream yet, or a");
    out("request that fails outright, it steps aside. Skip it once with");
    out("`git push --no-verify`; remove it by deleting the body.");
  }
  return 0;
}
