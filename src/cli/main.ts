/**
 * The command line's entry: parse, find the config, pick the command.
 *
 * Each command is its own module; this is only the order they happen in.
 * `check`, `review` and `commits` share one path -- select the rules,
 * resolve the targets, run -- and the rest take the options as parsed.
 */
import { readFileSync } from "node:fs";
import { parseArgs, USAGE, type Deps, type Log } from "./args.ts";
import { cmdCalibrate, cmdGaps } from "./cmd-calibrate.ts";
import { cmdCheck } from "./cmd-check.ts";
import { cmdScan } from "./cmd-scan.ts";
import { configuredModel, gitHookMode, resolveContext, skipHookForModel } from "./context.ts";
import { cmdEval } from "./cmd-eval.ts";
import { cmdInit } from "./cmd-init.ts";
import { cmdReplay } from "./cmd-replay.ts";
import { cmdRules } from "./cmd-rules.ts";
import { selectForRun, loadOrDie } from "./select.ts";
import { cmdArtifact } from "./cmd-artifact.ts";
import { cmdScope } from "./cmd-scope.ts";
import { doctor } from "../doctor.ts";
import { resolveTargets } from "./targets.ts";
import { cmdDocs } from "./cmd-docs.ts";
import { cmdLedger } from "./cmd-ledger.ts";
import { cmdIntrospect } from "./cmd-introspect.ts";
import { cmdAuto } from "./cmd-auto.ts";
import { confirmExecution } from "./confirm.ts";

export async function main(argv: string[], deps: Deps = {}): Promise<number> {
  let command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "auto";
  const rest = argv[0] && !argv[0].startsWith("-") ? argv.slice(1) : argv;
  let opts;
  try {
    // The terminal decides the colour default, not the parser.
    opts = parseArgs(rest, { color: process.stdout.isTTY === true && !process.env.NO_COLOR });
  } catch (err: unknown) {
    process.stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (opts.messageFile !== null) {
    // `-` is stdin, so `gh pr view --json title,body -q ... | jev-lint
    // commits --squash --message-file -` needs no temporary file.
    try {
      opts.message = readFileSync(opts.messageFile === "-" ? 0 : opts.messageFile, "utf8");
    } catch (err: unknown) {
      process.stderr.write(`--message-file ${opts.messageFile}: ${(err as Error).message}\n`);
      return 2;
    }
  }
  if (opts.help || command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  const log: Log = deps.log ?? ((s) => process.stderr.write(`${s}\n`));
  const out: Log = deps.out ?? ((s) => process.stdout.write(`${s}\n`));
  const client = deps.client ?? null;
  const installingHook = command === "init" && (opts.preCommit || opts.prePush);
  const directHook = command === "review" || command === "commits";
  if (opts.cloudHook && !installingHook && !directHook && command !== "run") {
    log("--cloud-hook requires init --pre-commit, init --pre-push, review, commits or run with a Git rule");
    return 2;
  }
  if (opts.deprecatedAt) log("warning: --at is deprecated; use --threshold");

  if (opts.initIntrospect) {
    if (command !== "init" || opts.preCommit || opts.prePush) { log("--introspect is an init mode and cannot be combined with hook installation"); return 2; }
    const target = opts.config && opts.config !== "none" ? opts.config : null;
    if (target && opts.output) { log("choose --config or --output for the new configuration path"); return 2; }
    return cmdIntrospect({ ...opts, config: opts.config === "none" ? "none" : null, output: opts.output ?? target, introspectWrite: opts.introspectWrite || !opts.dryRun }, out, log, client, deps.confirm);
  }
  if (opts.workflowsOnly && (command !== "public-api-inputs" || !opts.apiLayout || opts.apiDoc)) {
    log("--workflows-only requires public-api-inputs --api-layout and cannot take --api-doc");
    return 2;
  }
  if (command === "public-api-inputs") {
    if (opts.apiLayout ? opts.paths.length !== 1 : opts.paths.length < 2) {
      log("usage: jev-lint public-api-inputs <new-directory> (--api-layout layout.json | <entry.ts|go-package|Cargo.toml|rustdoc/index.html>...)");
      return 2;
    }
    try {
      const { astGrepBin } = await import("../scan.ts");
      if (opts.apiLayout) {
        const { publicApiLayoutInputs } = await import("../public-api-layout.ts");
        out(JSON.stringify(await publicApiLayoutInputs(opts.paths[0], opts.apiLayout, astGrepBin(), opts.apiDoc, opts.workflowsOnly)));
      } else {
        const { publicApiInputs } = await import("../../advisory/public-api.mjs");
        out(JSON.stringify(await publicApiInputs(opts.paths[0], opts.paths.slice(1), astGrepBin(), opts.apiDoc)));
      }
      return 0;
    } catch (err) {
      log(`public-api-inputs: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }
  if (command === "advisory-inputs") {
    if (opts.paths.length !== 3) { log("usage: jev-lint advisory-inputs <repository> <manifest.json> <new-directory>"); return 2; }
    try {
      const { generateInputs } = await import("../../advisory/inputs.mjs");
      out(JSON.stringify(generateInputs(opts.paths[0], opts.paths[1], opts.paths[2])));
      return 0;
    } catch (err) {
      log(`advisory-inputs: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }
  if (command === "init") return cmdInit(opts, out, log);
  if (command === "docs") return cmdDocs(opts, out, log, client, deps.confirm);
  if (command === "introspect") return cmdIntrospect(opts, out, log, client, deps.confirm);
  if (command === "baseline" || command === "report") return cmdArtifact(command, opts, out, log);
  if (opts.format === "sarif" && (opts.dryRun || !["auto", "check", "review", "run", "scan", "replay"].includes(command))) { log("SARIF supports auto, check, review, scan and replay results; use JSON for plans"); return 2; }

  const hook = gitHookMode(opts);
  const context = resolveContext(opts, rest, log, {
    ledgerMigration: command === "ledger" && opts.paths[0] === "migrate",
    precommit: opts.staged && directHook,
    hook: directHook ? hook : null,
  });
  const skipHook = () => {
    if (hook === "ambiguous") {
      log("jev-lint: cannot distinguish a Git alias from a hook. Pass --model for a manual Cloud review or --cloud-hook to enable Cloud in a hook.");
      return 3;
    }
    log(hook === "cloud" ? "jev-lint: skipping the Google Cloud hook because no Cloud model was selected"
      : "jev-lint: skipping Google Cloud review in an API key hook; install with --cloud-hook to enable it");
    return 0;
  };
  if (context === undefined) return skipHook();
  if (!context) return 2;
  const { config, configPath, baseDir, argPaths, cachePath } = context;
  if (command === "ledger") return cmdLedger({ ...opts, paths: argPaths }, out, log, { baseDir, cachePath });
  if (command === "auto") return cmdAuto(opts, context, out, log, client, deps.confirm);
  if (command === "doctor") {
    const selected = loadOrDie(opts, log, baseDir, configPath !== null); if (!selected) return 2;
    const spec = configuredModel(opts);
    const report = doctor({ rules: selected.rules, languages: opts.languages, apiKeyAvailable: spec.keyAvailable, apiKeySetup: spec.setup });
    if (opts.format === "json") out(JSON.stringify(report, null, 2));
    else for (const check of report.checks) out(`${check.id}: ${check.status}${check.remediation ? `; ${check.remediation}` : ""}`);
    return report.status === "complete" ? 0 : 3;
  }

  if (command === "rules") return cmdRules(opts, out, log, baseDir);
  if (command === "replay") return cmdReplay(opts, out, log);
  const withProvider = async (run: () => Promise<number>, offline: boolean) => {
    const stopped = offline ? null : await confirmExecution(opts, client, out, log, deps.confirm);
    return stopped ?? run();
  };
  if (command === "eval") return withProvider(
    () => cmdEval({ ...opts, paths: argPaths }, out, log, client, baseDir),
    opts.dryRun || opts.compare || opts.replay || (opts.accept && opts.acceptLast),
  );

  const selected = selectForRun(command, opts, config, argPaths, log, baseDir, configPath !== null);
  if (!selected) return 2;
  if (command === "run") {
    if (selected.command === "commits") {
      if (skipHookForModel(hook, opts)) return skipHook();
    } else if (opts.cloudHook) {
      log("run --cloud-hook requires a Git rule");
      return 2;
    }
  }
  const { rules, rangeArg } = selected;
  command = selected.command;
  if (opts.explainScope) return cmdScope(command, rules, opts, out, log);
  if (opts.format === "sarif" && command === "commits") { log("commit subjects have no file locations; use JSON"); return 2; }
  if (command === "scan") return withProvider(() => cmdScan(rules, opts, cachePath, out, log, client), opts.dryRun);

  if (command === "commits" && opts.staged && config.hooks?.precommit && !rules.some((rule) => rule.subject === "change")) {
    if (!opts.quiet) log("hooks.precommit: no subject: change rule selected; skipping commits --staged");
    return 0;
  }

  const targets = await resolveTargets(command, rules, opts, rangeArg, out, log);
  if ("exit" in targets) return targets.exit;
  const { paths, diffRanges } = targets;

  const args = { rules, paths, diffRanges, opts, cachePath, client, out, log };
  if (command === "gaps") return withProvider(() => cmdGaps(args), opts.dryRun);
  if (command === "calibrate") return withProvider(() => cmdCalibrate(args), false);
  if (command !== "check" && command !== "review" && command !== "commits") {
    log(`unknown command \`${command}\``);
    process.stderr.write(USAGE);
    return 2;
  }
  return withProvider(() => cmdCheck(rules, targets, opts, cachePath, out, log, client), opts.dryRun);
}
