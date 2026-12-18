#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertDocumentationArtifactPaths, assertDocumentationPolicy,
  assertDocumentationPublicationFile, DocumentationPolicyError, isDocumentationPath, DOCUMENTATION_POLICY,
  createDocumentationApproval, createDocumentationPublicationCheck, documentationPushBase,
} from "./documentation-policy.mjs";

const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_IGNORE = 1024 * 1024;
const MAX_COMMITS = 10_000;
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const ARCHIVE_PATH = /\.(?:zip|jar|aar|crate|tgz|tar(?:\.(?:gz|xz|bz2))?)$/iu;
export const LOCAL_ONLY_RULES = Object.freeze(["AGENTS.md", ".claude/", ".codex/", ".local/", ".build/"]);
const localNames = new Set([...LOCAL_ONLY_RULES.map((rule) => rule.replace(/\/$/u, "").toLowerCase()), ".git"]);
const AI_IDENTITY = /\b(?:gemini|antigravity|claude|codex|copilot|chatgpt|openai|anthropic|google\s+deepmind|deepmind)\b|noreply@(?:anthropic|openai)\.com|gemini@google\.com/iu;
const AI_TRAILER = /^[ \t]*(?:co-authored-by|signed-off-by|authored-by|committed-by|generated-by|assisted-by)\s*:/iu;
const AI_BANNER = /\b(?:generated\s+(?:with|by)|co-authored\s+by)\s+(?:\[[^\]]*\]|[^\r\n]{0,40})?\b(?:gemini|antigravity|claude|codex|copilot|chatgpt|openai|anthropic|deepmind)\b/iu;

export function assertNoAiAttribution(text, label = "commit") {
  if (typeof text !== "string") throw new RepositoryPrivacyError("FORBIDDEN_AI_ATTRIBUTION", [label]);
  for (const line of text.split(/\r?\n/u)) {
    if ((AI_TRAILER.test(line) && AI_IDENTITY.test(line)) || AI_BANNER.test(line)) {
      throw new RepositoryPrivacyError("FORBIDDEN_AI_ATTRIBUTION", [label]);
    }
  }
}

export function assertCommitAttribution({ root = process.cwd(), revision, env = process.env } = {}) {
  if (!OBJECT_ID.test(revision)) throw new RepositoryPrivacyError("INVALID_REVISION");
  const raw = decode(git(root, ["log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%B", revision], { env }));
  const lines = raw.split(/\r?\n/u);
  for (const identityLine of lines.slice(0, 2)) {
    if (AI_IDENTITY.test(identityLine)) {
      throw new RepositoryPrivacyError("FORBIDDEN_AI_ATTRIBUTION", [revision]);
    }
  }
  assertNoAiAttribution(lines.slice(2).join("\n"), revision);
}

export class RepositoryPrivacyError extends Error {
  constructor(code, paths = []) {
    super(code);
    this.name = "RepositoryPrivacyError";
    this.code = code;
    this.paths = Object.freeze([...paths]);
  }
}

function git(root, args, { env = process.env, input, limit = MAX_OUTPUT } = {}) {
  const result = spawnSync("git", ["-C", root, ...args], {
    env, input, encoding: null, maxBuffer: limit, timeout: 30_000,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new RepositoryPrivacyError("GIT_CHECK_FAILED");
  }
  return result.stdout;
}

function decode(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new RepositoryPrivacyError("INVALID_PATH_ENCODING");
  }
}

function validPath(path) {
  return typeof path === "string" && path.length > 0 && !isAbsolute(path) &&
    !path.includes("\\") && !path.includes("\0") && !/^[A-Za-z]:/u.test(path) &&
    Buffer.from(path, "utf8").toString("utf8") === path &&
    path.replace(/\/$/u, "").split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function assertPaths(paths) {
  if (!Array.isArray(paths) || paths.length > 100_000 || paths.some((path) => !validPath(path))) {
    throw new RepositoryPrivacyError("INVALID_PUBLICATION_PATH");
  }
  const forbidden = paths.filter((path) => path.split("/").some((part) => localNames.has(part.toLowerCase())));
  if (forbidden.length > 0) throw new RepositoryPrivacyError("LOCAL_ONLY_PATH", forbidden);
}

function assertPublicationPrivacy(paths) {
  assertPaths(paths);
  assertDocumentationArtifactPaths(paths);
  const privatePaths = paths.filter((path) => path.split("/").some((part) =>
    part === ".secrets" || part === ".env" || (part.startsWith(".env.") && part !== ".env.example")));
  if (privatePaths.length > 0) throw new RepositoryPrivacyError("PRIVATE_PUBLICATION_PATH", privatePaths);
}

function indexEntries(root, env) {
  return decode(git(root, ["ls-files", "--stage", "-z"], { env })).split("\0").filter(Boolean).map((entry) => {
    const match = /^([0-7]{6}) ((?:[a-f0-9]{40}|[a-f0-9]{64})) ([0-3])\t([\s\S]+)$/u.exec(entry);
    if (match === null || match[3] !== "0" || !validPath(match[4])) {
      throw new RepositoryPrivacyError("INVALID_OR_UNMERGED_INDEX");
    }
    return { mode: match[1], oid: match[2], path: match[4] };
  });
}

// Evaluate staged rules in an isolated worktree. The real index remains read
// only, including an alternate index supplied by a partial-commit hook. Git's
// own matcher handles nested rules and negations without global/local excludes.
// Reserved paths are rejected independently of the ignore rules available here.
export function assertRepositoryPrivacy({ root = process.cwd(), revision, policyRevision, env = process.env } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "reallyme-privacy-check-"));
  try {
    let selectedEnv = env;
    if (revision !== undefined) {
      if (!OBJECT_ID.test(revision)) throw new RepositoryPrivacyError("INVALID_REVISION");
      selectedEnv = { ...env, GIT_INDEX_FILE: join(scratch, "index") };
      git(root, ["read-tree", revision], { env: selectedEnv });
    }
    const entries = indexEntries(root, selectedEnv);
    assertPaths(entries.map(({ path }) => path));
    let ruleEntries = entries;
    if (policyRevision !== undefined) {
      if (!OBJECT_ID.test(policyRevision)) throw new RepositoryPrivacyError("INVALID_REVISION");
      const policyEnv = { ...env, GIT_INDEX_FILE: join(scratch, "policy-index") };
      git(root, ["read-tree", policyRevision], { env: policyEnv });
      ruleEntries = indexEntries(root, policyEnv);
    }
    const rulesRoot = join(scratch, "rules");
    mkdirSync(rulesRoot);
    for (const entry of ruleEntries.filter(({ path }) => path === ".gitignore" || path.endsWith("/.gitignore"))) {
      if (!["100644", "100755"].includes(entry.mode)) {
        throw new RepositoryPrivacyError("IGNORE_FILE_MUST_BE_REGULAR", [entry.path]);
      }
      const contents = git(root, ["cat-file", "blob", entry.oid], { env: selectedEnv, limit: MAX_IGNORE });
      const destination = resolve(rulesRoot, entry.path);
      if (!destination.startsWith(`${rulesRoot}${sep}`)) throw new RepositoryPrivacyError("INVALID_IGNORE_PATH");
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, contents, { flag: "wx", mode: 0o600 });
    }
    const args = [`--work-tree=${rulesRoot}`, "ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore", "-z"];
    const ignored = decode(git(root, args, { env: selectedEnv })).split("\0").filter(Boolean);
    if (ignored.length > 0) throw new RepositoryPrivacyError("TRACKED_IGNORED_FILES", ignored);
    return Object.freeze({ trackedFiles: entries.length });
  } finally {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      throw new RepositoryPrivacyError("CHECK_CLEANUP_FAILED");
    }
  }
}

export function assertPushPrivacy(options) {
  return inspectPush(options).commitCount;
}

function inspectPush({ root = process.cwd(), updates, remote, env = process.env } = {}) {
  const tips = new Set();
  const commits = new Map();
  const approvalCommits = new Map();
  const trees = new Map();
  const checked = new Set();
  const documentationChecked = new Set();
  const fingerprint = (revision) => {
    if (trees.has(revision)) return trees.get(revision);
    const names = createHash("sha256");
    const rules = createHash("sha256");
    const documentation = createHash("sha256");
    for (const record of decode(git(root, ["ls-tree", "-r", "--full-tree", "-z", revision], { env })).split("\0").filter(Boolean)) {
      const entry = /^([0-7]{6}) (?:blob|commit) ((?:[a-f0-9]{40}|[a-f0-9]{64}))\t([\s\S]+)$/u.exec(record);
      if (entry === null) throw new RepositoryPrivacyError("INVALID_OR_UNMERGED_INDEX");
      names.update(`${entry[1]}\0${entry[3]}\0`);
      if (entry[3] === ".gitignore" || entry[3].endsWith("/.gitignore")) rules.update(record).update("\0");
      if (isDocumentationPath(entry[3]) || entry[3] === DOCUMENTATION_POLICY) documentation.update(record).update("\0");
    }
    const value = { names: names.digest("hex"), rules: rules.digest("hex"), documentation: documentation.digest("hex") };
    trees.set(revision, value);
    return value;
  };
  const checkDocumentation = (revision, requirePurposes, approval = null, requireApprovalPolicy = true) => {
    const key = `${fingerprint(revision).documentation}:${requirePurposes}:${approval?.revision ?? "none"}:${approval !== null}:${requireApprovalPolicy}`;
    if (documentationChecked.has(key)) return;
    assertDocumentationPolicy({ root, revision, requirePurposes, approval, requireApprovalPolicy, env });
    documentationChecked.add(key);
  };
  const check = (revision, policyRevision) => {
    const source = fingerprint(revision);
    const policy = fingerprint(policyRevision ?? revision);
    const key = `${source.names}:${policy.rules}`;
    // Source tracking depends on paths, modes and ignore blobs, not ordinary
    // source-file bytes. Reuse that exact proof within this one push so a tag
    // does not repeat it for every version-only commit in the same history.
    if (checked.has(key)) return;
    assertRepositoryPrivacy({ root, revision, policyRevision, env });
    checked.add(key);
  };
  if (typeof updates !== "string" || updates.length > MAX_OUTPUT) throw new RepositoryPrivacyError("INVALID_PUSH_UPDATES");
  for (const line of updates.split("\n").filter(Boolean)) {
    const fields = line.split(" ");
    if (fields.length !== 4 || !OBJECT_ID.test(fields[1]) || !OBJECT_ID.test(fields[3])) {
      throw new RepositoryPrivacyError("INVALID_PUSH_UPDATES");
    }
    const [, local, , remoteOid] = fields;
    if (/^0+$/u.test(local)) continue;
    const candidate = decode(git(root, ["rev-parse", "--verify", `${local}^{commit}`], { env })).trim();
    tips.add(candidate);
    const previous = /^0+$/u.test(remoteOid) ? undefined : remoteOid;
    const defaultBase = documentationPushBase({ root, remote, env });
    // A feature branch's earlier commit is not an approval authority. The
    // default branch supplies policy; its own push uses Git's advertised SHA
    // rather than a possibly stale local remote-tracking ref.
    const baseline = defaultBase === undefined ? previous :
      fields[2] === defaultBase.ref ? previous ?? defaultBase.revision : defaultBase.revision;
    if (baseline !== undefined) git(root, ["cat-file", "-e", `${baseline}^{commit}`], { env });
    const approval = createDocumentationApproval({ root, baseline: baseline ?? null, env });
    if (remote !== undefined && defaultBase === undefined &&
        (approval.policy.required || createDocumentationApproval({ root, baseline: candidate, env }).policy.required)) {
      throw new DocumentationPolicyError("DOCUMENTATION_PUSH_BASE_REQUIRED");
    }
    // Check the tip as well as outgoing commits. A new tag or branch must not
    // make an old unsafe tree reachable again. Unknown remote baselines fail.
    check(candidate);
    checkDocumentation(candidate, true, approval);
    const approvalRange = decode(git(root, ["rev-list", candidate, ...(baseline === undefined ? [] : [`^${baseline}`]), "--"], { env })).trim();
    for (const oid of approvalRange.split("\n").filter(Boolean)) {
      if (!approvalCommits.has(oid)) approvalCommits.set(oid, new Map());
      approvalCommits.get(oid).set(baseline ?? "empty", approval);
      if (approvalCommits.size > MAX_COMMITS) throw new RepositoryPrivacyError("PUSH_REQUIRES_SEPARATE_HISTORY_AUDIT");
    }
    const range = /^0+$/u.test(remoteOid) ? [candidate] : [candidate, `^${remoteOid}`];
    const outgoing = decode(git(root, ["rev-list", ...range, "--"], { env })).trim();
    for (const oid of outgoing.split("\n").filter(Boolean)) {
      if (!commits.has(oid)) commits.set(oid, new Set());
      commits.get(oid).add(candidate);
    }
    if (commits.size > MAX_COMMITS) throw new RepositoryPrivacyError("PUSH_REQUIRES_SEPARATE_HISTORY_AUDIT");
  }
  for (const [revision, policies] of commits) {
    // Check historical files against their original rules and the outgoing tip's rules.
    assertCommitAttribution({ root, revision, env });
    check(revision);
    checkDocumentation(revision, false);
    for (const policyRevision of policies) check(revision, policyRevision);
  }
  for (const [revision, approvals] of approvalCommits) {
    // A branch can contain source commits made before policy adoption. Require
    // strict configuration at its tip, while checking path approvals and report
    // exclusions in every outgoing tree regardless of its historical settings.
    for (const approval of approvals.values()) checkDocumentation(revision, false, approval, false);
  }
  return { commitCount: commits.size, tips };
}

function checkPushCandidate(tips) {
  // Deletions have no candidate. Branches and peeled tags can share one
  // live check only when every outgoing tip matches the checked-out tree.
  if (tips.size === 0) return;
  const head = decode(git(process.cwd(), ["rev-parse", "--verify", "HEAD"])).trim();
  if (tips.size !== 1 || !tips.has(head)) {
    throw new RepositoryPrivacyError("PUSH_REQUIRES_CHECKED_OUT_TIP");
  }
  const script = fileURLToPath(new URL("./check-before-push.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, head], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new RepositoryPrivacyError("PUSH_CANDIDATE_CHECK_FAILED");
  }
}

function installLocalExcludes({ root = process.cwd(), env = process.env } = {}) {
  // Resolve Git's common directory so linked worktrees share the exclusions.
  // Resolve the filename ourselves so Git cannot follow an exclude symlink.
  const common = decode(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { env }))
    .replace(/\r?\n$/u, "");
  const directory = join(common, "info");
  const path = join(directory, "exclude");
  const rules = `# ReallyMe local privacy exclusions\n${LOCAL_ONLY_RULES.join("\n")}\n`;
  try {
    const parent = lstatSync(directory, { throwIfNoEntry: false });
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (parent?.isDirectory() === false || current?.isFile() === false) {
      throw new RepositoryPrivacyError("LOCAL_EXCLUDES_PATH_INVALID");
    }
    mkdirSync(directory, { recursive: true });

    // Append after existing rules so an earlier local negation cannot undo
    // these exclusions. Use the descriptor for both operations so reading
    // and writing refer to the same file.
    const flags = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
    const file = openSync(path, flags, 0o644);
    try {
      const metadata = fstatSync(file);
      if (!metadata.isFile() || metadata.size > MAX_IGNORE) {
        throw new RepositoryPrivacyError("LOCAL_EXCLUDES_PATH_INVALID");
      }
      const contents = readFileSync(file);
      const text = contents.toString("utf8");
      if (!text.endsWith(rules)) {
        const separator = contents.length === 0 || text.endsWith("\n") ? "" : "\n";
        const addition = separator + rules;
        if (contents.length + Buffer.byteLength(addition) > MAX_IGNORE) {
          throw new RepositoryPrivacyError("LOCAL_EXCLUDES_PATH_INVALID");
        }
        appendFileSync(file, addition);
      }
    } finally {
      closeSync(file);
    }
  } catch (error) {
    if (error instanceof RepositoryPrivacyError) throw error;
    throw new RepositoryPrivacyError("LOCAL_EXCLUDES_UPDATE_FAILED");
  }
}

function hookSource(script, mode) {
  const quoted = `'${script.replaceAll("'", "'\\''")}'`;
  const forwardArgs = mode === "--pre-push" || mode === "--commit-msg" ? ' "$@"' : "";
  return `#!/bin/sh\n# Check the exact staged tree or outgoing commits before Git sends them.\nexec node ${quoted} ${mode}${forwardArgs}\n`;
}

export function installPrivacyHooks({ root = process.cwd(), env = process.env } = {}) {
  const configured = spawnSync("git", ["-C", root, "config", "--get", "core.hooksPath"], { env, encoding: "utf8", timeout: 30_000 });
  if (configured.error !== undefined || ![0, 1].includes(configured.status)) throw new RepositoryPrivacyError("GIT_CHECK_FAILED");
  if (configured.status === 0) throw new RepositoryPrivacyError("EXISTING_HOOK_REQUIRES_INTEGRATION");
  const script = realpathSync(fileURLToPath(import.meta.url));
  const hooks = decode(git(root, ["rev-parse", "--git-path", "hooks"], { env })).trim();
  const directory = resolve(root, hooks);
  const definitions = [["pre-commit", "--staged"], ["commit-msg", "--commit-msg"], ["pre-push", "--pre-push"]];
  // Do not silently replace an existing hook manager or a user's executable
  // hook. Refuse the whole installation before changing either entry point.
  for (const [name, mode] of definitions) {
    const path = join(directory, name);
    const current = existsSync(path) && !lstatSync(path).isSymbolicLink() ? readFileSync(path, "utf8") : undefined;
    const expected = hookSource(script, mode);
    const previous = mode === "--pre-push" ? expected.replace(' "$@"', "") : expected;
    if (existsSync(path) && current !== expected && current !== previous) {
      throw new RepositoryPrivacyError("EXISTING_HOOK_REQUIRES_INTEGRATION", [name]);
    }
  }
  installLocalExcludes({ root, env });
  mkdirSync(directory, { recursive: true });
  for (const [name, mode] of definitions) {
    const path = join(directory, name);
    writeFileSync(path, hookSource(script, mode), { flag: existsSync(path) ? "w" : "wx", mode: 0o755 });
    chmodSync(path, 0o755);
  }
}

function inspectPublication(root, artifact, stripComponents, checkDocument) {
  const worker = fileURLToPath(new URL("./publication-paths.py", import.meta.url));
  const result = spawnSync("python3", [worker, resolve(root, artifact), String(stripComponents)], {
    encoding: null, maxBuffer: MAX_OUTPUT, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined || result.status !== 0) throw new RepositoryPrivacyError("ARTIFACT_INSPECTION_FAILED");
  let manifest;
  try { manifest = JSON.parse(decode(result.stdout)); } catch { throw new RepositoryPrivacyError("INVALID_ARTIFACT_MANIFEST"); }
  if (manifest === null || typeof manifest !== "object" || !Array.isArray(manifest.documents)) {
    throw new RepositoryPrivacyError("INVALID_ARTIFACT_MANIFEST");
  }
  assertPublicationPrivacy(manifest.paths);
  const paths = new Set(manifest.paths);
  let documentBytes = 0;
  for (const document of manifest.documents) {
    if (document === null || typeof document !== "object" || !paths.has(document.path)) {
      throw new RepositoryPrivacyError("INVALID_ARTIFACT_MANIFEST");
    }
    checkDocument(document.path, document.text);
    documentBytes += Buffer.byteLength(document.text, "utf8");
  }
  return documentBytes;
}

export function checkPublication({ root = process.cwd(), artifact, stripComponents = 0, env = process.env } = {}) {
  if (!Number.isSafeInteger(stripComponents) || stripComponents < 0 || stripComponents > 16) {
    throw new RepositoryPrivacyError("INVALID_STRIP_COMPONENTS");
  }
  if (typeof artifact !== "string" || artifact.length === 0 || artifact.includes("\0") || /[*?\[\]{}]/u.test(artifact)) {
    throw new RepositoryPrivacyError("PUBLICATION_REQUIRES_LITERAL_PATHS");
  }
  const artifacts = artifact.split(/\r?\n/u).map((path) => path.trim()).filter(Boolean);
  if (artifacts.length === 0 || artifacts.some((path) => path.startsWith("!"))) {
    throw new RepositoryPrivacyError("PUBLICATION_REQUIRES_LITERAL_PATHS");
  }
  const source = assertRepositoryPrivacy({ root, env });
  assertDocumentationPolicy({ root, env });
  const checkDocument = createDocumentationPublicationCheck({ root, env });
  let documentBytes = 0;
  for (const selected of new Set(artifacts)) {
    // Ignore rules govern source tracking. A CI-produced dist file, JAR or
    // XCFramework remains publishable even when its build path is Git-ignored.
    documentBytes += inspectPublication(root, selected, stripComponents, checkDocument);
    if (documentBytes > 8_388_608) throw new DocumentationPolicyError("DOCUMENTATION_TOO_LARGE");
  }
  return source;
}

export function checkNpmPublication({ root = process.cwd(), env = process.env } = {}) {
  const source = assertRepositoryPrivacy({ root, env });
  assertDocumentationPolicy({ root, env });
  const checkDocument = createDocumentationPublicationCheck({ root, env });
  const scratch = mkdtempSync(join(tmpdir(), "reallyme-npm-privacy-"));
  try {
    // Ask npm for its real packlist. --ignore-scripts prevents this prepack
    // guard from calling itself, and the private cache leaves no repo output.
    const parentCli = process.env.npm_execpath;
    const npmCli = typeof parentCli === "string" && basename(parentCli) === "npm-cli.js" ? parentCli :
      process.platform === "win32" ? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js") : undefined;
    // Windows ships npm as a command wrapper. Invoke its JavaScript CLI with
    // Node directly instead of adding a shell around filesystem arguments.
    const executable = npmCli === undefined ? "npm" : process.execPath;
    const args = [...(npmCli === undefined ? [] : [npmCli]), "pack", "--dry-run", "--json", "--ignore-scripts", "--cache", scratch];
    const result = spawnSync(executable, args, {
      cwd: root, env, encoding: "utf8", timeout: 60_000, maxBuffer: MAX_OUTPUT, stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error !== undefined || result.status !== 0) throw new RepositoryPrivacyError("NPM_PACKLIST_FAILED");
    let packages;
    try { packages = JSON.parse(result.stdout); } catch { throw new RepositoryPrivacyError("INVALID_ARTIFACT_MANIFEST"); }
    if (!Array.isArray(packages) || packages.length !== 1 || !Array.isArray(packages[0]?.files)) {
      throw new RepositoryPrivacyError("INVALID_ARTIFACT_MANIFEST");
    }
    const paths = packages[0].files.map((file) => file?.path);
    assertPublicationPrivacy(paths);
    const canonicalRoot = realpathSync(root);
    let documentBytes = 0;
    for (const path of paths) {
      documentBytes += assertDocumentationPublicationFile(canonicalRoot, path, checkDocument);
      if (ARCHIVE_PATH.test(path)) documentBytes += inspectPublication(root, path, 0, checkDocument);
      if (documentBytes > 8_388_608) throw new DocumentationPolicyError("DOCUMENTATION_TOO_LARGE");
    }
    return source;
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { throw new RepositoryPrivacyError("CHECK_CLEANUP_FAILED"); }
  }
}

function main(args) {
  try {
    if (args.length === 0 || (args.length === 1 && args[0] === "--staged")) {
      assertRepositoryPrivacy();
      assertDocumentationPolicy({ staged: true });
    } else if (args.length === 1 && args[0] === "--install-hooks") {
      installPrivacyHooks();
    } else if (args.length === 1 && args[0] === "--install-local-excludes") {
      installLocalExcludes();
    } else if (args.length === 2 && args[0] === "--commit-msg") {
      const messagePath = resolve(process.cwd(), args[1]);
      const status = lstatSync(messagePath);
      if (!status.isFile() || status.isSymbolicLink() || status.size > MAX_IGNORE) {
        throw new RepositoryPrivacyError("INVALID_COMMIT_MESSAGE");
      }
      assertNoAiAttribution(decode(readFileSync(messagePath)), "commit-msg");
    } else if ([1, 3].includes(args.length) && args[0] === "--pre-push") {
      const { tips } = inspectPush({ updates: readFileSync(0, "utf8"), remote: args[1] });
      checkPushCandidate(tips);
    } else if (args.length === 1 && args[0] === "--npm-package") {
      checkNpmPublication();
    } else if ((args.length === 2 || args.length === 4) && args[0] === "--artifact" &&
               (args.length === 2 || args[2] === "--strip-components")) {
      checkPublication({ artifact: args[1], stripComponents: args.length === 4 ? Number(args[3]) : 0 });
    } else {
      throw new RepositoryPrivacyError("UNSUPPORTED_ARGUMENTS");
    }
  } catch (error) {
    const known = error instanceof RepositoryPrivacyError || error instanceof DocumentationPolicyError;
    console.error(`repository privacy check failed: ${known ? error.code : "CHECK_FAILED"}`);
    if (known) for (const path of error.paths) console.error(JSON.stringify(path));
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined) {
  // A symlinked CLI entry point must execute the guard too. Imports from a
  // different program keep the module free of command-line side effects.
  let entry;
  try { entry = realpathSync(process.argv[1]); } catch { entry = undefined; }
  if (entry === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
}
