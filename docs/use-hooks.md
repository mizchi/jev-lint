# jev-lint as a git hook

Two hooks, two different questions.

| | what it judges | what it costs | `jev-lint init` |
| --- | --- | --- | --- |
| `pre-commit` | the staged diff against the file rules, and against the project's own instructions (`AGENTS.md`, falling back to `CLAUDE.md`) | a fraction of a cent per commit | `--pre-commit` |
| `pre-push` | each commit's message against its diff, and each commit's change against the project's instructions | a fraction of a cent per commit pushed | `--pre-push` |

Both print what they find. **Neither blocks**, until you decide one of your
rules has earned it. That is the whole posture: a probabilistic reviewer
that can fail a build is a probabilistic reviewer that gets switched off.

## Install

```bash
export TYPESAFE_API_KEY=...        # or TYPESAFEAI_API_KEY
npx -y jev-lint init --pre-commit
npx -y jev-lint init --pre-push
```

For [Google Cloud](reference.md#google-cloud), install either hook with
`--cloud-hook` to use the project-local CLI and the selected Cloud model.
Default hooks skip Cloud models and unset `JEV_LINT_GOOGLE_CLOUD_PROJECT`
and `JEV_LINT_GOOGLE_ACCESS_TOKEN` before starting `npx`.
Before exporting a short-lived token in a shell that runs older hooks,
review local changes and refresh each installed hook with `init` and
`--force`. Keep the token scoped to the review step in CI.

Each command writes a tracked hook at `.jev-lint/hooks/<name>` and a
shim at `<git hooks dir>/<name>`. Run `init` with `--cloud-hook` for each
hook in each worktree that should use Cloud. The installer saves the
approved script at `git rev-parse --git-path jev-lint-cloud-<name>`.
The shim runs that local copy with Cloud access only while the tracked
hook matches it byte for byte. An older or edited hook runs in API key
mode. Repositories sharing a hooks directory and linked worktrees keep
separate permissions. Reinstalling a hook without `--cloud-hook` and with
`--force` revokes its permission in the current worktree.

Both paths are asked of git (`git rev-parse --git-path hooks`, `git
rev-parse --show-toplevel`) rather than assumed to be `.git/hooks` and the
current directory, so a worktree's hooks land in the main repository and
`core.hooksPath` is honoured.

The **hook** -- `.jev-lint/hooks/<name>` -- is never overwritten without
`--force`; it is the file someone may have hand-edited.

In a fresh clone, `init` checks the tracked hook before installing the
missing **shim**. A hook that uses `--cloud-hook` requires the same flag at
install time. With that flag, `init` expects the generated Cloud hook. A
mismatch stops installation with exit 2. Review local edits before using
`--force` to regenerate the hook in the requested mode.

Use `--force` to refresh an older installation or change modes. It
regenerates the tracked hook and updates an unmodified jev-lint shim.
After replacing a shared older shim, repeat the Cloud installation in
each checkout that needs it. For a custom shim or a hook owned by another
manager, `init` leaves the file in place and prints the line to add.
Replace any previous Cloud line with the new one. It skips the review
if permission is absent or the tracked hook has changed.

For example, a default install prints the following command.

```
.git/hooks/pre-commit already exists and was left alone; add this line to it:
  "$(git rev-parse --show-toplevel)"/.jev-lint/hooks/pre-commit
```

Committing `.jev-lint/hooks/` means every clone gets the hook back the
moment someone there runs `jev-lint init --pre-commit` again -- no shared
hook-manager config to keep in sync, just a file in the tree.

## What each one does

### `pre-commit`

`.jev-lint/hooks/pre-commit` runs two checks against what is staged:

```sh
npx -y jev-lint review --staged --fail-on error
npx -y jev-lint commits --staged --fail-on error
```

Both calls select `hooks.precommit.rules` from `.jev-lint.yaml` when it is
present. Use `extends: true` to inherit top-level `rules:` and override or
add entries; use `extends: false` to run only the hook's entries. Without a
`hooks.precommit` section, the hook keeps using top-level `rules:`:

```yaml
rules:
  typescript/fn-name-promises: on
hooks:
  precommit:
    extends: true
    rules:
      git/diff-follows-instructions: on
      git/snapshot-change-justified: on  # project rule in .jev-lint/rules/git/
```

A project can define `git/snapshot-change-justified` as a `subject: change`
rule to review Vitest or Playwright snapshot changes against the diff that
produced them. At present a `subject: change` is built only when the staged
tree has an AGENTS.md or CLAUDE.md; a repository without either document
gets no change subject. The shipped `git/diff-follows-instructions` compares
the staged implementation with AGENTS.md, or CLAUDE.md when AGENTS.md is absent. A
`subject: commit` rule such as `git/commit-message-describes-diff` has no
message to inspect yet and produces no pre-commit subject; the pre-push
hook runs it after the commit exists. A misspelled or undefined rule id is a
configuration error, so the snapshot example needs a project rule file
before enabling it.
If the hook selects no `subject: change` rule, its `commits --staged` call
prints that it has no question and exits cleanly; file rules still run in
`review --staged`.

`review --staged` scans only the files the commit will contain and keeps
only the matches whose subject overlaps a changed line. `commits --staged`
asks the other question `--staged` can ask: does this change break an
instruction the repository wrote for itself, in AGENTS.md or, if absent, CLAUDE.md. On
a repository where `check` would cost dollars, each of these costs a
fraction of a cent, because almost nothing in a commit is a subject.

Two things to know about `--staged`:

- **`review --staged` judges a partially staged file as it is on disk.**
  Its matcher reads files, not the index, so a file you staged half of is
  judged whole. The finding may be about a line you did not stage.
  `commits --staged` does not share this: its subject is the diff itself,
  read from the index (`git diff --cached`), so it sees exactly what would
  be committed.
- **Untracked files are not in either one.** Both stay inside `git diff
  --cached`'s view. A new file you have not `git add`ed is invisible to the
  hook and will be judged by the next commit that adds it.

### `pre-push`

`.jev-lint/hooks/pre-push` runs:

```sh
npx -y jev-lint commits '@{upstream}..HEAD' --fail-on error
```

This is the other question: does each commit's message tell the truth about
its diff. One request per commit, and the verdict cache keys on the message
and the diff together, so amending a message re-asks and rebasing without
changing anything does not. A `commit`-subject rule and a `change`-subject
rule both run per commit off this one call -- with the shipped rules, that
is the message-vs-diff question above and the same AGENTS.md-first instruction
question `pre-commit` asks, now asked of every commit about to be pushed
rather than only what is staged right now.

`@{upstream}` is the current branch's upstream **as it is now**. A branch
that has never been pushed has none, and the hook steps aside rather than
block the first push of every branch. That means the first push of a branch
is never judged; the second one judges everything on it.

## When it does nothing

Both hooks exit 0 and say why, rather than failing, when:

- **The default hooks have no API key.** They check `TYPESAFE_API_KEY`,
  `TYPESAFEAI_API_KEY`, `OPENROUTER_API_KEY` and `GEMINI_API_KEY`.
- **Cloud hooks have no project** in `JEV_LINT_GOOGLE_CLOUD_PROJECT` or the
  selected model uses a different provider.
- **a request fails outright** -- offline, an expired key, a rate-limit
  storm, the service down. See below.
- **(pre-push only) the branch has no upstream yet.**
- **(both, at the shim) `.jev-lint/hooks/<name>` is missing or not
  executable.** A fresh clone, or one where the hook was deleted on
  purpose, can still commit and push.

All of these are deliberate. A hook that breaks committing for anyone who
has not set up an API key, or whose key has expired, or who cloned before
running `init`, is a hook the team removes.

## When it blocks

The hooks stop on configuration errors (exit 2). Cloud hooks also require
the local CLI when a project is set. For findings, the hooks use
`--fail-on error`. All shipped rules start below that severity.

To make a rule blocking, give it `error` in `.jev-lint.yaml` — after it has
earned it on your own code, not before:

```yaml
rules:
  typescript/comment-describes-declaration: { threshold: 0.7, severity: error }
```

Read [calibration](../.claude/skills/jev-lint/references/calibration.md)
before you do. About one finding in five was wrong on measured code, and a
rule at its shipped cutoff is fitted to *this* package's corpus, not yours.

Skip a hook once:

```bash
git commit --no-verify
git push --no-verify
```

Remove one by deleting `.jev-lint/hooks/<name>`; the shim left behind in
git's hooks directory exits 0 on its own once the file it looks for is gone.

## Exit codes

| | |
| --- | --- |
| 0 | clean, or nothing over `--fail-on` |
| 1 | something was reported at or above `--fail-on` |
| 2 | configuration error — a bad config, an unknown rule id, no range |
| 3 | request errors or missing/unusable verdicts, with no blocking findings; **this is not a clean run** |

### Exit 3 does not block the shipped hook

A run whose requests failed has no verdict about your code, and it must not
read as approval — hence 3 rather than 0:

```
$ jev-lint review --staged --fail-on error   # with an expired key
0 finding(s), 68 subject(s), 68 without a verdict
1 request(s) failed:
  src/instructions.ts (1 subject(s)): HTTP 401: ...
$ echo $?
3
```

git fails a hook on *any* non-zero exit, so a body that simply `exec`s the
command would let a failed request stop every commit -- offline, an expired
key, a rate-limit storm, the service down, all of them. The body `init`
writes checks the exit code itself and lets a 3 through while still
blocking on a real 1 or 2:

```sh
npx -y jev-lint review --staged --fail-on error
status=$?
if [ "$status" -ne 0 ] && [ "$status" -ne 3 ]; then
  exit "$status"
fi
```

The output still says `N without a verdict`, and that line is never noise:
it is how you know the run had nothing to say rather than nothing to
report.

## Hooks you already have

For husky, lefthook or another hook manager, install jev-lint locally
and run the CLI directly. Set `JEV_LINT_API_KEY_HOOK=1` in the hook to
use API keys and skip Cloud models. For Cloud review, omit that variable
and add `--cloud-hook` to each command. This applies to `review`, `commits`
and `run` with a commit or change rule, for example
`jev-lint run git/diff-follows-instructions --staged --cloud-hook`.

Git sets `GIT_PREFIX` for both hooks and shell aliases. When a command
could be either and the selected Cloud model is implicit, jev-lint exits
3 before sending. For a manual run through a Git alias, pass
`--model google-cloud:gemini-decision-2` explicitly.

```yaml
# lefthook.yml
pre-commit:
  commands:
    jev-lint:
      run: |
        export JEV_LINT_API_KEY_HOOK=1
        ./node_modules/.bin/jev-lint review --staged --fail-on error &&
        ./node_modules/.bin/jev-lint commits --staged --fail-on error
pre-push:
  commands:
    jev-lint:
      run: JEV_LINT_API_KEY_HOOK=1 ./node_modules/.bin/jev-lint commits '@{upstream}..HEAD' --fail-on error
```

```pkl
// Taskfile.pkl
hooks {
  ["pre-commit"] { "export JEV_LINT_API_KEY_HOOK=1 && ./node_modules/.bin/jev-lint review --staged --fail-on error && ./node_modules/.bin/jev-lint commits --staged --fail-on error" }
  ["pre-push"] { "JEV_LINT_API_KEY_HOOK=1 ./node_modules/.bin/jev-lint commits '@{upstream}..HEAD' --fail-on error" }
}
```

```json
// package.json, with husky
{ "scripts": { "lint:jev": "JEV_LINT_API_KEY_HOOK=1 jev-lint review --staged --fail-on error" } }
```

These examples propagate exit 3 to the hook manager. To allow a commit
or push with missing verdicts, handle `$?` after each invocation as in
the generated hook.

## Making it cheaper, or quieter

**Narrow the rules.** A config with no `rules:` runs nothing; the starter
`jev-lint init` writes lists every shipped rule, which is a catalogue to
prune, not a recommendation. Hooks are where an over-broad list is felt.

**Narrow the paths.** `files:` in `.jev-lint.yaml` applies to `review` too:
the hook scans only the changed files under those paths.

**Check the price before you feel it.** `--dry-run` makes no request:

```bash
git add -A && npx -y jev-lint review --staged --dry-run
npx -y jev-lint commits --staged --dry-run
npx -y jev-lint commits '@{upstream}..HEAD' --dry-run
```

**Suppress what you have judged.** Any comment syntax, first thing on the
line:

```ts
// jev-lint-ignore-next-line fn-name-promises
// jev-lint-ignore-file
```

A suppressed subject is never sent, so it also saves its tokens. Every run
prints how many were skipped, and calls out a suppression naming a rule id
that does not exist.

**Keep the cache.** `.jev-lint/verdicts/` by default. A subject whose
text and rule have not changed is not re-asked, which is most of a second
commit touching the same file. Do not commit it; it is a cache, not a
baseline of accepted findings.

## Hooks are not CI

A hook judges what one person is about to do, on their machine, with their
API key. CI judges what arrives on the branch, once, for everyone:

```yaml
- run: npx -y jev-lint review --base "$GITHUB_BASE_REF" --format github
  env:
    TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

`--format github` annotates the diff. It emits `warning` unless the rule
says `severity: error`, which is the same default the hooks have.

Use both, or use CI alone. The argument for the hook is that a finding
about a comment you just wrote is worth more while you still remember
writing it. The argument against is that it spends someone else's money on
every commit.

<!-- jev-lint-ignore-next-line section-opens-with-an-agenda -->
## See also

- [reference.md](reference.md) — every flag, every config key
- [the jev-lint skill](../.claude/skills/jev-lint/SKILL.md) — writing rules,
  judging findings
- [calibration](../.claude/skills/jev-lint/references/calibration.md) —
  before you give a rule `severity: error`
