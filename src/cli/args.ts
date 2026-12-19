/**
 * The command line: every option, the usage text, and the parser that
 * turns `argv` into `Options`. The parser reads nothing but its arguments;
 * the terminal's colour and a `--message-file` are read by `main`.
 */
import { DEFAULT_BATCH_SIZE } from "../batch.ts";
import type { AskClient } from "../jev.ts";
import type { RuleSetting } from "../config.ts";
import type { CustomLanguages } from "../types.ts";
import { DEFAULT_CACHE_PATH } from "../cache.ts";
import { API_KEY_VARS, BASE_URL_VARS, DEFAULT_BASE_URL, DEFAULT_CONCURRENCY, DEFAULT_MODEL } from "../jev.ts";
import { DEFAULT_RULE_BATCH_CAP } from "../schedule.ts";
import { ARMS } from "../state.ts";
import { GROUP_MODES, SEVERITIES, STATE_ARMS } from "../types.ts";
import type { GroupMode, Severity, StateArm } from "../types.ts";
import type { Confirm } from "./confirm.ts";

/** Everything the command line can set. */
export interface Options {
  yes: boolean;
  initIntrospect: boolean;
  introspectWrite: boolean;
  documentManifest: string | null;
  /** docs: the judgment ledger directory. */
  ledger: string | null;
  /** docs: ask every comparison even when the ledger answers it. */
  resample: boolean;
  artifact: string | null; acceptedBaseline: string | null; output: string | null; scopeId: string | null;
  relationInput: string | null; relationOptions: string | null; explainScope: boolean;
  policyRef: string | null;
  repository: string | null;
  runId: string | null;
  namespace: string | null;
  sourceSha: string | null;
  maxCandidates: number | null;
  modelRevision: string | null;
  /** `-R` directories; empty means the shipped packs and `.jev-lint/rules/`. */
  rules: string[];
  /** True when `rules` was not given and the defaults are in use. */
  rulesAreShipped: boolean;
  /** The config's `rules:`; null when there is no config or it names none. */
  readonly ruleSettings: Readonly<Record<string, Readonly<RuleSetting>>> | null;
  /** The config's `languages:`: grammars ast-grep does not have built in. */
  languages: CustomLanguages;
  /** How many times to ask everything, to see which findings reproduce. */
  retry: number;
  /** An explicit config path, "none" to ignore any file, or null to search. */
  config: string | null;
  readonly apiKeyEnv?: string;
  baseUrl: string | null;
  cache: string;
  arm: StateArm | null;
  group: GroupMode;
  ruleBatchCap: number;
  explainSchedule: boolean;
  explain: boolean;
  loose: number | null;
  readonly at: Readonly<Record<string, number>>;
  deprecatedAt: boolean;
  unsureBelow: number | null;
  failOn: Severity | null;
  preCommit: boolean;
  prePush: boolean;
  cloudHook: boolean;
  file: string | null;
  squash: boolean;
  message: string | null;
  /** `--message-file`: read after parsing, so the parser reads nothing. */
  messageFile: string | null;
  apiDoc: string | null;
  workflowsOnly: boolean;
  apiLayout: string | null;
  accept: boolean;
  acceptLast: boolean;
  replay: boolean;
  compare: boolean;
  base: string | null;
  staged: boolean;
  format: "pretty" | "json" | "github" | "sarif";
  concurrency: number;
  batchSize: number;
  repeat: number;
  labels: string | null;
  record: string | null;
  readonly model: string | null;
  force: boolean;
  dryRun: boolean;
  showMissing: boolean;
  summary: boolean;
  showSubjects: boolean;
  color: boolean;
  quiet: boolean;
  paths: string[];
  exclude: string[];
  help?: boolean;
}

export type Log = (s: string) => void;

/**
 * What a command reaches the world through, injectable: the model client
 * (`null` builds a `Jev` from the environment), and the two output streams.
 * A test hands in a client that answers without a network and collects
 * what was printed, and runs a command exactly as the terminal would.
 */
export interface Deps {
  client?: AskClient | null;
  confirm?: Confirm;
  out?: Log;
  log?: Log;
}

export const USAGE = `jev-lint -- lint rules written as sentences, judged by a model

usage:
  jev-lint [options]              use the existing config, or print starter YAML and lint a small Git sample
  jev-lint auto [paths...]        with no config, select rules from git ls-files and lint up to three files
  jev-lint public-api-inputs <new-directory> --api-layout layout.json [--workflows-only | --api-doc binding-guide.md]
  jev-lint public-api-inputs <new-directory> <entry.ts|go-package|Cargo.toml|rustdoc/index.html>... [--api-doc guide.md]
                                  extract public names and signatures for the surface score
  jev-lint advisory-inputs <repository> <manifest.json> <new-directory>
                                  collect versioned evidence for architecture advisories
  jev-lint introspect [directory] [--write] [--record <path>]
                                  use Jev to recommend initial rules from project metadata
  jev-lint introspect --replay <record.json>  validate recommendations in the current directory
  jev-lint init --introspect [directory] [--dry-run]
                                  create a new config using Jev's starter recommendations
  jev-lint docs [--document-manifest <path>] [--ledger <dir>] [--resample]
                                  compare documentation claims and terminology; recorded answers are reused
  jev-lint docs --replay [--ledger <dir>]  report from the ledger alone, no requests
  jev-lint ledger migrate [files...] [--dry-run]
                                  convert 0.9 single-file caches and document records into ledgers
  jev-lint ledger compact [--ledger <dir>] [--document-manifest <path>]
                                  fold a ledger into one file; with a manifest, keep only its live answers
  jev-lint baseline write|compare|prune --artifact <scan.json> --baseline <accepted.json>
                                  --scope-id <id> --model-revision <deployment>
  jev-lint report --artifact <scan.json> --sarif   export an existing artifact, no requests
  jev-lint doctor                 check runtime, parsers and credential presence, no requests
  jev-lint scan [paths...]         emit versioned screening candidates and coverage
  jev-lint check [paths...]        judge whole files
  jev-lint run <rule> [paths...]   judge with one shipped rule: an id (every
                                   language that has it) or rust/<id> (one);
                                   --file <rules.yml> judges with that file's
                                   rules instead, or the one <rule> names in it.
                                   A commit rule runs as commits and takes a range
  jev-lint review [paths...]       judge only what the diff touched
  jev-lint commits [range]         judge commit messages against their diffs
                                   (default @{upstream}..HEAD; or --base <ref>)
  jev-lint commits --squash [range] --message-file <path|->
                                   judge the whole range as one change against
                                   that message: a PR description, a changelog entry
  jev-lint commits --staged        judge what is staged against AGENTS.md (CLAUDE.md fallback),
                                   as a pre-commit hook does -- no range, no message yet
  jev-lint gaps [paths...]         per-rule separation report (read this first)
  jev-lint calibrate [paths...]    repeat runs, and fit cutoffs if labels exist
  jev-lint rules                   list loaded rules and validation errors
  jev-lint replay <record.json>    re-score a recorded run, no requests
  jev-lint eval [dirs...]          run every rule's fixtures against its baseline
  jev-lint eval --compare a.json b.json   two records of one suite, case by case, no requests
  jev-lint init                   write a .jev-lint.yaml to start from
  jev-lint init --pre-commit      write a pre-commit hook that reviews the staged diff
  jev-lint init --pre-push        write a pre-push hook that judges the commits about to leave

options:
  -y, --yes               auto: skip startup confirmation (implicit OpenRouter use still requires consent)
      --document-manifest <path> docs: source registry and explicit comparison selectors
      --write             introspect: create a new config from complete recommendations
      --introspect        init: use Jev's starter recommendations; --dry-run only plans
      --cloud-hook        init: use the local CLI for Google Cloud with --pre-commit or --pre-push
                          review, commits, run with a Git rule: enable Google Cloud in a hook
      --explain-scope     explain file eligibility and exclusions without matching or model requests
      --artifact <path>   baseline/report: a scan or relation wire artifact
      --baseline <path>   accepted-findings ledger, separate from verdict caches and eval baselines
      --scope-id <id>     operator-defined acceptance scope identity
      --relation-input <path> relations: independently supplied expected final input
      --relation-options <path> relations: trusted planning options matching the producer
      --output <path>     report: exported document; introspect/init --introspect: new config path
      --sarif             --format sarif: SARIF 2.1.0 output
      --file <path>        run: a rule file to use instead of the shipped rules
      --squash             commits: the range as one diff, judged against --message
      --message <text>     commits --squash: the claim about the range
      --message-file <p>   commits --squash: the same, from a file, or - for stdin
      --config <path>      config file (default: the nearest .jev-lint.yaml --
                           or jev-lint.yaml, .jevlint.yml, any spelling of it --
                           searching upwards; two in one directory is an error);
                           --no-config ignores it
      --base-url <url>     the API endpoint (default ${DEFAULT_BASE_URL})
  -R, --rules <path>       rule file or directory (repeatable) to load INSTEAD of
                           the packs inside the package and .jev-lint/rules/
  -r, --retry <n>          ask everything n times and report what reproduces
                           (default 1). Above 1 the verdict cache is bypassed,
                           since a cached answer reproduces itself.
  -c, --cache <path>       verdict cache (default ${DEFAULT_CACHE_PATH}; "none" to disable)
      --arm <name>         override every rule's state arm: ${ARMS.join(" | ")}
      --group <how>        file (default) | rule | auto -- see below
      --rule-batch-cap <n> subjects per rule-axis request (default ${DEFAULT_RULE_BATCH_CAP})
      --explain            after the verdicts, ask each finding which of its
                           rule's explain: labels names why (one extra
                           request per batch with findings; nothing under a
                           cutoff is asked)
      --loose [n]          also list the band under each cutoff -- at or over
                           the rule's loose: floor, else half its cutoff -- for
                           a reader, closest to the cutoff first, at most n.
                           Never a finding: does not count, does not fail. Free.
      --explain-schedule   print the axis chosen per rule, and why
      --threshold <rule=n> override one cutoff (repeatable); an answer at or
                           above it is a finding; rust/<rule>=n for one language
      --at <rule=n>        deprecated alias for --threshold
      --unsure-below <n>   confidence under which a finding is worded as a question
      --base <ref>         review against a merge base (e.g. --base main)
      --staged             review: only staged changes; commits: the index, as
                           one change, in place of a range -- both as a pre-commit
                           hook would run them; hooks.precommit selects their rules
      --fail-on <severity> exit 1 only for findings at or above hint | info |
                           warning | error (default: any finding)
      --format <fmt>       pretty | json | github | sarif
      --json               --format json: one JSON document on stdout, for every
                           command; what a reader would be told goes to stderr
      --concurrency <n>    most requests in flight at once (default ${DEFAULT_CONCURRENCY}; a 429 narrows it)
      --batch-size <n>     subjects per request (default ${DEFAULT_BATCH_SIZE})
      --repeat <n>         calibrate: how many times to re-ask (default 3)
      --labels <path>      calibrate or replay: labeled corpus JSON, to fit cutoffs
      --record <path>      write a replayable run record
      --policy-ref <ref>   read change-review instructions from this approved commit
      --repository <id>    scan: repository in owner/name form
      --run-id <id>        scan: dispatcher-assigned run identity
      --namespace <id>     scan: tenant cache namespace (required)
      --source-sha <sha>   scan: expected HEAD (defaults to the current commit)
      --model-revision <id> scan: immutable model deployment identity for cache reuse
      --max-candidates <n> scan: limit output; omissions make the scan partial
      --model <id>         Jev model (default: ${DEFAULT_MODEL}), openrouter:<id>,
                           google:gemini-decision-1, google:gemini-decision-2,
                           or google-cloud:gemini-decision-2
      --force              ignore cached verdicts
      --accept             eval: run, then make that run the baseline
      --accept-last        eval: make the previous run (last.json) the baseline, no requests
      --replay             eval: re-score each baseline at the current cutoffs, no requests
      --compare            eval: the two positional records, scored at their own cutoffs
      --dry-run            plan and price the run without asking anything;
                           auto without config shows metadata before rule selection
      --show-missing       list subjects that got no verdict
      --summary            the findings counted by rule, and by file densest first
      --exclude <path>     a path under the roots whose files are never judged, or a
                           glob such as '**/*.gen.ts' (repeatable; \`exclude:\` in the config)
      --show-subjects      with --dry-run: list every subject the matchers found,
                           with its node kind and captures -- the free way to
                           see what a rule would ask about, and about what
      --no-color           plain output
      --quiet              findings only

batching:
  The axis moves verdicts, and most of that is the CUTOFF, not the axis. On
  this repository's corpus, 276 subjects, the two axes disagree on 1.4% of
  decisions. Judged at the shipped cutoffs -- which were fitted on the file
  axis -- the rule axis loses 1 true positive and gains 1 false positive.
  Refit on its own answers it recovers most of that, and what is left is 1
  fewer true positive and 2 more false positives out of 276: a real direction
  on too few events to size. So the accurate axis is the default, the cheap one
  is opt-in, and switching axis means re-fitting.

  --group file   DEFAULT. One state per file: the file's source, then every
                 match in it. The source is amortised over the matches, so a
                 dense rule is cheap and a rule matching once in a large file
                 pays for the whole file.
  --group rule   One state per rule: only what the matcher caught, from any
                 number of files. Far fewer requests -- 3.3x fewer planned on
                 tokio at the default cap -- and no file ever sent whole, at
                 the cost of accuracy above and of a cutoff that has to be
                 refitted. It carries a match's enclosing function only where the
                 match is a FRAGMENT inside one, so a rule matching whole
                 functions gets no context and lands on "bare".
                 Switching axis also invalidates every cached verdict, because
                 the axis is part of the cache key.
  --group auto   Cost both axes per rule before asking anything, and pick the
                 cheaper. Opt in when the token bill matters more than the
                 false-positive rate, and re-run "jev-lint calibrate" afterwards,
                 because a cutoff fitted on one axis is not fitted for the
                 other. --explain-schedule shows what it decided and why.

  A rule can pin its axis with "axis: file" or "axis: rule", which the
  scheduler will not overrule. Pin any rule whose cutoff you calibrated.

environment:
  ${API_KEY_VARS[0]}         key for the direct TypeSafe API
  ${API_KEY_VARS[1]}       accepted as a fallback
  ${BASE_URL_VARS[0]}        override the API endpoint
  JEV_LINT_CACHE           verdict cache path ("none" to disable; --cache takes precedence)
  JEV_LINT_MODEL           override the model
  OPENROUTER_API_KEY       offer OpenRouter for default Jev; select openrouter:<id> explicitly in CI
  GEMINI_API_KEY           Google AI Studio key for google: models
  JEV_LINT_GOOGLE_CLOUD_PROJECT  Google Cloud project ID for Decision 2
  JEV_LINT_GOOGLE_ACCESS_TOKEN   Service account access token for Google Cloud (default: gcloud ADC)
  JEV_LINT_AST_GREP        path to an ast-grep binary

  A flag beats .jev-lint.yaml, and the file beats these defaults. The API key
  is read from the environment only -- never from the config file, which
  belongs in version control.
`;

export function parseArgs(argv: string[], { color }: { color: boolean }): Options {
  const opts: Omit<Options, "model" | "ruleSettings" | "at"> & {
    model: string | null;
    ruleSettings: Record<string, RuleSetting> | null;
    at: Record<string, number>;
  } = {
    yes: false,
    initIntrospect: false,
    introspectWrite: false,
    documentManifest: null,
    ledger: null,
    resample: false,
    artifact: null, acceptedBaseline: null, output: null, scopeId: null, relationInput: null, relationOptions: null, explainScope: false,
    policyRef: null,
    repository: null, runId: null, namespace: null, sourceSha: null, maxCandidates: null, modelRevision: null,
    rules: [],
    rulesAreShipped: false,
    ruleSettings: null,
    languages: {},
    retry: 1,
    config: null,
    baseUrl: null,
    cache: DEFAULT_CACHE_PATH,
    arm: null,
    group: "file",
    ruleBatchCap: DEFAULT_RULE_BATCH_CAP,
    explainSchedule: false,
    explain: false,
    loose: null,
    at: {},
    deprecatedAt: false,
    unsureBelow: null,
    failOn: null,
    preCommit: false,
    prePush: false,
    cloudHook: false,
    file: null,
    squash: false,
    message: null,
    messageFile: null,
    apiDoc: null,
    workflowsOnly: false,
    apiLayout: null,
    accept: false,
    acceptLast: false,
    replay: false,
    compare: false,
    base: null,
    staged: false,
    format: "pretty",
    concurrency: DEFAULT_CONCURRENCY,
    batchSize: DEFAULT_BATCH_SIZE,
    repeat: 3,
    labels: null,
    record: null,
    model: null,
    force: false,
    dryRun: false,
    showMissing: false,
    summary: false,
    showSubjects: false,
    color,
    quiet: false,
    paths: [],
    exclude: [],
  };
  const need = (i: number, flag: string): string => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i + 1]!;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case "-R":
      case "--rules":
        opts.rules.push(need(i, a));
        i += 1;
        break;
      case "-r":
      case "--retry":
        opts.retry = Number(need(i, a));
        i += 1;
        break;
      case "--config":
        opts.config = need(i, a);
        i += 1;
        break;
      case "--no-config":
        opts.config = "none";
        break;
      case "--base-url":
        opts.baseUrl = need(i, a);
        i += 1;
        break;
      case "-c":
      case "--cache":
        opts.cache = need(i, a);
        i += 1;
        break;
      case "--arm":
        opts.arm = need(i, a) as StateArm;
        i += 1;
        break;
      case "--group":
        opts.group = need(i, a) as GroupMode;
        i += 1;
        break;
      case "--rule-batch-cap":
        opts.ruleBatchCap = Number(need(i, a));
        i += 1;
        break;
      case "--explain":
        opts.explain = true;
        break;
      case "--loose": {
        // An optional count: `--loose 20` caps the band, `--loose` alone
        // lists all of it. The next argument is the count only if it is one.
        const next = argv[i + 1];
        if (next !== undefined && /^\d+$/.test(next)) {
          opts.loose = Number(next);
          i += 1;
        } else {
          opts.loose = Infinity;
        }
        break;
      }
      case "--explain-schedule":
        opts.explainSchedule = true;
        break;
      case "--threshold":
      case "--at": {
        const v = need(i, a);
        const eq = v.lastIndexOf("=");
        if (eq < 1) throw new Error(`${a} needs rule=number, got ${v}`);
        const n = Number(v.slice(eq + 1));
        if (!Number.isFinite(n)) throw new Error(`${a} ${v}: not a number`);
        opts.at[v.slice(0, eq)] = n;
        if (a === "--at") opts.deprecatedAt = true;
        i += 1;
        break;
      }
      case "--unsure-below":
        opts.unsureBelow = Number(need(i, a));
        i += 1;
        break;
      case "--fail-on": {
        const v = need(i, a);
        if (!(SEVERITIES as readonly string[]).includes(v)) {
          throw new Error(`--fail-on must be one of ${SEVERITIES.join(", ")} (got ${v})`);
        }
        opts.failOn = v as Severity;
        i += 1;
        break;
      }
      case "--pre-push":
        opts.prePush = true;
        break;
      case "--file":
        opts.file = need(i, a);
        i += 1;
        break;
      case "--squash":
        opts.squash = true;
        break;
      case "--message":
        opts.message = need(i, a);
        i += 1;
        break;
      case "--workflows-only": opts.workflowsOnly = true; break;
      case "--api-layout": opts.apiLayout = need(i++, a); break;
      case "--api-doc": opts.apiDoc = need(i++, a); break;
      case "--message-file":
        opts.messageFile = need(i, a);
        i += 1;
        break;
      case "--pre-commit":
        opts.preCommit = true;
        break;
      case "--cloud-hook":
        opts.cloudHook = true;
        break;
      case "--accept":
        opts.accept = true;
        break;
      case "--accept-last":
        opts.accept = true;
        opts.acceptLast = true;
        break;
      case "--replay":
        opts.replay = true;
        break;
      case "--compare":
        opts.compare = true;
        break;
      case "--base":
        opts.base = need(i, a);
        i += 1;
        break;
      case "--staged":
        opts.staged = true;
        break;
      case "--json":
        opts.format = "json";
        break;
      case "--artifact": opts.artifact = need(i++, a); break;
      case "--document-manifest": opts.documentManifest = need(i++, a); break;
      case "--ledger": opts.ledger = need(i++, a); break;
      case "--resample": opts.resample = true; break;
      case "--write": opts.introspectWrite = true; break;
      case "--introspect": opts.initIntrospect = true; break;
      case "--baseline": opts.acceptedBaseline = need(i++, a); break;
      case "--output": opts.output = need(i++, a); break;
      case "--scope-id": opts.scopeId = need(i++, a); break;
      case "--relation-input": opts.relationInput = need(i++, a); break;
      case "--relation-options": opts.relationOptions = need(i++, a); break;
      case "--explain-scope": opts.explainScope = true; break;
      case "--sarif": opts.format = "sarif"; break;
      case "--format":
        opts.format = need(i, a) as Options["format"];
        i += 1;
        break;
      case "--concurrency":
        opts.concurrency = Number(need(i, a));
        i += 1;
        break;
      case "--batch-size":
        opts.batchSize = Number(need(i, a));
        i += 1;
        break;
      case "--repeat":
        opts.repeat = Number(need(i, a));
        i += 1;
        break;
      case "--labels":
        opts.labels = need(i, a);
        i += 1;
        break;
      case "--record":
        opts.record = need(i, a);
        i += 1;
        break;
      case "--policy-ref":
        opts.policyRef = need(i++, a);
        break;
      case "--repository": opts.repository = need(i++, a); break;
      case "--run-id": opts.runId = need(i++, a); break;
      case "--namespace": opts.namespace = need(i++, a); break;
      case "--source-sha": opts.sourceSha = need(i++, a); break;
      case "--model-revision": opts.modelRevision = need(i++, a); break;
      case "--max-candidates": opts.maxCandidates = Number(need(i++, a)); break;
      case "--model":
        opts.model = need(i, a);
        i += 1;
        break;
      case "-y":
      case "--yes":
        opts.yes = true;
        break;
      case "--force":
        opts.force = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--show-missing":
        opts.showMissing = true;
        break;
      case "--summary":
        opts.summary = true;
        break;
      case "--exclude":
        opts.exclude.push(need(i, a));
        i += 1;
        break;
      case "--show-subjects":
        opts.showSubjects = true;
        break;
      case "--no-color":
        opts.color = false;
        break;
      case "--quiet":
        opts.quiet = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
        opts.paths.push(a);
    }
  }
  // With no -R, the sources are decided once the config's directory is
  // known: the shipped packs and the project's `.jev-lint/rules/`.
  opts.rulesAreShipped = opts.rules.length === 0;
  if (opts.arm && !STATE_ARMS.includes(opts.arm)) {
    throw new Error(`--arm must be one of ${ARMS.join(", ")}`);
  }
  if (!["pretty", "json", "github", "sarif"].includes(opts.format)) {
    throw new Error(`--format must be pretty, json, github or sarif`);
  }
  if (!GROUP_MODES.includes(opts.group)) {
    throw new Error(`--group must be ${GROUP_MODES.join(", ")}`);
  }
  if (!Number.isInteger(opts.ruleBatchCap) || opts.ruleBatchCap < 1) {
    throw new Error(`--rule-batch-cap must be a positive integer`);
  }
  if (!Number.isInteger(opts.retry) || opts.retry < 1) {
    throw new Error(`--retry must be a positive integer (1 asks once)`);
  }
  return opts;
}
