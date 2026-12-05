// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createReleaseReadinessContext } from "../core.mjs";
import {
  TOOLING_COMPATIBILITY_CONFIG, assertSourceCoverage, assertToolingCompatibility,
  hasToolingJobEvidence, parseToolingCompatibility, selectToolingMode, selectToolingRun,
} from "../scripts/tooling-compatibility.mjs";

const revision = "a".repeat(40);
const tool = fileURLToPath(new URL("../scripts/tooling-compatibility.mjs", import.meta.url));
const check = `on:
  push:
  pull_request:
jobs:
  java:
    runs-on: ubuntu-24.04
    steps:
      - name: Checkout
        uses: actions/checkout@${revision}
        with:
          persist-credentials: false
      - name: Checkout release-readiness
        uses: actions/checkout@${revision}
        with:
          repository: reallyme/release-readiness
          ref: ${revision}
          path: .release-readiness
          persist-credentials: false
      - name: Validate Gradle wrapper
        uses: gradle/actions/wrapper-validation@${revision}
      - name: Initialize CodeQL
        id: codeql
        uses: github/codeql-action/init@${revision}
        with:
          languages: java-kotlin
          build-mode: manual
          queries: security-and-quality
      - name: Build Java and Kotlin for analysis
        env:
          CODEQL_VERSION: \${{ steps.codeql.outputs.codeql-version }}
        run: node .release-readiness/scripts/tooling-compatibility.mjs build codeql.yml
      - name: Analyze CodeQL
        id: analyze
        uses: github/codeql-action/analyze@${revision}
        with:
          category: /language:java-kotlin
      - name: Verify Java and Kotlin production source extraction
        env:
          CODEQL: \${{ steps.codeql.outputs.codeql-path }}
          CODEQL_DATABASES: \${{ steps.analyze.outputs.db-locations }}
        run: node .release-readiness/scripts/tooling-compatibility.mjs coverage codeql.yml
`;
const audit = `on:
  push:
  pull_request:
jobs:
  verify:
    runs-on: ubuntu-24.04
    steps:
      - name: Checkout
        uses: actions/checkout@${revision}
        with:
          persist-credentials: false
      - name: Verify checksum provenance
        run: python3 scripts/verify.py
  audit:
    uses: ./.github/workflows/osv.yml
    with:
      fail-on-vuln: true
      gradle-tooling-inventory: true
      scan-args: |-
        --lockfile=gradle.lockfile:./apps/sdk/analysis-gradle.lockfile
`;
const scanner = `on:
  workflow_call:
jobs:
  osv-scan:
    runs-on: ubuntu-24.04
    steps:
      - name: Checkout
        uses: actions/checkout@${revision}
        with:
          persist-credentials: false
      - name: Prepare scan outputs
        run: |
          set -euo pipefail
          rm -f -- results.json results.sarif
      - name: Scan lockfiles
        id: scan
        uses: google/osv-scanner-action/osv-scanner-action@${revision}
        with:
          scan-args: |-
            --output=results.json
            --format=json
            --all-packages
            \${{ inputs.scan-args }}
        continue-on-error: true
      - name: Require completed scan results
        env:
          OSV_SCAN_ARGS: \${{ inputs.scan-args }}
          OSV_SCAN_OUTCOME: \${{ steps.scan.outcome }}
        run: |
          set -euo pipefail
          test -s results.json
          jq -e --arg args "$OSV_SCAN_ARGS" --arg outcome "$OSV_SCAN_OUTCOME" --arg workspace "$GITHUB_WORKSPACE" '
            "^--lockfile=(?:gradle\\\\.lockfile:)?\\\\./(?<path>[A-Za-z0-9_./-]+)$" as $argument
            | ($args | split("\\n") | map(select(length > 0))) as $lines
            | ($lines | map(capture($argument).path)) as $locks
            | ($locks | length > 0 and length == ($lines | length))
              and (.results | type == "array")
              and (.results as $results | all($locks[]; . as $lock |
                any($results[]; .source.type == "lockfile"
                  and (.source.path == $lock or .source.path == ("./" + $lock)
                    or .source.path == ($workspace + "/" + $lock) or .source.path == ("/github/workspace/" + $lock))
                  and (.packages | type == "array" and length > 0))))
              and ($outcome == "success" or ($outcome == "failure" and
                any(.results[].packages[]; (.vulnerabilities // []) | length > 0)))
          ' results.json >/dev/null
      - name: Report vulnerabilities
        uses: google/osv-scanner-action/osv-reporter-action@${revision}
        with:
          scan-args: |-
            --output=results.sarif
            --new=results.json
            --gh-annotations=false
            --fail-on-vuln=\${{ inputs.fail-on-vuln }}
`;

const manifest = {
  schema: 1,
  workflows: {
    "codeql.yml": {
      job: "java",
      adapter: "codeql-gradle",
      query: "scripts/source.ql",
      sourceRoots: ["apps/sdk/src/main"],
      testSourceRoots: ["apps/sdk/src/test"],
      sourceExtensions: ["kt", "java"],
      projects: [{ directory: "apps/sdk", tasks: ["compileKotlin"], excludeTasks: ["buildNative"] }],
      fallback: {
        supportedFrom: "2.27.8",
        upstreamIssue: "https://github.com/github/codeql/issues/23167",
        initScript: "scripts/compiler.gradle",
        lockfile: "analysis-gradle.lockfile",
        compiler: "2.4.21",
        productionCompiler: "2.5.0",
        audit: {
          workflow: "security.yml", job: "audit", scanner: "osv.yml", checksumJob: "verify",
          checksumScript: "scripts/verify.py",
        },
      },
    },
  },
};

function invoke(program, args, options) {
  return spawnSync(program, args, { encoding: "utf8", timeout: 10_000, ...options });
}

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tooling-policy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Set();
  const block = (file, text, mode) => {
    const absolute = join(root, file);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, text, { mode });
    files.add(file);
  };
  block(TOOLING_COMPATIBILITY_CONFIG, JSON.stringify(manifest));
  block(".github/workflows/codeql.yml", check);
  block(".github/workflows/security.yml", audit);
  block(".github/workflows/osv.yml", scanner);
  block("apps/sdk/src/main/One.kt", "class One\n");
  block("apps/sdk/src/main/Two.java", "class Two {}\n");
  block("apps/sdk/gradlew", "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", 0o755);
  block("apps/sdk/gradle.lockfile", "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinBuildToolsApiClasspath\n");
  block("apps/sdk/analysis-gradle.lockfile", "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.4.21=kotlinBuildToolsApiClasspath\n");
  block("apps/sdk/gradle/verification-metadata.xml", "<verification-metadata/>\n");
  block("scripts/compiler.gradle", "// extraction compiler\n");
  block("scripts/source.ql", "import java\n");
  block("scripts/verify.py", "# verification script\n");
  const real = createReleaseReadinessContext({ scriptUrl: pathToFileURL(join(root, "scripts/check.mjs")).href });
  const verify = (options) => assertToolingCompatibility(root, real, files, options);
  const git = (...args) => {
    const outcome = invoke("git", args, { cwd: root });
    assert.equal(outcome.status, 0, outcome.stderr);
  };
  const run = (command, env = {}) => invoke(process.execPath, [tool, command, "codeql.yml"], {
    cwd: root, env: { ...process.env, GITHUB_ACTIONS: "false", ...env },
  });
  return { root, files, block, verify, git, run };
}

test("tooling compatibility is opt in and workflow selection expires at the numeric support boundary", (t) => {
  const fixture = setup(t);
  fixture.files.delete(TOOLING_COMPATIBILITY_CONFIG);
  assert.equal(fixture.verify().size, 0);
  assert.throws(() => fixture.verify({ requiredWorkflows: ["codeql.yml"] }), { code: "MISSING_TOOLING_POLICY" });
  const { fallback } = parseToolingCompatibility(manifest).workflows.get("codeql.yml");
  assert.equal(selectToolingMode(fallback, "2.27.7"), "fallback");
  assert.equal(selectToolingMode(fallback, "2.27.8"), "expired");
  assert.equal(selectToolingMode(fallback, "2.27.10"), "expired");
  assert.equal(selectToolingMode(undefined, "2.27.7"), "production");
  assert.throws(() => selectToolingMode(fallback, "2.27.8-rc.1"), { code: "INVALID_UPSTREAM_TOOL_VERSION" });
});

test("tooling policy requires independently scanned locks and unconditional security and coverage steps", (t) => {
  const fixture = setup(t);
  assert.deepEqual([...fixture.verify().keys()], ["codeql.yml", "security.yml"]);
  fixture.block("apps/sdk/src/test/Test.kt", "class Test\n");
  assert.equal(fixture.verify().size, 2);
  fixture.block("apps/new/src/main/Three.kt", "class Three\n");
  assert.throws(fixture.verify, { code: "UNCLASSIFIED_ANALYZER_SOURCES" });
  fixture.files.delete("apps/new/src/main/Three.kt");

  fixture.block(".github/workflows/codeql.yml", check.replace("          persist-credentials: false", "          ref: main\n          persist-credentials: false"));
  assert.throws(fixture.verify, { code: "INVALID_TOOLING_STEP_INPUTS" });
  fixture.block(".github/workflows/codeql.yml", check.replace("gradle/actions/wrapper-validation@" + revision, "gradle/actions/wrapper-validation@main"));
  assert.throws(fixture.verify, { code: "UNPINNED_TOOLING_ACTION" });
  fixture.block(".github/workflows/codeql.yml", check);

  fixture.block(".github/workflows/security.yml", audit.replace("fail-on-vuln: true", "fail-on-vuln: false"));
  assert.throws(fixture.verify, { code: "OPTIONAL_TOOLING_ADVISORY_SCAN" });
  fixture.block(".github/workflows/security.yml", audit.replace("analysis-gradle.lockfile", "gradle.lockfile"));
  assert.throws(fixture.verify, { code: "UNAUDITED_ANALYSIS_LOCK" });
  fixture.block(".github/workflows/security.yml", audit);

  fixture.block(".github/workflows/osv.yml", scanner.replace("      - name: Report vulnerabilities", "      - name: Report vulnerabilities\n        continue-on-error: true"));
  assert.throws(fixture.verify, { code: "OPTIONAL_TOOLING_STEP" });
  fixture.block(".github/workflows/osv.yml", scanner);

  fixture.block(".github/workflows/codeql.yml", check.replace("        id: analyze", "        id: analyze\n        if: false"));
  assert.throws(fixture.verify, { code: "OPTIONAL_TOOLING_STEP" });
  fixture.block(".github/workflows/codeql.yml", check.replace("        run: node .release-readiness/scripts/tooling-compatibility.mjs coverage codeql.yml", "        run: true"));
  assert.throws(fixture.verify, { code: "MISSING_TOOLING_RUNTIME_ENFORCEMENT" });
  fixture.block(".github/workflows/codeql.yml", check);

  fixture.block("apps/sdk/analysis-gradle.lockfile", "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinBuildToolsApiClasspath\n");
  assert.throws(fixture.verify, { code: "INVALID_COMPILER_LOCKS" });
});

test("the scoped runtime uses separate locks through Gradle strict verification and restores production at expiry", (t) => {
  const fixture = setup(t);
  fixture.git("init", "--quiet");
  fixture.git("add", ".");
  const fallback = fixture.run("build", { CODEQL_VERSION: "2.27.7" });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stdout, /--dependency-verification\nstrict/u);
  assert.match(fallback.stdout, /-Dreallyme\.tooling\.analysisCompiler=2\.4\.21/u);
  assert.match(fallback.stdout, /-Dreallyme\.tooling\.analysisLockfile=analysis-gradle\.lockfile/u);
  assert.match(fallback.stdout, /--init-script\n.*\/scripts\/compiler\.gradle\ncompileKotlin/u);
  const expired = fixture.run("build", { CODEQL_VERSION: "2.27.8" });
  assert.equal(expired.status, 0, expired.stderr);
  assert.match(expired.stdout, /::notice::CodeQL supports the production compiler/u);
  assert.doesNotMatch(expired.stdout, /--init-script|-Dreallyme\.tooling/u);
  const otherJob = fixture.run("build", {
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "reallyme/project",
    GITHUB_WORKFLOW_REF: "reallyme/project/.github/workflows/codeql.yml@refs/heads/main",
    GITHUB_JOB: "release", CODEQL_VERSION: "2.27.7",
  });
  assert.match(otherJob.stderr, /FALLBACK_OUTSIDE_WORKFLOW/u);
  fixture.block("apps/sdk/gradlew", "#!/bin/sh\nexit 1\n", 0o755);
  assert.match(fixture.run("build", { CODEQL_VERSION: "2.27.7" }).stderr, /TOOLING_COMMAND_FAILED/u);
});

test("a root Gradle build verifies each subproject lock with its shared wrapper and checksum metadata", (t) => {
  const fixture = setup(t);
  const config = structuredClone(manifest);
  config.workflows["codeql.yml"].projects = [{
    directory: ".", tasks: [":sdk:compileKotlin", ":client:compileJava"], lockDirectories: ["apps/sdk", "apps/client"],
    excludeTasks: [":client:buildNative"],
  }];
  const workflow = audit + "        --lockfile=gradle.lockfile:./apps/client/analysis-gradle.lockfile\n";
  fixture.block(TOOLING_COMPATIBILITY_CONFIG, JSON.stringify(config));
  fixture.block("gradlew", "#!/bin/sh\nprintf '%s\\n' 'root wrapper' \"$@\"\n", 0o755);
  fixture.block("gradle/verification-metadata.xml", "<verification-metadata/>\n");
  fixture.block("apps/client/gradle.lockfile", "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinBuildToolsApiClasspath\n");
  fixture.block("apps/client/analysis-gradle.lockfile", "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.4.21=kotlinBuildToolsApiClasspath\n");
  assert.throws(fixture.verify, { code: "UNAUDITED_ANALYSIS_LOCK" });
  fixture.block(".github/workflows/security.yml", workflow);
  assert.deepEqual([...fixture.verify().keys()], ["codeql.yml", "security.yml"]);
  fixture.files.delete("gradle/verification-metadata.xml");
  assert.throws(fixture.verify, { code: "UNTRACKED_TOOLING_INPUT", details: ["gradle/verification-metadata.xml"] });
  fixture.files.add("gradle/verification-metadata.xml");

  fixture.git("init", "--quiet");
  fixture.git("add", ".");
  const fallback = fixture.run("build", { CODEQL_VERSION: "2.27.7" });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stdout, /^root wrapper\n-p\n\.\n/u);
  assert.match(fallback.stdout, /--dependency-verification\nstrict\n/u);
  assert.match(fallback.stdout, /:sdk:compileKotlin\n:client:compileJava\n-x\n:client:buildNative\n/u);
});

test("independent Gradle builds can use a tracked root wrapper without weakening path validation", (t) => {
  const fixture = setup(t);
  const config = structuredClone(manifest);
  const entry = config.workflows["codeql.yml"];
  entry.projects[0].wrapper = "gradlew";
  fixture.block(TOOLING_COMPATIBILITY_CONFIG, JSON.stringify(config));
  assert.throws(fixture.verify, { code: "UNTRACKED_TOOLING_INPUT", details: ["gradlew"] });
  fixture.block("gradlew", "#!/bin/sh\nprintf '%s\\n' 'shared wrapper' \"$@\"\n", 0o755);
  assert.equal(fixture.verify().size, 2);
  fixture.git("init", "--quiet");
  fixture.git("add", ".");
  const production = fixture.run("build", { CODEQL_VERSION: "2.27.8" });
  assert.equal(production.status, 0, production.stderr);
  assert.match(production.stdout, /shared wrapper\n-p\napps\/sdk\n/u);
  assert.doesNotMatch(production.stdout, /--init-script|-Dreallyme\.tooling/u);

  for (const project of [
    { directory: "../sdk", tasks: ["compileKotlin"] },
    { directory: ".", wrapper: "../gradlew", tasks: ["compileKotlin"] },
    { directory: ".", wrapper: "scripts/build", tasks: ["compileKotlin"] },
    { directory: ".", lockDirectories: ["../sdk"], tasks: ["compileKotlin"] },
    { directory: ".", lockDirectories: [], tasks: ["compileKotlin"] },
    { directory: ".", tasks: [":sdk:publish"] },
    { directory: ".", tasks: [":sdk:compileJava"], excludeTasks: [":client:compileKotlin"] },
  ]) {
    entry.projects = [project];
    assert.throws(() => parseToolingCompatibility(config), { code: "INVALID_EXTRACTION_PROJECT" });
  }
  entry.projects = [
    { directory: ".", lockDirectories: ["apps/sdk"], tasks: [":sdk:compileKotlin"] },
    { directory: "apps/sdk", tasks: ["compileKotlin"] },
  ];
  assert.throws(() => parseToolingCompatibility(config), { code: "DUPLICATE_GRADLE_LOCK_OWNER" });
});

test("production coverage rejects incomplete and malformed extraction evidence", () => {
  const expected = ["apps/sdk/src/main/One.kt", "apps/sdk/src/main/Two.java"];
  assert.doesNotThrow(() => assertSourceCoverage(expected, { "#select": { tuples: expected.map((p) => [p]) } }));
  assert.throws(() => assertSourceCoverage(expected, { "#select": { tuples: [[expected[0]]] } }), {
    code: "INCOMPLETE_SOURCE_COVERAGE", details: [expected[1]],
  });
  assert.throws(() => assertSourceCoverage(expected, { "#select": { tuples: [[expected[0], "extra"]] } }), {
    code: "INVALID_SOURCE_COVERAGE",
  });
});

test("release evidence requires the latest exact-source security run", () => {
  const repository = "reallyme/project";
  const run = {
    id: 10, run_attempt: 1, head_sha: revision, head_branch: "main", head_repository: { full_name: repository },
    event: "push", status: "completed", conclusion: "success", path: ".github/workflows/codeql.yml",
  };
  assert.equal(selectToolingRun([run], repository, revision, "codeql.yml"), run);
  assert.equal(selectToolingRun([{ ...run, head_sha: "b".repeat(40) }], repository, revision, "codeql.yml"), null);
  assert.equal(selectToolingRun([run, { ...run, run_attempt: 2, conclusion: "failure" }], repository, revision, "codeql.yml"), null);
  assert.equal(selectToolingRun([run, { ...run, id: 11, status: "queued", conclusion: null }], repository, revision, "codeql.yml"), null);
});

test("attestation requires successful steps from the candidate's jobs", () => {
  const run = { id: 10, head_sha: revision };
  const required = [{ job: "Analyze java-kotlin", steps: ["Analyze CodeQL", "Verify production coverage"] }];
  const job = {
    name: "Analyze java-kotlin", run_id: 10, head_sha: revision, status: "completed", conclusion: "success",
    steps: required[0].steps.map((name) => ({ name, status: "completed", conclusion: "success" })),
  };
  assert.equal(hasToolingJobEvidence([job], run, required), true);
  assert.equal(hasToolingJobEvidence([{ ...job, run_id: 9 }], run, required), false);
  assert.equal(hasToolingJobEvidence([{ ...job, steps: job.steps.slice(0, 1) }], run, required), false);
  job.steps[1].conclusion = "skipped";
  assert.equal(hasToolingJobEvidence([job], run, required), false);
});

test("coverage queries the analyzer database and rejects missing sources", (t) => {
  const fixture = setup(t);
  fixture.block("bin/codeql", `#!/bin/sh
set -eu
case "$1:$2" in
  query:run|bqrs:decode) ;;
  *) exit 2 ;;
esac
for arg in "$@"; do
  if [ "$arg" = --output ]; then
    shift
    case "$1" in
      *.bqrs) : > "$1" ;;
      *.json) printf '%s\\n' "$EXPECTED_SOURCE_EVIDENCE" > "$1" ;;
      *) exit 2 ;;
    esac
    exit 0
  fi
  shift
done
exit 2
`, 0o755);
  fixture.git("init", "--quiet");
  fixture.git("add", ".");
  const environment = {
    CODEQL: join(fixture.root, "bin/codeql"),
    CODEQL_DATABASES: JSON.stringify({ "java-kotlin": join(fixture.root, "codeql-db/java") }),
  };
  const evidence = (files) => JSON.stringify({ "#select": { tuples: files.map((file) => [file]) } });
  const expected = ["apps/sdk/src/main/One.kt", "apps/sdk/src/main/Two.java"];
  const full = fixture.run("coverage", { ...environment, EXPECTED_SOURCE_EVIDENCE: evidence(expected) });
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /2 tracked production source files/u);
  const partial = fixture.run("coverage", { ...environment, EXPECTED_SOURCE_EVIDENCE: evidence(expected.slice(0, 1)) });
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /INCOMPLETE_SOURCE_COVERAGE/u);
  assert.match(partial.stderr, /Two\.java/u);
});
