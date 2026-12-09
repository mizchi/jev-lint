/**
 * What a run would ask, and what it would cost, printed instead of asking:
 * the plan, its price, the price per rule, the commits or subjects it found,
 * and everything the matcher side of a run can say without a request.
 */
import { costByRule, formatCostByRule } from "../cost.ts";
import { modelSpec } from "../model.ts";
import { idleLanguages, silentRules } from "../report.ts";
import type { Rule, RunResult } from "../types.ts";
import type { Log, Options } from "./args.ts";

export function printDryRun(result: RunResult, rules: Rule[], opts: Options, out: Log, log: Log): number {
  const price = modelSpec(opts.model).inputUsdPerMillion;
  if (opts.format === "json") {
    out(JSON.stringify(dryRunDocument(result, rules, opts), null, 2));
    if (result.ignored?.unknownRules.length) {
      log(`jev-lint-ignore comment(s) name a rule that does not exist: ${result.ignored.unknownRules.join(", ")}`);
    }
    return 0;
  }
  out(`${result.subjects.length} subject(s), ${result.cachedCount} already cached`);
  out(`${result.batches.length} request(s) planned`);
  const tokens = result.batches.reduce((a, b) => a + b.estimatedTokens, 0);
  for (const b of result.batches.slice(0, 40)) {
    out(
      `  ${b.file}  ${b.subjects.length} subject(s)  arm ${b.arm}  ~${b.estimatedTokens.toLocaleString()} tok` +
        (b.degraded ? `  (fell back from ${b.degraded.from}: ${b.degraded.reason})` : ""),
    );
  }
  if (result.batches.length > 40) out(`  … and ${result.batches.length - 40} more`);
  out(`~${tokens.toLocaleString()} input tokens, ~$${((tokens / 1e6) * price).toFixed(5)}`);
  if (modelSpec(opts.model).provider === "openrouter") out("Estimate uses the Jev token estimator before provider splitting; repeated state can add input. Live cost comes from usage.cost.");
  if (modelSpec(opts.model).provider === "google") out("Google cost is estimated at the published paid input rate, including live reports; free-tier credits and billing adjustments are not inferred.");
  // Per rule, dearest first: which rule to drop, or run alone, is a
  // decision the total cannot inform.
  if (rules.length > 1 && result.batches.length > 0) {
    out("");
    out(formatCostByRule(costByRule(result.batches, rules, price)));
  }
  // A count says the matcher fired; it does not say on what. Listing the
  // subjects is how a rule author checks that a matcher found the four
  // predicates and not the loader, and that `$NAME` captured a name -- the
  // two things a wrong matcher gets wrong while producing a plausible count.
  if (result.commits) {
    out(
      `${result.commits.total} commit(s) in ${result.commits.range}` +
        (result.commits.skippedMerges ? `, ${result.commits.skippedMerges} merge(s) skipped` : "") +
        (result.commits.noInstructionDoc
          ? `, ${result.commits.noInstructionDoc} commit(s) with no AGENTS.md/CLAUDE.md skipped for a change subject`
          : ""),
    );
    // A commit rule and a change rule both put a subject on the same
    // ref -- one quoting the message, one quoting the stat -- so the rule
    // id has to lead the line or the two are indistinguishable. A change
    // subject also names the documents it was judged against: `--dry-run`
    // is the only place that says AGENTS.md is even in the request before
    // anything is spent on it.
    for (const s of result.subjects) {
      const ref = /^[0-9a-f]{40}$/.test(s.file) ? s.file.slice(0, 8) : s.file;
      const isChange = s.rule.subject === "change";
      const against = isChange ? `  vs ${s.instructions!.docs.map((d) => d.file).join(", ")}` : "";
      const cuts = [s.commit?.truncated ? "diff cut to fit" : null, isChange && s.instructions!.truncated ? "a document cut to fit" : null].filter(Boolean);
      out(
        `  ${ref}  ${s.rule.id}  "${s.captured?.SUBJECT ?? ""}"  ${s.commit?.files.length ?? 0} file(s)${against}` +
          (cuts.length ? `  (${cuts.join(", ")})` : ""),
      );
    }
  }
  if (opts.showSubjects && !result.commits) {
    out("");
    out(`${result.subjects.length} subject(s):`);
    for (const s of result.subjects) {
      const where = s.line === s.endLine ? `${s.line}` : `${s.line}-${s.endLine}`;
      const caps = s.captured && Object.keys(s.captured).length > 0
        ? "  " + Object.entries(s.captured).map(([k, v]) => `$${k}=${JSON.stringify(v)}`).join(" ")
        : "";
      const judged = s.promoted ? `  judged: ${s.rule.subject}` : "";
      out(`  ${s.file}:${where}  ${s.rule.id}  ${s.nodeKind}${judged}${caps}`);
    }
  }
  // A dry run is what someone checks a suppression with -- it is the free way
  // to confirm an ignore comment covers what they meant it to.
  if (result.ignored && (result.ignored.subjects > 0 || result.ignored.files.length > 0)) {
    out(
      `${result.ignored.subjects} subject(s) skipped by jev-lint-ignore comments` +
        (result.ignored.files.length ? `, ${result.ignored.files.length} file(s) whole` : ""),
    );
  }
  if (result.ignored?.unknownRules.length) {
    log(
      `jev-lint-ignore comment(s) name a rule that does not exist: ${result.ignored.unknownRules.join(", ")}`,
    );
  }
  for (const d of result.ignored?.invalidDirectives ?? []) log(`${d.path}:${d.line}: unknown suppression ${d.directive}${d.suggestion ? `; use ${d.suggestion}` : ""}`);
  if (result.unpaired && result.unpaired.subjects > 0) {
    out(
      `${result.unpaired.subjects} subject(s) on the paired arm would not be asked: no related test file for ` +
        `${result.unpaired.files.length} file(s)`,
    );
  }
  if (result.retry && result.retry > 1) {
    out(`--retry ${result.retry}: every request above would be made ${result.retry} times`);
  }
  // `--dry-run` is the first command the README hands a reader, so it is
  // where a missing parser has to be said -- it was only ever said by a real
  // run's report, which meant the plan claimed "no files for moonbit" over a
  // directory of `.mbt` and never explained why they were not in the plan.
  const undeclared = result.undeclared ?? [];
  const idle = idleLanguages(result).filter((l) => !undeclared.includes(l.language));
  if (idle.length && !result.commits) out(`no files for ${idle.map((l) => `${l.language} (${l.rules})`).join(", ")}`);
  if (undeclared.length) {
    out(
      `${undeclared.join(", ")}: no parser declared, so those rules are not in this plan. ` +
        "ast-grep has no grammar for them until `languages:` in the config names the compiled library. " +
        "How to build and declare one: https://github.com/mizchi/jev-lint/blob/main/docs/reference.md#a-language-ast-grep-does-not-have-built-in",
    );
  }
  const silent = silentRules(result);
  if (silent.length) out(`${silent.length} rule(s) matched nothing: ${silent.join(", ")}`);
  return 0;
}

/** The plan as one document: what the text says, as fields. */
export function dryRunDocument(result: RunResult, rules: Rule[], opts: Options): Record<string, unknown> {
  const tokens = result.batches.reduce((a, b) => a + b.estimatedTokens, 0);
  return {
    dryRun: true,
    subjects: result.subjects.length,
    cached: result.cachedCount ?? 0,
    requests: result.batches.length,
    tokens,
    usd: (tokens / 1e6) * modelSpec(opts.model).inputUsdPerMillion,
    ...(modelSpec(opts.model).provider === "openrouter" ? { estimateNote: "Jev token estimator before provider splitting; repeated state can add input. Live cost uses usage.cost." } : {}),
    ...(modelSpec(opts.model).provider === "google" ? { estimateNote: "Google cost uses the published paid input rate, not a measured charge. Free-tier credits and billing adjustments are not inferred." } : {}),
    retry: result.retry ?? 1,
    batches: result.batches.map((b) => ({
      file: b.file,
      rule: b.rule ?? null,
      subjects: b.subjects.length,
      arm: b.arm,
      tokens: b.estimatedTokens,
      degraded: b.degraded ? { from: b.degraded.from, to: b.degraded.to, reason: b.degraded.reason } : null,
    })),
    byRule: costByRule(result.batches, rules, modelSpec(opts.model).inputUsdPerMillion),
    commits: result.commits
      ? {
          ...result.commits,
          // `kind` and `rule` are what the text plan uses the line prefix
          // for: a commit subject and a change subject can share a `sha`,
          // and only these two fields say which is which. `instructions`
          // is null on a commit subject -- it never carries any -- and
          // otherwise the documents a change subject was judged against.
          subjects: result.subjects.map((s) => ({
            sha: s.file,
            rule: s.rule.id,
            kind: s.rule.subject,
            subject: s.captured?.SUBJECT ?? "",
            files: s.commit?.files.length ?? 0,
            truncated: s.commit?.truncated ?? false,
            instructions:
              s.rule.subject === "change" && s.instructions
                ? { docs: s.instructions.docs.map((d) => d.file), truncated: s.instructions.truncated }
                : null,
          })),
        }
      : null,
    ...(opts.showSubjects && !result.commits
      ? {
          subjectList: result.subjects.map((s) => ({
            file: s.file,
            line: s.line,
            endLine: s.endLine,
            rule: s.rule.id,
            node: s.nodeKind,
            judged: s.promoted ? s.rule.subject : null,
            captured: s.captured ?? {},
          })),
        }
      : {}),
    ignored: result.ignored ?? null,
    unpaired: result.unpaired ?? null,
    excluded: result.excluded ?? 0,
    undeclared: result.undeclared ?? [],
    idleLanguages: idleLanguages(result),
    silentRules: silentRules(result),
  };
}
