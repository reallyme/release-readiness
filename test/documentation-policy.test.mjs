// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { assertDocumentationArtifactPaths, assertDocumentationPolicy, DOCUMENTATION_POLICY, DocumentationPolicyError } from "../scripts/documentation-policy.mjs";
import { assertPushPrivacy, checkNpmPublication, checkPublication, installPrivacyHooks, LOCAL_ONLY_RULES } from "../scripts/repository-privacy.mjs";

const cli = fileURLToPath(new URL("../scripts/documentation-policy.mjs", import.meta.url));
const code = (expected) => (error) => error instanceof DocumentationPolicyError && error.code === expected;
const entry = (path, overrides = {}) => ({ path, kind: "reference", purpose: "Describe the supported public API and compatibility guarantees.", ...overrides });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "reallyme-documentation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env, GITHUB_ACTIONS: "", GITHUB_EVENT_NAME: "", GITHUB_EVENT_PATH: "", GITHUB_REF: "", GITHUB_SHA: "",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "no-global-config"),
  };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete env[key];
  const run = (...args) => spawnSync("git", ["-c", "user.name=ReallyMe Test", "-c", "user.email=test@really.me", ...args], {
    cwd: root, env, encoding: "utf8", timeout: 15_000,
  });
  const git = (...args) => { const result = run(...args); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  const write = (path, contents) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), contents); };
  const policy = (...documents) => write(DOCUMENTATION_POLICY, JSON.stringify({ schema: 1, documents }));
  const check = (options = {}) => assertDocumentationPolicy({ root, env, ...options });
  git("init", "--quiet", "--initial-branch=main");
  write(".gitignore", `${LOCAL_ONLY_RULES.join("\n")}\ndist/\n`);
  git("add", ".gitignore");
  return { root, env, run, git, write, policy, check };
}

function strictFixture(t, options = {}) {
  const setup = fixture(t);
  const configure = (fields = {}) => setup.write(DOCUMENTATION_POLICY, JSON.stringify({
    schema: 1, documents: [], requireApproval: true, ...options, ...fields,
  }));
  setup.write("README.md", "# Public library\n\nSupported operations.\n");
  configure();
  setup.git("add", ".");
  setup.git("commit", "--quiet", "-m", "Reviewed documentation policy");
  return { ...setup, configure, base: setup.git("rev-parse", "HEAD") };
}

test("conventional public documents pass and custom guides need a concrete declared purpose", (t) => {
  const { write, check, policy } = fixture(t);
  for (const path of ["README.md", "packages/swift/README.md", "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md", "LICENSE-MIT"]) {
    write(path, "# Public library\n\nSupported interfaces and usage.\n");
  }
  write("CMakeLists.txt", "project(example)\n");
  assert.equal(check(), 6);
  write("docs/api.md", "# Public API\n\nSupported operations.\n");
  assert.throws(check, code("PUBLIC_DOCUMENTATION_PURPOSE_REQUIRED"));
  policy(entry("docs/api.md"));
  assert.equal(check(), 7);
});

test("untracked, nested, dated and case-varied task artifacts are rejected", (t) => {
  const { write, check, root, env } = fixture(t);
  for (const path of ["docs/dependency-security.md", "nested/TASK_SUMMARY.md", "docs/2026-11-19-audit-report.md", "notes/handoff.txt"]) {
    write(path, "# Temporary findings\n");
    assert.throws(check, code("TRANSIENT_DOCUMENTATION_ARTIFACT"));
    rmSync(join(root, path));
  }
});

test("a guide declaration cannot relabel a task report or dependency security dump", (t) => {
  const { write, check, policy, root, env } = fixture(t);
  write("docs/dependency-security.md", "# Dependency security review\n");
  policy(entry("docs/dependency-security.md", { kind: "guide" }));
  assert.throws(check, code("TRANSIENT_DOCUMENTATION_ARTIFACT"));
  rmSync(join(root, "docs/dependency-security.md"));
  policy(entry("docs/overview.md"));
  for (const contents of [
    "# Dependency security review\n",
    "\uFEFF<!-- copyright -->\n\n# Task summary\n",
    "Review findings\n===============\n",
    "<h1>Implementation notes</h1>\n",
    "= Dependency security review\n",
    "---\ntitle: API reference\n---\n# Dependency security review\n",
    "---\ntitle: 'Task summary'\n---\n# Public API\n",
  ]) {
    write("docs/overview.md", contents);
    assert.throws(check, code("TRANSIENT_DOCUMENTATION_CONTENT"));
  }
});

test("normal guides, later audit sections and fenced report examples are preserved", (t) => {
  const { write, check, policy } = fixture(t);
  policy(entry("docs/api.md"));
  for (const contents of [
    "# Public API\n\n## Audit findings\nExplain how consumers read diagnostics.\n",
    "```md\n# Task summary\n```\n\n# Public API\n",
    "~~~md\n# Dependency security review\n~~~\n\n# Public API\n",
    "---\ntitle: API reference\n---\n# Public API\n",
    "<!-- SPDX notice -->\n# Public API\n\nUse the documented operations.\n",
  ]) { write("docs/api.md", contents); assert.equal(check(), 1); }
});

test("declarations reject wildcards, stale paths, duplicates, vague purposes and unknown roles", (t) => {
  const { write, policy, check } = fixture(t);
  write("docs/api.md", "# Public API\n");
  for (const [documents, expected] of [
    [[entry("docs/*.md")], "INVALID_DOCUMENTATION_DECLARATION"],
    [[entry("../outside.md")], "INVALID_DOCUMENTATION_DECLARATION"],
    [[entry("docs/missing.md")], "STALE_DOCUMENTATION_DECLARATION"],
    [[entry("docs/api.md"), entry("docs/api.md")], "DUPLICATE_DOCUMENTATION_DECLARATION"],
    [[entry("docs/api.md", { purpose: "documentation" })], "INVALID_DOCUMENTATION_DECLARATION"],
    [[entry("docs/api.md", { kind: "task-report" })], "INVALID_DOCUMENTATION_DECLARATION"],
    [[entry("docs/api.md", { skip: true })], "INVALID_DOCUMENTATION_DECLARATION"],
  ]) { policy(...documents); assert.throws(check, code(expected)); }
  write(DOCUMENTATION_POLICY, "{invalid");
  assert.throws(check, code("INVALID_DOCUMENTATION_POLICY"));
  write(DOCUMENTATION_POLICY, JSON.stringify({ schema: 1, documents: [], skip: true }));
  assert.throws(check, code("INVALID_DOCUMENTATION_POLICY"));
});

test("malformed comment input preserves title checks without repeated delimiter scans", (t) => {
  const { write, check } = fixture(t);
  const malformed = "<!--".repeat(100_000);
  write("README.md", `# Public API\n\n${malformed}`);
  assert.equal(check(), 1);
  write("README.md", `# Task summary\n\n${malformed}`);
  assert.throws(check, code("TRANSIENT_DOCUMENTATION_CONTENT"));
});

test("Git-ignored local notes remain local and do not need public documentation declarations", (t) => {
  const { write, check } = fixture(t);
  write(".local/task-report.md", "# Task summary\n");
  write(".build/handoff-notes.md", "# Handoff notes\n");
  assert.equal(check(), 0);
});

test("commit checks read staged document and policy bytes rather than unstaged replacements", (t) => {
  const { write, policy, check, git } = fixture(t);
  write("docs/api.md", "# Public API\n");
  policy(entry("docs/api.md"));
  git("add", ".");
  write("docs/api.md", "# Task summary\n");
  assert.equal(check({ staged: true }), 1);
  assert.throws(check, code("TRANSIENT_DOCUMENTATION_CONTENT"));
  git("add", "docs/api.md");
  write("docs/api.md", "# Public API\n");
  assert.throws(() => check({ staged: true }), code("TRANSIENT_DOCUMENTATION_CONTENT"));
  git("add", "docs/api.md");
  policy();
  assert.equal(check({ staged: true }), 1);
  assert.throws(check, code("PUBLIC_DOCUMENTATION_PURPOSE_REQUIRED"));
});

test("partial commit indexes are respected and CI cannot inject an untracked approval policy", (t) => {
  const { root, env, write, check, policy, git } = fixture(t);
  write("README.md", "# Library\n");
  git("add", ".");
  const alternate = join(root, ".git/partial-index");
  copyFileSync(join(root, ".git/index"), alternate);
  write("task-summary.md", "# Task summary\n");
  git("add", "task-summary.md");
  assert.equal(check({ staged: true, env: { ...env, GIT_INDEX_FILE: alternate } }), 1);
  rmSync(join(root, "task-summary.md")); git("rm", "--cached", "task-summary.md");
  write("docs/api.md", "# Public API\n"); policy(entry("docs/api.md"));
  git("add", "docs/api.md");
  assert.throws(() => check({ env: { ...env, GITHUB_ACTIONS: "true" } }), code("DOCUMENTATION_POLICY_MUST_BE_TRACKED"));
  git("add", DOCUMENTATION_POLICY);
  assert.equal(check({ env: { ...env, GITHUB_ACTIONS: "true" } }), 2);
});

test("symlinks, invalid UTF-8 and oversized documents fail without leaking document bodies", (t) => {
  const { root, env, write, check, git } = fixture(t);
  write("data.bin", "private fixture content\n");
  symlinkSync(join(root, "data.bin"), join(root, "README.md"));
  assert.throws(check, code("DOCUMENTATION_MUST_BE_REGULAR"));
  git("add", "README.md");
  assert.throws(() => check({ staged: true }), code("DOCUMENTATION_MUST_BE_REGULAR"));
  rmSync(join(root, "README.md"));
  write("README.md", Buffer.from([0xff, 0xfe]));
  assert.throws(check, code("INVALID_DOCUMENTATION_ENCODING"));
  write("README.md", Buffer.alloc(4_194_305, 65));
  assert.throws(check, code("DOCUMENTATION_TOO_LARGE"));
});

test("the real installed pre-commit hook blocks force-added reports and renamed README reports", (t) => {
  const { root, env, write, git, run } = fixture(t);
  git("commit", "--quiet", "-m", "Public baseline");
  installPrivacyHooks({ root, env });
  write("task-report.md", "# Task summary\n"); git("add", "-f", "task-report.md");
  const report = run("commit", "--quiet", "-m", "Attempt report commit");
  assert.notEqual(report.status, 0); assert.match(report.stderr, /TRANSIENT_DOCUMENTATION_ARTIFACT/u);
  git("rm", "--cached", "task-report.md"); rmSync(join(root, "task-report.md"));
  write("README.md", "# Task summary\n"); git("add", "README.md");
  const renamed = run("commit", "--quiet", "-m", "Attempt renamed report commit");
  assert.notEqual(renamed.status, 0); assert.match(renamed.stderr, /TRANSIENT_DOCUMENTATION_CONTENT/u);
  assert.equal(git("log", "-1", "--format=%s"), "Public baseline");
});

test("the real pre-push hook rejects a report added then removed from an existing README", (t) => {
  const { root, env, write, git, run } = fixture(t);
  write("README.md", "# Library\n"); git("add", "README.md"); git("commit", "--quiet", "-m", "Public baseline");
  installPrivacyHooks({ root, env });
  write("README.md", "# Task summary\n"); git("add", "README.md");
  git("-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "Bypass local check");
  write("README.md", "# Library\n"); git("add", "README.md"); git("commit", "--quiet", "-m", "Restore public guide");
  const remote = join(root, ".git/test-remote.git"); git("init", "--bare", "--quiet", remote);
  const pushed = run("push", remote, "HEAD:refs/heads/main");
  assert.notEqual(pushed.status, 0); assert.match(pushed.stderr, /TRANSIENT_DOCUMENTATION_CONTENT/u);
  const refs = spawnSync("git", ["--git-dir", remote, "show-ref"], { env, encoding: "utf8" });
  assert.equal(refs.status, 1);
});

test("publication blocks report filenames even inside ignored generated npm and ZIP contents", (t) => {
  const { root, env, write, git } = fixture(t);
  write("package.json", JSON.stringify({ name: "documentation-fixture", version: "1.0.0", files: ["dist/"] }));
  write("dist/task-summary.md", "# Task summary\n"); git("add", "package.json");
  assert.throws(() => checkNpmPublication({ root, env }), code("TRANSIENT_DOCUMENTATION_ARTIFACT"));
  const archive = join(root, "publication.zip");
  const zip = spawnSync("python3", ["-c", "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as archive: archive.writestr('package/task-report.md', '# Task summary')", archive], { encoding: "utf8" });
  assert.equal(zip.status, 0, zip.stderr);
  assert.throws(() => checkPublication({ root, env, artifact: archive }), code("TRANSIENT_DOCUMENTATION_ARTIFACT"));
  assert.doesNotThrow(() => assertDocumentationArtifactPaths(["README.md", "dist/api.js", "META-INF/LICENSE.txt"]));
  assert.throws(() => assertDocumentationArtifactPaths([null]), code("INVALID_DOCUMENTATION_PATH"));
});

test("publication checks opening titles in generated documents and nested archives", (t) => {
  const { root, env, write, git } = fixture(t);
  write("package.json", JSON.stringify({ name: "documentation-fixture", version: "1.0.0", files: ["dist/"] }));
  git("add", "package.json");
  write("dist/README.md", "# Task summary\n\nPrivate fixture body.\n");
  assert.throws(() => checkNpmPublication({ root, env }), code("TRANSIENT_DOCUMENTATION_CONTENT"));
  assert.throws(() => checkPublication({ root, env, artifact: "dist" }), code("TRANSIENT_DOCUMENTATION_CONTENT"));
  write("dist/README.md", "# Library API\n\nSupported operations.\n");
  assert.doesNotThrow(() => checkNpmPublication({ root, env }));
  assert.doesNotThrow(() => checkPublication({ root, env, artifact: "dist" }));
  const archive = join(root, "dist/publication.zip");
  const zip = spawnSync("python3", ["-c", `import io,sys,tarfile,zipfile
data=b'# Task summary\\nPrivate fixture body.\\n'
inner=io.BytesIO()
with tarfile.open(fileobj=inner, mode='w:gz') as archive:
    item=tarfile.TarInfo('package/README.md'); item.size=len(data)
    archive.addfile(item, io.BytesIO(data))
with zipfile.ZipFile(sys.argv[1], 'w') as archive:
    archive.writestr('package.tgz', inner.getvalue())`, archive], { encoding: "utf8" });
  assert.equal(zip.status, 0, zip.stderr);
  assert.throws(() => checkPublication({ root, env, artifact: archive }), code("TRANSIENT_DOCUMENTATION_CONTENT"));
  rmSync(archive);
  write("dist/README.md", Buffer.alloc(4_194_305, 65));
  assert.throws(() => checkNpmPublication({ root, env }), code("DOCUMENTATION_TOO_LARGE"));
  assert.throws(() => checkPublication({ root, env, artifact: "dist" }), (error) => error.code === "ARTIFACT_INSPECTION_FAILED");
});

test("standalone and symlinked CLI entry points reject reports with fixed codes and paths only", (t) => {
  const { root, env, write } = fixture(t);
  write("README.md", "# Task summary\n\nPrivate fixture body must stay out of diagnostics.\n");
  const link = join(root, "documentation-check"); symlinkSync(cli, link);
  for (const path of [cli, link]) {
    const result = spawnSync(process.execPath, [path], { cwd: root, env, encoding: "utf8" });
    assert.equal(result.status, 1); assert.match(result.stderr, /TRANSIENT_DOCUMENTATION_CONTENT/u);
    assert.doesNotMatch(result.stderr, /Private fixture body/u);
  }
  const unsupported = spawnSync(process.execPath, [cli, "--skip"], { cwd: root, env, encoding: "utf8" });
  assert.equal(unsupported.status, 1); assert.match(unsupported.stderr, /UNSUPPORTED_ARGUMENTS/u);
});

test("strict mode permits existing edits but blocks new conventional documents and self-declared guides", (t) => {
  const { write, check, configure, git, root } = strictFixture(t);
  write("README.md", "# Public library\n\nUpdated usage.\n");
  assert.equal(check(), 1);
  for (const path of ["packages/swift/README.md", "SECURITY.md", "guide.MDX", "docs/guide.rst"]) {
    write(path, "# Public interfaces\n");
    configure({ documents: path.includes("guide") ? [entry(path)] : [] });
    assert.throws(check, code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
    git("add", ".");
    assert.throws(() => check({ staged: true }), code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
    git("rm", "--cached", path); rmSync(join(root, path));
  }
});

test("new-document approvals must precede the change and match an exact path", (t) => {
  const { write, check, configure, git } = strictFixture(t, { approvedAdditions: [entry("packages/swift/README.md")] });
  write("packages/swift/README.md", "# Swift SDK\n");
  assert.equal(check(), 2);
  write("packages/kotlin/README.md", "# Kotlin SDK\n");
  configure({ approvedAdditions: [entry("packages/swift/README.md"), entry("packages/kotlin/README.md")] });
  git("add", ".");
  assert.throws(check, code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
  assert.throws(() => check({ staged: true }), code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
});

test("strict mode cannot be disabled or deleted alongside new documentation", (t) => {
  const { configure, root, check, write } = strictFixture(t);
  configure({ requireApproval: false });
  assert.throws(check, code("DOCUMENTATION_APPROVAL_POLICY_WEAKENED"));
  rmSync(join(root, DOCUMENTATION_POLICY));
  // The index still contains the policy, so stage its removal for a valid tree.
  const removed = spawnSync("git", ["rm", "--cached", DOCUMENTATION_POLICY], { cwd: root, encoding: "utf8" });
  assert.equal(removed.status, 0, removed.stderr);
  write("nested/README.md", "# Public SDK\n");
  assert.throws(check, code("DOCUMENTATION_APPROVAL_POLICY_WEAKENED"));
});

test("approval configuration rejects null lists, glob paths, duplicates and transient reports", (t) => {
  const { configure, check } = strictFixture(t);
  for (const [fields, expected] of [
    [{ requireApproval: "true" }, "INVALID_DOCUMENTATION_POLICY"],
    [{ approvedAdditions: null }, "INVALID_DOCUMENTATION_POLICY"],
    [{ generatedDocuments: {} }, "INVALID_DOCUMENTATION_POLICY"],
    [{ approvedAdditions: [entry("docs/*.md")] }, "INVALID_DOCUMENTATION_DECLARATION"],
    [{ generatedDocuments: [entry("docs/api.md"), entry("docs/api.md")] }, "DUPLICATE_DOCUMENTATION_DECLARATION"],
    [{ generatedDocuments: [entry("docs/task-report.md")] }, "TRANSIENT_DOCUMENTATION_ARTIFACT"],
  ]) { configure(fields); assert.throws(check, code(expected)); }
});

test("Actions uses the PR, push and merge-group base instead of candidate self-approvals", (t) => {
  const { root, env, base, configure, write, git, check } = strictFixture(t);
  configure({ approvedAdditions: [entry("nested/README.md")] });
  write("nested/README.md", "# Public SDK\n");
  git("add", "."); git("commit", "--quiet", "-m", "Unchecked addition fixture");
  const eventPath = join(root, ".git/event.json");
  for (const [name, event] of [
    ["pull_request", { pull_request: { base: { sha: base } } }],
    ["push", { before: base }],
    ["merge_group", { merge_group: { base_sha: base } }],
  ]) {
    writeFileSync(eventPath, JSON.stringify(event));
    const ciEnv = { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: name, GITHUB_EVENT_PATH: eventPath };
    assert.throws(() => check({ env: ciEnv }), code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
  }
  writeFileSync(eventPath, "{}");
  assert.throws(() => check({ env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventPath } }),
    code("DOCUMENTATION_BASE_REQUIRED"));
  writeFileSync(eventPath, "{invalid");
  assert.throws(() => check({ env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventPath } }),
    code("INVALID_DOCUMENTATION_EVENT"));
});

test("manual and tag runs use the default branch policy, and base-policy removal still fails in CI", (t) => {
  const { root, env, base, configure, write, git, check } = strictFixture(t);
  git("update-ref", "refs/remotes/origin/main", base);
  configure({ approvedAdditions: [entry("README-new.md")] });
  write("README-new.md", "# Public SDK\n");
  // Custom names still need a public-purpose declaration.
  configure({ approvedAdditions: [entry("README-new.md")], documents: [entry("README-new.md")] });
  git("add", "."); git("commit", "--quiet", "-m", "Candidate branch fixture");
  const eventPath = join(root, ".git/event.json");
  writeFileSync(eventPath, JSON.stringify({ repository: { default_branch: "main" }, before: "0".repeat(40) }));
  for (const [name, ref] of [["workflow_dispatch", "refs/heads/topic"], ["push", "refs/tags/v1.0.0"]]) {
    assert.throws(() => check({ env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: name, GITHUB_REF: ref, GITHUB_EVENT_PATH: eventPath } }),
      code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
  }
  configure({ requireApproval: false, documents: [entry("README-new.md")] });
  writeFileSync(eventPath, JSON.stringify({ before: base }));
  assert.throws(() => check({ env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventPath } }),
    code("DOCUMENTATION_APPROVAL_POLICY_WEAKENED"));
});

test("the installed hook blocks new READMEs, and push checks reject same-push approvals and removed additions", (t) => {
  const { root, env, base, configure, write, git, run } = strictFixture(t);
  installPrivacyHooks({ root, env });
  write("nested/README.md", "# Public SDK\n"); git("add", ".");
  const result = run("commit", "--quiet", "-m", "Unapproved addition fixture");
  assert.notEqual(result.status, 0); assert.match(result.stderr, /NEW_DOCUMENTATION_APPROVAL_REQUIRED/u);
  configure({ approvedAdditions: [entry("nested/README.md")] }); git("add", ".");
  git("-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "Unchecked addition fixture");
  git("rm", "nested/README.md"); git("commit", "--quiet", "-m", "Remove addition fixture");
  const tip = git("rev-parse", "HEAD");
  assert.throws(() => assertPushPrivacy({ root, env, updates: `refs/heads/main ${tip} refs/heads/main ${base}\n` }),
    code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
});

test("a reviewed earlier approval allows commits and new branches", (t) => {
  const { root, env, base, write, git, run } = strictFixture(t, { approvedAdditions: [entry("nested/README.md")] });
  git("update-ref", "refs/remotes/origin/main", base);
  installPrivacyHooks({ root, env });
  write("nested/README.md", "# Public SDK\n"); git("add", ".");
  const committed = run("commit", "--quiet", "-m", "Approved public guide");
  assert.equal(committed.status, 0, committed.stderr);
  const tip = git("rev-parse", "HEAD");
  assert.equal(assertPushPrivacy({ root, env, updates: `refs/heads/main ${tip} refs/heads/main ${base}\n` }), 1);
  assert.doesNotThrow(() => assertPushPrivacy({ root, env, remote: "origin", updates: `refs/heads/topic ${tip} refs/heads/topic ${"0".repeat(40)}\n` }));
});

test("earlier feature-branch commits cannot grant approvals in push hooks or branch CI", (t) => {
  const { root, env, base, write, configure, git, check } = strictFixture(t);
  git("update-ref", "refs/remotes/origin/main", base);
  configure({ approvedAdditions: [entry("nested/README.md")] }); git("add", ".");
  git("commit", "--quiet", "-m", "Branch policy fixture");
  const previous = git("rev-parse", "HEAD");
  write("nested/README.md", "# Public SDK\n"); git("add", ".");
  git("commit", "--quiet", "-m", "Branch document fixture");
  const tip = git("rev-parse", "HEAD");
  assert.throws(() => assertPushPrivacy({ root, env, remote: "origin", updates: `refs/heads/topic ${tip} refs/heads/topic ${previous}\n` }),
    code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
  assert.throws(() => assertPushPrivacy({ root, env, remote: "unavailable", updates: `refs/heads/topic ${tip} refs/heads/topic ${previous}\n` }),
    code("DOCUMENTATION_PUSH_BASE_REQUIRED"));
  const eventPath = join(root, ".git/event.json");
  writeFileSync(eventPath, JSON.stringify({ before: previous, ref: "refs/heads/topic", repository: { default_branch: "main" } }));
  assert.throws(() => check({ env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/topic", GITHUB_EVENT_PATH: eventPath } }),
    code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
});

test("merging source work begun before strict-mode adoption preserves legitimate branch history", (t) => {
  const { root, env, write, git } = fixture(t);
  write("README.md", "# Public library\n"); git("add", ".");
  git("commit", "--quiet", "-m", "Public source baseline");
  git("checkout", "--quiet", "-b", "feature");
  write("library.js", "export const value = 1;\n"); git("add", ".");
  git("commit", "--quiet", "-m", "Public implementation");
  git("checkout", "--quiet", "main");
  write(DOCUMENTATION_POLICY, JSON.stringify({ schema: 1, documents: [], requireApproval: true }));
  git("add", "."); git("commit", "--quiet", "-m", "Require documentation approvals");
  const base = git("rev-parse", "HEAD");
  git("merge", "--quiet", "--no-ff", "-m", "Merge public implementation", "feature");
  const tip = git("rev-parse", "HEAD");
  assert.doesNotThrow(() => assertPushPrivacy({ root, env, updates: `refs/heads/main ${tip} refs/heads/main ${base}\n` }));
});

test("an intermediate disabled policy cannot hide unapproved documents removed before the push tip", (t) => {
  const { root, env, base, configure, write, git } = strictFixture(t);
  configure({ requireApproval: false });
  write("nested/README.md", "# Public SDK\n"); git("add", ".");
  git("commit", "--quiet", "-m", "Unchecked document fixture");
  git("rm", "nested/README.md"); configure(); git("add", ".");
  git("commit", "--quiet", "-m", "Restore strict policy fixture");
  const tip = git("rev-parse", "HEAD");
  assert.throws(() => assertPushPrivacy({ root, env, updates: `refs/heads/main ${tip} refs/heads/main ${base}\n` }),
    code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
});

test("manual CI ignores a candidate local branch when the default remote-tracking ref is absent", (t) => {
  const { root, env, base, configure, write, git, check } = strictFixture(t);
  const remote = join(root, ".git/remote.git");
  git("init", "--quiet", "--bare", remote); git("remote", "add", "origin", remote);
  git("push", "--quiet", "origin", `${base}:refs/heads/main`);
  git("update-ref", "-d", "refs/remotes/origin/main");
  configure({ approvedAdditions: [entry("nested/README.md")] });
  write("nested/README.md", "# Public SDK\n"); git("add", ".");
  git("commit", "--quiet", "-m", "Candidate source fixture");
  const eventPath = join(root, ".git/event.json");
  writeFileSync(eventPath, JSON.stringify({ repository: { default_branch: "main" } }));
  assert.throws(() => check({ env: { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_EVENT_PATH: eventPath } }),
    code("NEW_DOCUMENTATION_APPROVAL_REQUIRED"));
});

test("a shallow Actions checkout fetches only the missing approval baseline and reuses it", (t) => {
  const { root, env, base, write, git } = strictFixture(t, { approvedAdditions: [entry("nested/README.md")] });
  write("nested/README.md", "# Public SDK\n"); git("add", "."); git("commit", "--quiet", "-m", "Approved SDK guide");
  write("library.js", "export {};\n"); git("add", "."); git("commit", "--quiet", "-m", "Public source fixture");
  const checkout = mkdtempSync(join(tmpdir(), "reallyme-shallow-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const cloned = spawnSync("git", ["clone", "--quiet", "--depth=1", "--no-tags", pathToFileURL(root).href, checkout], { env, encoding: "utf8" });
  assert.equal(cloned.status, 0, cloned.stderr);
  const eventPath = join(checkout, ".git/event.json");
  writeFileSync(eventPath, JSON.stringify({ before: base }));
  const ciEnv = { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventPath };
  assert.equal(assertDocumentationPolicy({ root: checkout, env: ciEnv }), 2);
  const changed = spawnSync("git", ["remote", "set-url", "origin", join(checkout, "missing")], { cwd: checkout, env, encoding: "utf8" });
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal(assertDocumentationPolicy({ root: checkout, env: ciEnv }), 2);
  const shallow = spawnSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: checkout, env, encoding: "utf8" });
  assert.equal(shallow.stdout.trim(), "true");
});

test("the real pre-push hook forwards the remote name for new-branch approvals and upgrades its own older hook", (t) => {
  const { root, env, base, write, git, run } = strictFixture(t, { approvedAdditions: [entry("nested/README.md")] });
  const remote = join(root, ".git/remote.git");
  git("init", "--quiet", "--bare", remote); git("remote", "add", "origin", remote);
  git("push", "--quiet", "origin", `${base}:refs/heads/main`);
  installPrivacyHooks({ root, env });
  const hook = join(root, ".git/hooks/pre-push");
  writeFileSync(hook, readFileSync(hook, "utf8").replace(' "$@"', ""));
  installPrivacyHooks({ root, env });
  assert.match(readFileSync(hook, "utf8"), /--pre-push "\$@"/u);
  write("nested/README.md", "# Public SDK\n"); git("add", "."); git("commit", "--quiet", "-m", "Approved SDK guide");
  const pushed = run("push", "--quiet", "origin", "HEAD:refs/heads/topic");
  assert.equal(pushed.status, 0, pushed.stderr);
  write("other/README.md", "# Another SDK\n"); git("add", ".");
  git("-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "Unchecked guide fixture");
  const denied = run("push", "--quiet", "origin", "HEAD:refs/heads/other");
  assert.notEqual(denied.status, 0); assert.match(denied.stderr, /NEW_DOCUMENTATION_APPROVAL_REQUIRED/u);
});

test("strict publication blocks unapproved generated Markdown under ignored build paths without blocking products", (t) => {
  const { root, env, write, git } = strictFixture(t);
  write("package.json", JSON.stringify({ name: "documentation-fixture", version: "1.0.0", files: ["dist/"] }));
  git("add", "package.json");
  write("dist/index.js", "export const value = 1;\n");
  write("dist/README.md", "# Build overview\n\nUnapproved generated text.\n");
  assert.throws(() => checkNpmPublication({ root, env }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
  assert.throws(() => checkPublication({ root, env, artifact: "dist" }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
  assert.throws(() => checkPublication({ root, env, artifact: "dist/README.md" }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
  write("dist/README.md", readFileSync(join(root, "README.md")));
  assert.doesNotThrow(() => checkNpmPublication({ root, env }));
  assert.doesNotThrow(() => checkPublication({ root, env, artifact: "dist" }));
  write("README.md", "# Public library\n\nUpdated usage before staging.\n");
  write("dist/README.md", readFileSync(join(root, "README.md")));
  assert.doesNotThrow(() => checkNpmPublication({ root, env }));
  write(".build/release/Library.xcframework/ios-arm64/Library", "compiled framework fixture");
  assert.doesNotThrow(() => checkPublication({ root, env, artifact: ".build/release" }));
});

test("CI-generated documents cannot borrow approval from modified or staged source copies", (t) => {
  const { root, env, base, write, git } = strictFixture(t);
  const eventPath = join(root, ".git/event.json");
  writeFileSync(eventPath, JSON.stringify({ before: base }));
  const ciEnv = { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventPath };
  const original = readFileSync(join(root, "README.md"));
  write("README.md", "# Public library\n\nUnapproved generated text.\n");
  write("dist/README.md", readFileSync(join(root, "README.md")));
  assert.throws(() => checkPublication({ root, env: ciEnv, artifact: "dist" }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
  git("add", "README.md");
  assert.throws(() => checkPublication({ root, env: ciEnv, artifact: "dist" }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
  write("dist/README.md", original);
  assert.doesNotThrow(() => checkPublication({ root, env: ciEnv, artifact: "dist" }));
});

test("generated product documentation needs an earlier exact-path approval, which cannot waive reports", (t) => {
  const { root, env, configure, write, git } = strictFixture(t);
  write("dist/api.md", "# Public API\n\nGenerated operation reference.\n");
  configure({ generatedDocuments: [entry("api.md")] }); git("add", DOCUMENTATION_POLICY);
  assert.throws(() => checkPublication({ root, env, artifact: "dist" }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
  git("commit", "--quiet", "-m", "Approve generated API reference");
  assert.doesNotThrow(() => checkPublication({ root, env, artifact: "dist" }));
  write("dist/api.md", "# Task summary\n");
  assert.throws(() => checkPublication({ root, env, artifact: "dist" }), code("TRANSIENT_DOCUMENTATION_CONTENT"));
});

test("source-copy approval preserves UTF-8 BOMs when documentation is placed in a release archive", (t) => {
  const { root, env, write } = strictFixture(t);
  write(DOCUMENTATION_POLICY, `\uFEFF${readFileSync(join(root, DOCUMENTATION_POLICY), "utf8")}`);
  write("README.md", "\uFEFF# Public library\n\nSupported operations.\n");
  const archive = join(root, ".git/package.zip");
  const created = spawnSync("python3", ["-c", "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as package: package.write(sys.argv[2], 'package/README.md')", archive, join(root, "README.md")],
    { encoding: "utf8" });
  assert.equal(created.status, 0, created.stderr);
  assert.doesNotThrow(() => checkPublication({ root, env, artifact: archive }));
});

test("generated-document approval applies inside nested Maven, Swift, npm and crate archives", (t) => {
  const { root, env, write, git } = strictFixture(t, { generatedDocuments: [entry("api.md")] });
  write("package.json", JSON.stringify({ name: "documentation-fixture", version: "1.0.0", files: ["dist/"] }));
  git("add", "package.json");
  const archive = join(root, "dist/package.zip");
  const makeArchive = (path) => {
    const result = spawnSync("python3", ["-c", `import io,sys,tarfile,zipfile
inner=io.BytesIO()
data=b'# Public API\\nGenerated operation reference.\\n'
with tarfile.open(fileobj=inner, mode='w:gz') as package:
    item=tarfile.TarInfo(sys.argv[2]); item.size=len(data)
    package.addfile(item, io.BytesIO(data))
with zipfile.ZipFile(sys.argv[1], 'w') as package:
    package.writestr('library.aar', inner.getvalue())`, archive, path], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  write("dist/placeholder.js", "export {};\n");
  makeArchive("README.md");
  assert.throws(() => checkPublication({ root, env, artifact: archive }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
  assert.throws(() => checkNpmPublication({ root, env }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
  makeArchive("api.md");
  assert.doesNotThrow(() => checkPublication({ root, env, artifact: archive }));
  makeArchive("nested/api.md");
  assert.throws(() => checkPublication({ root, env, artifact: archive }), code("GENERATED_DOCUMENTATION_APPROVAL_REQUIRED"));
});
