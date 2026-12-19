// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { createReleaseReadinessContext, RELEASE_READINESS_VERSION } from "../core.mjs";
import { checkDependencySources } from "../scripts/dependency-compatibility.mjs";
import { checkDependencyMaintenance, readDependencyExceptions } from "../scripts/dependency-maintenance.mjs";
import { dependencyUpdateProjects } from "../scripts/dependency-updates.mjs";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";
import {
  assertLinuxJniGlibcFloorWorkflow, assertPublishProvenanceWorkflow, checkGlibcFloor, readPublicRelease,
} from "../scripts/public-release.mjs";
import { assertNoAiAttribution, installPrivacyHooks, RepositoryPrivacyError } from "../scripts/repository-privacy.mjs";

const coreUrl = new URL("../core.mjs", import.meta.url).href;
const fullSha = "0123456789abcdef0123456789abcdef01234567";

const createTempRepo = (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reallyme-improvements-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  return root;
};

const runCoreSnippet = (root, body, { requireTrackedFiles = false } = {}) => {
  const scriptPath = join(root, "scripts/check_release_readiness.mjs");
  writeFileSync(
    scriptPath,
    `import { createReleaseReadinessContext } from ${JSON.stringify(coreUrl)};
const context = createReleaseReadinessContext({
  scriptUrl: import.meta.url,
  requireTrackedFiles: ${JSON.stringify(requireTrackedFiles)},
});
${body}
`,
  );
  return spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: "utf8",
    env: requireTrackedFiles
      ? {
          ...process.env,
          RELEASE_READINESS_CORE_URL: coreUrl,
          RELEASE_READINESS_ENFORCED_VERSION: RELEASE_READINESS_VERSION,
        }
      : process.env,
  });
};

const initGit = (root) => {
  for (const args of [
    ["init", "-q"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test User"],
    ["add", "-A"],
    ["commit", "-q", "-m", "initial"],
  ]) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
};

test("assertProtoContract handles block comments and URLs inside string literals", (t) => {
  const root = createTempRepo(t);
  writeFileSync(
    join(root, "example.proto"),
    `syntax = "proto3";
package reallyme.example.v1;

/* Block comment with { unmatched brace and message Fake { string x = 1; } */
option (doc_url) = "https://example.com/specs/v1";

enum ExampleErrorReason {
  EXAMPLE_ERROR_REASON_UNSPECIFIED = 0;
  EXAMPLE_ERROR_REASON_INVALID = 1;
}

message ExampleRequest {
  reserved "legacy_field";
  /* another comment */
  string payload = 1; // trailing comment
}
`,
  );
  const ok = runCoreSnippet(root, `context.assertProtoContract("example.proto");`);
  assert.equal(ok.status, 0, ok.stderr);

  writeFileSync(
    join(root, "bad.proto"),
    `syntax = "proto3";
message ExampleRequest {
  reserved "legacy_field";
  string legacy_field = 1;
}
`,
  );
  const bad = runCoreSnippet(root, `context.assertProtoContract("bad.proto");`);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /reuses reserved name legacy_field/u);
});

test("assertProtobufFirstPolicy enforces buf breaking and shared error reason coverage", (t) => {
  const root = createTempRepo(t);
  mkdirSync(join(root, "contracts"), { recursive: true });
  mkdirSync(join(root, "conformance"), { recursive: true });
  writeFileSync(
    join(root, "contracts/README.md"),
    `# Contract
[Engineering Philosophy](https://github.com/reallyme/.github/blob/HEAD/ENGINEERING_PHILOSOPHY.md)
[Architecture Standards](https://github.com/reallyme/.github/blob/e06ea96b209f3e2037f3414024508b78832d0986/ARCHITECTURE.md)
`,
  );
  writeFileSync(
    join(root, "contracts/example.proto"),
    `syntax = "proto3";
package reallyme.example.v1;
enum SharedErrorReason {
  SHARED_ERROR_REASON_UNSPECIFIED = 0;
  SHARED_ERROR_REASON_INVALID_INPUT = 1;
  SHARED_ERROR_REASON_DENIED = 2;
}
message Ping { string id = 1; }
`,
  );
  writeFileSync(
    join(root, "conformance/vectors.json"),
    JSON.stringify({ errors: ["SHARED_ERROR_REASON_INVALID_INPUT", "SHARED_ERROR_REASON_DENIED"] }),
  );
  writeFileSync(
    join(root, ".github/workflows/proto.yml"),
    `name: Proto
on: push
jobs:
  proto:
    runs-on: ubuntu-24.04
    steps:
      - name: Check contract
        run: node scripts/check-proto.mjs
      - name: Check breaking
        run: buf breaking --against '.git#tag=v0.1.0'
      - name: Check Swift
        run: ./scripts/check-swift.sh
`,
  );
  const policyBody = (breakingRun, errorEnum = true) => `context.assertProtobufFirstPolicy({
    contractPath: "contracts/README.md",
    schemaPaths: ["contracts/example.proto"],
    verification: {
      workflow: ".github/workflows/proto.yml",
      job: "proto",
      step: "Check contract",
      run: "node scripts/check-proto.mjs",
    },
    breaking: {
      workflow: ".github/workflows/proto.yml",
      job: "proto",
      step: "Check breaking",
      run: ${JSON.stringify(breakingRun)},
    },
    sdkConformance: {
      sharedFixtures: ["conformance/vectors.json"],
      ${errorEnum ? 'errorReasonEnum: { schemaPath: "contracts/example.proto", enumName: "SharedErrorReason" },' : ""}
      lanes: [{
        sdk: "swift",
        workflow: ".github/workflows/proto.yml",
        job: "proto",
        step: "Check Swift",
        run: "./scripts/check-swift.sh",
      }],
    },
  });`;

  // Write the script before git init so it is tracked.
  writeFileSync(join(root, "scripts/check_release_readiness.mjs"), "// placeholder\n");
  initGit(root);

  const pass = runCoreSnippet(root, policyBody("buf breaking --against '.git#tag=v0.1.0'"), {
    requireTrackedFiles: true,
  });
  assert.equal(pass.status, 0, pass.stderr);

  const suppressed = runCoreSnippet(root, policyBody("buf breaking --against main || true"), {
    requireTrackedFiles: true,
  });
  assert.equal(suppressed.status, 1);
  assert.match(suppressed.stderr, /must execute buf breaking without suppressing failures/u);

  // Missing error reason in shared fixtures must fail.
  writeFileSync(
    join(root, "conformance/vectors.json"),
    JSON.stringify({ errors: ["SHARED_ERROR_REASON_INVALID_INPUT"] }),
  );
  const missingReason = runCoreSnippet(root, policyBody("buf breaking --against '.git#tag=v0.1.0'"), {
    requireTrackedFiles: true,
  });
  assert.equal(missingReason.status, 1);
  assert.match(missingReason.stderr, /do not cover shared error reason SHARED_ERROR_REASON_DENIED/u);
});

test("assertGeneratedProtoHardeningPolicy classifies nested messages and map fields", (t) => {
  const root = createTempRepo(t);
  writeFileSync(
    join(root, "buf.gen.yaml"),
    `version: v2
plugins:
  - local: protoc-gen-reallyme-buffa
    out: gen
    opt:
      - views=true
      - json=true
  - local: protoc-gen-reallyme-buffa-packaging
    out: gen
`,
  );
  writeFileSync(
    join(root, "schema.proto"),
    `syntax = "proto3";
package reallyme.example.v1;
message Outer {
  message Inner {
    string label = 1;
  }
  map<string, bytes> metadata = 1;
  string id = 2;
}
`,
  );
  writeFileSync(
    join(root, "gen.rs"),
    `// @generated by reallyme-buffa-codegen 0.1.5. DO NOT EDIT.\n`,
  );
  const ok = runCoreSnippet(
    root,
    `context.assertGeneratedProtoHardeningPolicy({
      protoSchema: "schema.proto",
      generatedRust: "gen.rs",
      buffaVersion: "0.1.5",
      scalarFieldClassifications: [
        { message: "Outer.Inner", field: "label", kind: "string", sensitivity: "public" },
        { message: "Outer", field: "metadata.key", kind: "string", sensitivity: "public" },
        { message: "Outer", field: "metadata.value", kind: "bytes", sensitivity: "public" },
        { message: "Outer", field: "id", kind: "string", sensitivity: "public" },
      ],
    });`,
  );
  assert.equal(ok.status, 0, ok.stderr);

  const missingNested = runCoreSnippet(
    root,
    `context.assertGeneratedProtoHardeningPolicy({
      protoSchema: "schema.proto",
      generatedRust: "gen.rs",
      buffaVersion: "0.1.5",
      scalarFieldClassifications: [
        { message: "Outer", field: "metadata.key", kind: "string", sensitivity: "public" },
        { message: "Outer", field: "metadata.value", kind: "bytes", sensitivity: "public" },
        { message: "Outer", field: "id", kind: "string", sensitivity: "public" },
      ],
    });`,
  );
  assert.equal(missingNested.status, 1);
  assert.match(missingNested.stderr, /unclassified protobuf scalar field Outer\.Inner\.label:string/u);
});

test("repository shape and Swift bridge exceptions enforce expires dates when provided", (t) => {
  const root = createTempRepo(t);
  for (const dir of ["test", "docs", "custom-root", "Sources"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, "test/a.txt"), "ok\n");
  writeFileSync(join(root, "docs/a.md"), "# doc\n");
  writeFileSync(join(root, ".github/workflows/ci.yml"), "name: CI\n");
  writeFileSync(join(root, "custom-root/a.txt"), "ok\n");
  writeFileSync(join(root, "Package.swift"), "StrictConcurrency warnings-as-errors\n");
  const swiftBridge = "final class Bridge: @unchecked Sendable {}\n";
  writeFileSync(join(root, "Sources/Bridge.swift"), swiftBridge);
  const bridgeDigest = createHash("sha256").update(swiftBridge).digest("hex");
  writeFileSync(join(root, "scripts/check_release_readiness.mjs"), "// placeholder\n");
  initGit(root);

  const expiredShape = runCoreSnippet(
    root,
    `context.assertRepositoryShapePolicy({
      archetype: "tooling",
      requiredLanes: ["test", "docs", "scripts", ".github"],
      exceptions: [{ path: "custom-root", reason: "build-tool", expires: "2020-01-01" }],
      requireReleaseReadiness: false,
    });`,
  );
  assert.equal(expiredShape.status, 1);
  assert.match(expiredShape.stderr, /expired on 2020-01-01/u);

  const validShape = runCoreSnippet(
    root,
    `context.assertRepositoryShapePolicy({
      archetype: "tooling",
      requiredLanes: ["test", "docs", "scripts", ".github"],
      exceptions: [
        { path: "custom-root", reason: "build-tool", expires: "2099-12-31" },
        { path: "Sources", reason: "build-tool", expires: "2099-12-31" },
      ],
      requireReleaseReadiness: false,
    });`,
  );
  assert.equal(validShape.status, 0, validShape.stderr);

  const expiredSwift = runCoreSnippet(
    root,
    `context.assertSwiftSourcePolicy({
      roots: ["Sources"],
      configuration: { files: [{ path: "Package.swift", required: ["StrictConcurrency", "warnings-as-errors"] }] },
      verification: [{ roles: ["format", "lint", "build", "test"], command: "true", args: [] }],
      auditedConcurrencyBridges: [{
        path: "Sources/Bridge.swift",
        digest: ${JSON.stringify(bridgeDigest)},
        reason: "Audited lock-protected bridge to C ABI for Swift concurrency boundary.",
        tokens: ["@unchecked Sendable"],
        expires: "2020-01-01",
      }],
    });`,
  );
  assert.equal(expiredSwift.status, 1);
  assert.match(expiredSwift.stderr, /expired on 2020-01-01/u);
});

test("public release validates otherReleases expiry and publish provenance", (t) => {
  const root = createTempRepo(t);
  writeFileSync(join(root, ".github/workflows/custom-release.yml"), "name: Custom\non: workflow_dispatch\n");
  writeFileSync(
    join(root, ".github/workflows/npm-publish.yml"),
    `name: Publish npm
on: workflow_dispatch
jobs:
  publish:
    runs-on: ubuntu-24.04
    steps:
      - name: Publish
        run: npm publish --access public --provenance
`,
  );
  writeFileSync(
    join(root, ".github/workflows/npm-publish-no-prov.yml"),
    `name: Publish npm
on: workflow_dispatch
jobs:
  publish:
    runs-on: ubuntu-24.04
    steps:
      - name: Publish
        run: npm publish --access public
`,
  );
  const context = createReleaseReadinessContext({
    scriptUrl: pathToFileURL(join(root, "scripts/check.mjs")).href,
    requireTrackedFiles: false,
  });
  const tracked = new Set([
    ".github/workflows/custom-release.yml",
    ".github/workflows/npm-publish.yml",
    ".github/workflows/npm-publish-no-prov.yml",
  ]);
  const throwingContext = { ...context, fail: (message) => { throw new Error(message); } };
  assert.throws(
    () => readPublicRelease(throwingContext, tracked, {
      otherReleases: [{ workflow: "custom-release.yml", reason: "Custom release", expires: "2020-01-01" }],
    }, []),
    /expired on 2020-01-01/u,
  );
  const ok = readPublicRelease(throwingContext, tracked, {
    otherReleases: [{ workflow: "custom-release.yml", reason: "Custom release", expires: "2099-12-31" }],
  }, []);
  assert.equal(ok, null);

  assertPublishProvenanceWorkflow(throwingContext, ".github/workflows/npm-publish.yml", "npm");
  assert.throws(
    () => assertPublishProvenanceWorkflow(throwingContext, ".github/workflows/npm-publish-no-prov.yml", "npm"),
    /must attest build provenance unconditionally/u,
  );
});

test("check-before-push resolves code workflow from release-readiness.json when rust-ci.yml is absent", (t) => {
  const root = createTempRepo(t);
  mkdirSync(join(root, "conformance/upstream"), { recursive: true });
  const script = join(root, "scripts/check-before-push.mjs");
  copyFileSync(new URL("../scripts/check-before-push.mjs", import.meta.url), script);
  writeFileSync(
    join(root, "git"),
    `#!/bin/sh
case "$1" in
rev-parse) echo ${fullSha} ;;
status) ;;
*) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(join(root, "scripts/run-consumer-check.mjs"), 'console.log("live");');
  writeFileSync(join(root, "conformance/upstream/tests.json"), "{}");
  writeFileSync(join(root, "scripts/check_conformance_coverage.mjs"), 'console.log("cov");');
  writeFileSync(
    join(root, "scripts/check_upstream_checkout_pins.mjs"),
    'export const upstreamCheckoutPinFailures = (_, workflow) => workflow === "custom-ok" ? [] : ["mismatch"];',
  );
  writeFileSync(
    join(root, ".github/release-readiness.json"),
    JSON.stringify({ schema: 1, lanes: { code: { workflow: "custom-code.yml" } } }),
  );
  writeFileSync(join(root, ".github/workflows/custom-code.yml"), "custom-ok");
  const result = spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: root },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Release candidate checks passed/u);
});

test("ReallyMe dependencies require caret or caret-equivalent ranges across npm, Swift, Gradle, and Maven", () => {
  const files = new Map([
    ["packages/app/package.json", JSON.stringify({
      name: "app",
      private: true,
      dependencies: { "@reallyme/crypto": "0.5.1", "third-party": "1.2.3" },
      devDependencies: { "@reallyme/codec": "=0.4.7" },
    })],
    ["Package.swift", `// swift-tools-version: 6.0
let package = Package(
  name: "Demo",
  dependencies: [
    .package(url: "https://github.com/reallyme/crypto.git", exact: "0.5.1"),
    .package(url: "https://github.com/reallyme/codec.git", "0.4.0"..<"0.5.0"),
    .package(url: "https://github.com/reallyme/csecp256k1", .upToNextMinor(from: "0.1.0")),
    .package(url: "https://github.com/reallyme/identity", .upToNextMajor(from: "1.0.0")),
    .package(url: "https://github.com/reallyme/zerozero", .upToNextMinor(from: "0.0.1")),
    .package(url: "https://github.com/reallyme/jose.git", from: "1.2.0"),
    .package(url: "https://github.com/reallyme/cose.git", from: "0.3.0"),
  ]
)
`],
    ["packages/kotlin/build.gradle.kts", `dependencies {
  implementation("me.really:crypto:0.5.1")
  implementation("me.really:codec:[0.4.0,0.5.0)")
}
`],
    ["packages/maven/pom.xml", `<project><dependencies>
  <dependency><groupId>me.really</groupId><artifactId>jose</artifactId><version>0.2.1</version></dependency>
  <dependency><groupId>me.really</groupId><artifactId>cose</artifactId><version>[0.2.1,0.3.0)</version></dependency>
</dependencies></project>
`],
  ]);
  const context = { readText: (p) => files.get(p), readJson: (p) => JSON.parse(files.get(p)) };
  const result = checkDependencySources(context, new Set(files.keys()), () => ({ stdout: "{}" }));
  assert.deepEqual(
    result.violations.map(({ ecosystem, dependency, requirement }) => [ecosystem, dependency, requirement]),
    [
      ["swift", "reallyme/crypto", "0.5.1"],
      ["swift", "reallyme/zerozero", "upToNextMinor:0.0.1"],
      ["swift", "reallyme/cose", "0.3.0"],
      ["npm", "@reallyme/crypto", "0.5.1"],
      ["npm", "@reallyme/codec", "=0.4.7"],
      ["maven", "me.really:crypto", "0.5.1"],
      ["maven", "me.really:jose", "0.2.1"],
    ],
  );
});

test("multi-language dependency validation runs native checks for npm, Swift, Gradle, and Maven", async () => {
  const integrity = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;
  const files = new Map([
    ["packages/ts/package.json", JSON.stringify({
      name: "ts-pkg",
      scripts: { check: "node -e 1" },
      dependencies: { "@reallyme/crypto": "^0.5.3" },
    })],
    ["packages/ts/package-lock.json", JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { "@reallyme/crypto": "^0.5.3" } },
        "node_modules/@reallyme/crypto": {
          version: "0.5.3",
          resolved: "https://registry.npmjs.org/@reallyme/crypto/-/crypto-0.5.3.tgz",
          integrity,
        },
      },
    })],
    ["Package.swift", '// swift-tools-version: 6.0\n'],
    ["Package.resolved", JSON.stringify({ version: 3, pins: [] })],
    ["packages/kotlin/gradlew", "#!/bin/sh\n"],
    ["packages/kotlin/gradle.lockfile", "empty=\n"],
  ]);
  const context = { readText: (p) => files.get(p), readJson: (p) => JSON.parse(files.get(p)) };
  const invoked = [];
  const run = (command, args) => {
    invoked.push([command, ...args]);
    if (command === "npm" && args[0] === "audit") {
      return {
        stdout: JSON.stringify({
          auditReportVersion: 2,
          vulnerabilities: {},
          metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
        }),
      };
    }
    return { stdout: "", stderr: "" };
  };
  const lookup = async () => ({ stable: ["0.5.3"], published: ["0.5.3"] });
  const fetchAdvisories = async () => Response.json({ results: [] });
  await checkDependencyMaintenance({
    context,
    trackedFiles: new Set(files.keys()),
    root: process.cwd(),
    validate: true,
    run,
    lookup,
    fetchAdvisories,
  });
  assert(invoked.some((cmd) => cmd[0] === "npm" && cmd[1] === "run" && cmd[2] === "check"));
  assert(invoked.some((cmd) => cmd[0] === "swift" && cmd[1] === "test"));
  assert(invoked.some((cmd) => cmd[0] === "./gradlew" && cmd[1] === "check"));
});

test("repository privacy blocks Gemini and other AI co-author trailers in commits", (t) => {
  assert.doesNotThrow(() => assertNoAiAttribution("Fix bug\n\nCo-Authored-By: Jane Doe <jane@example.com>\nSee https://github.com/anthropics/buffa"));
  for (const forbidden of [
    "Fix bug\n\nCo-Authored-By: Gemini <gemini@google.com>",
    "Fix bug\n\nCo-authored-by: Google DeepMind Gemini <noreply@google.com>",
    "Fix bug\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
    "Fix bug\n\nGenerated by Gemini",
  ]) {
    assert.throws(
      () => assertNoAiAttribution(forbidden),
      (error) => error instanceof RepositoryPrivacyError && error.code === "FORBIDDEN_AI_ATTRIBUTION",
    );
  }

  const root = createTempRepo(t);
  writeFileSync(join(root, "README.md"), "# Demo\n");
  initGit(root);
  // These are local commits in an independent repository. The workflow's
  // event refers to a documentation baseline that exists only in its checkout.
  const env = { ...process.env, GITHUB_ACTIONS: "" };
  const gitOptions = { cwd: root, encoding: "utf8", env };
  installPrivacyHooks({ root, env });
  writeFileSync(join(root, "README.md"), "# Demo updated\n");
  const staged = spawnSync("git", ["add", "README.md"], gitOptions);
  assert.equal(staged.status, 0, staged.stderr);
  const blocked = spawnSync(
    "git",
    ["commit", "-m", "Update readme\n\nCo-Authored-By: Gemini <gemini@google.com>"],
    gitOptions,
  );
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /FORBIDDEN_AI_ATTRIBUTION/u);
  const allowed = spawnSync("git", ["commit", "-m", "Update readme"], gitOptions);
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("Go, Python, and .NET checks activate only when those languages are present", async () => {
  const files = new Map([
    ["packages/go/go.mod", `module github.com/reallyme/identity-go

go 1.24

require (
  github.com/reallyme/crypto v0.5.1
  golang.org/x/crypto v0.35.0
)

replace github.com/reallyme/crypto => ../local-crypto
`],
    ["packages/dotnet/Identity.csproj", `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup>
    <PackageReference Include="ReallyMe.Crypto" Version="[0.5.1]" />
    <PackageReference Include="ReallyMe.Codec" Version="[0.4.0,0.5.0)" />
  </ItemGroup>
</Project>
`],
    ["packages/dotnet/packages.lock.json", JSON.stringify({
      version: 1,
      dependencies: {
        "net9.0": {
          "ReallyMe.Crypto": { type: "Direct", resolved: "0.5.1" },
          "System.Memory": { type: "Transitive", resolved: "4.5.5" },
        },
      },
    })],
    ["packages/python/pyproject.toml", `[project]
name = "reallyme-identity"
dependencies = [
  "reallyme-crypto==0.5.1",
  "reallyme-codec>=0.4.0,<0.5.0",
]
`],
    ["packages/python/uv.lock", `[[package]]
name = "reallyme-crypto"
version = "0.5.1"

[[package]]
name = "cryptography"
version = "44.0.1"
`],
  ]);
  const tracked = new Set(files.keys());
  const context = { readText: (p) => files.get(p), readJson: (p) => JSON.parse(files.get(p)) };

  // Dependabot projects include gomod, nuget, uv only because those files exist.
  const projects = dependencyUpdateProjects(context, tracked);
  assert.deepEqual(projects.get("gomod"), ["/packages/go"]);
  assert.deepEqual(projects.get("nuget"), ["/packages/dotnet"]);
  assert.deepEqual(projects.get("uv"), ["/packages/python"]);
  const emptyProjects = dependencyUpdateProjects(context, new Set());
  assert.equal(emptyProjects.has("gomod"), false);
  assert.equal(emptyProjects.has("nuget"), false);
  assert.equal(emptyProjects.has("uv"), false);

  // Source range checks catch Go replace, .NET exact bracket pin, and Python == pin.
  const ranges = checkDependencySources(context, tracked, () => ({ stdout: "{}" }));
  assert.deepEqual(
    ranges.violations.map(({ ecosystem, dependency }) => [ecosystem, dependency]),
    [
      ["nuget", "ReallyMe.Crypto"],
      ["go", "source/replace"],
      ["pypi", "reallyme-crypto"],
    ],
  );

  // Freshness + OSV + --validate cover Go, .NET, and Python.
  const invoked = [];
  const run = (command, args) => {
    invoked.push([command, ...args]);
    return { stdout: "", stderr: "" };
  };
  const lookup = async (kind, name) => {
    const versions = ({
      "go:github.com/reallyme/crypto": ["0.5.1", "0.5.3"],
      "go:golang.org/x/crypto": ["0.35.0", "0.35.1"],
      "nuget:reallyme.crypto": ["0.5.1", "0.5.2"],
      "nuget:system.memory": ["4.5.5", "4.6.0"],
      "pypi:reallyme-crypto": ["0.5.1", "0.5.4"],
      "pypi:cryptography": ["44.0.1", "44.0.2"],
    })[`${kind}:${name.toLowerCase()}`];
    assert(versions, `${kind}:${name}`);
    return { stable: versions, published: versions };
  };
  const fetchAdvisories = async (_url, options) =>
    Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) });
  const maintenance = await checkDependencyMaintenance({
    context,
    trackedFiles: tracked,
    root: process.cwd(),
    validate: true,
    run,
    lookup,
    fetchAdvisories,
  });
  assert.equal(maintenance.updates.length, 6);
  assert(invoked.some((cmd) => cmd[0] === "go" && cmd[1] === "test"));
  assert(invoked.some((cmd) => cmd[0] === "uv" && cmd[1] === "run" && cmd[2] === "pytest"));
  assert(invoked.some((cmd) => cmd[0] === "dotnet" && cmd[1] === "test"));

  // Protobuf-first source checks cover C#, Go, and Python production files while skipping tests.
  const protoFiles = new Map([
    ["proto/example.proto", 'syntax = "proto3"; message Example { string id = 1; }'],
    ["sdk/dotnet/Client.cs", "public class Client { object x = JsonSerializer.Deserialize<object>(s); }"],
    ["sdk/dotnet/Tests/ClientTests.cs", "public class ClientTests { object x = JsonSerializer.Deserialize<object>(s); }"],
    ["sdk/go/client.go", "package sdk\nfunc Call() { json.Marshal(x) }"],
    ["sdk/go/client_test.go", "package sdk\nfunc TestCall() { json.Marshal(x) }"],
    ["sdk/python/client.py", "def call(x):\n    return json.dumps(x)\n"],
    ["sdk/python/test_client.py", "def test_call():\n    return json.dumps({})\n"],
  ]);
  const diagnostics = [];
  assertProtobufSources({
    trackedFiles: new Set(protoFiles.keys()),
    readText: (p) => protoFiles.get(p),
    fail: (msg) => diagnostics.push(msg),
  });
  assert(diagnostics.some((d) => d.includes("sdk/dotnet/Client.cs")));
  assert(diagnostics.some((d) => d.includes("sdk/go/client.go")));
  assert(diagnostics.some((d) => d.includes("sdk/python/client.py")));
  assert(!diagnostics.some((d) => d.includes("ClientTests.cs") || d.includes("client_test.go") || d.includes("test_client.py")));
});

test("protobuf-json allows single-pass streaming DeserializeSeed guarded JSON decoding", () => {
  const codecSchema = "reallyme/codec/v1/codec.proto";
  const codecOutput = "crates/proto/src/generated/buffa/reallyme.codec.v1.codec.rs";
  const generated = [
    "// @generated by reallyme-buffa-codegen 0.1.4. DO NOT EDIT.",
    `// source: ${codecSchema}`,
    "impl ::buffa::Message for CodecJsonDecodeRequest {}",
    "impl ::buffa::Message for CodecJsonDecodeResult {}",
    "impl ::buffa::Message for CodecJsonLimits {}",
    "impl ::buffa::Message for CodecJsonValue {}",
  ].join("\n");
  const baseFiles = [
    [codecSchema, 'syntax = "proto3"; message CodecJsonDecodeRequest {} message CodecJsonDecodeResult {} message CodecJsonLimits {} message CodecJsonValue {}'],
    ["Cargo.toml", '[workspace.dependencies]\nbuffa = { package = "reallyme-buffa", version = "^0.1.4", features = ["json", "zeroize"] }\n'],
    ["crates/proto/Cargo.toml", "[dependencies]\nbuffa = { workspace = true }\n"],
    ["crates/codec/Cargo.toml", "[dependencies]\nbuffa = { workspace = true }\n"],
    ["buf.gen.yaml", "plugins:\n  - local: protoc-gen-reallyme-buffa\n    out: crates/proto/src/generated/buffa\n    opt:\n      - json=true\n      - zeroize=true\n"],
    [codecOutput, generated],
  ];
  const streamingDecode = `use serde::de::DeserializeSeed;
use serde::Deserializer;
fn decode(input: &[u8], limits: Option<&Limits>) -> Result<DecodeResult, JsonError> {
  let mut budget = Budget::new(limits)?;
  if input.len() > budget.input { return Err(limit()); }
  budget.scan(input.len())?;
  let mut parser = serde_json::Deserializer::from_slice(input);
  let value = DeserializeSeed::deserialize(ValueSeed { budget: &mut budget, depth: 0 }, &mut parser).map_err(|_| invalid_json())?;
  parser.end().map_err(|_| invalid_json())?;
  Ok(DecodeResult { value: MessageField::some(value), })
}
impl<'de> DeserializeSeed<'de> for ValueSeed<'_> {
  type Value = Value;
  fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
    self.budget.node().map_err(serde::de::Error::custom)?;
    deserializer.deserialize_any(ValueVisitor { budget: self.budget, depth: self.depth })
  }
}
impl<'de> Visitor<'de> for ValueVisitor<'_> {
  fn visit_seq<A: SeqAccess<'de>>(self, mut input: A) -> Result<Value, A::Error> {
    let next = self.depth.checked_add(1).ok_or_else(overflow)?;
    if next > self.budget.depth { return Err(limit()); }
    while let Some(item) = input.next_element_seed(ValueSeed { budget: self.budget, depth: next })? {}
    Ok(Value::default())
  }
  fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Value, A::Error> {
    let next = self.depth.checked_add(1).ok_or_else(overflow)?;
    if next > self.budget.depth { return Err(limit()); }
    while let Some(name) = input.next_key_seed(KeySeed { budget: self.budget })? {
      if dup { return Err(self.budget.reject(JsonError::new(R::CODEC_ERROR_REASON_CANONICAL_JSON_DUPLICATE_PROPERTY))); }
      let val = input.next_value_seed(ValueSeed { budget: self.budget, depth: next })?;
    }
    Ok(Value::default())
  }
}`;
  const runScan = (code) => {
    const map = new Map([...baseFiles, ["crates/codec/src/json/decode.rs", code]]);
    assertProtobufSources({
      trackedFiles: new Set(map.keys()),
      readText: (p) => map.get(p),
      fail: (msg) => { throw new Error(msg); },
    });
  };
  runScan(streamingDecode);
  assert.throws(() => runScan(streamingDecode.replace("self.budget.node()", "Ok(())")), /handwritten JSON/u);
  assert.throws(() => runScan(streamingDecode + "\nfn extra() { serde_json::from_slice(b\"{}\"); }"), /handwritten JSON/u);
});

test("assertGeneratedProtoHardeningPolicy enforces transitive sensitive-owner closure and SENSITIVE comments", (t) => {
  const root = createTempRepo(t);
  const buffaMessage = (rustName, fullName, fields) => `impl ::buffa::MessageName for ${rustName} {
  const FULL_NAME: &'static str = "${fullName}";
}
pub struct ${rustName} { ${fields.map((f) => `pub ${f}: (),`).join(" ")} }
impl ::buffa::sensitive::Zeroize for ${rustName} { fn zeroize(&mut self) {} }
impl ::buffa::sensitive::ZeroizeOnDrop for ${rustName} {}
impl ::core::ops::Drop for ${rustName} { fn drop(&mut self) { ::buffa::sensitive::Zeroize::zeroize(self); } }
impl<'de> ::serde::Deserialize<'de> for ${rustName} {
  fn deserialize<D>(_: D) -> Result<Self, D::Error> { let _ = ::buffa::sensitive::JsonErrorReason::UnknownField; unimplemented!() }
}
impl ::core::fmt::Debug for ${rustName} {
  fn fmt(&self, f: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result { f.debug_struct("${rustName}")${fields.map((f) => `.field("${f}", &::core::format_args!("[REDACTED]"))`).join("")}.finish() }
}
`;
  writeFileSync(
    join(root, "buf.gen.yaml"),
    `version: v2
plugins:
  - local: protoc-gen-reallyme-buffa
    out: gen
    opt:
      - views=true
      - json=true
      - zeroize=true
      - unknown_fields=false
      - deny_unknown_json_fields=true
      - borrowed_views_only_in=.example.v1.Inner
      - borrowed_views_only_in=.example.v1.Outer
      - bytes_type_custom_in=.example.v1.Inner=crate::SecretBytes
      - json_policy_type=crate::SecretBytes
  - local: protoc-gen-reallyme-buffa-packaging
    out: gen
`,
  );
  writeFileSync(
    join(root, "schema.proto"),
    `syntax = "proto3";
package example.v1;
message Inner {
  bytes secret = 1; // SENSITIVE: private key material
}
message Outer {
  Inner inner = 1;
}
`,
  );
  const innerOnlyRust = `// @generated by reallyme-buffa-codegen 0.1.5. DO NOT EDIT.\n${buffaMessage("Inner", "example.v1.Inner", ["secret"])}`;
  const bothRust = `${innerOnlyRust}\n${buffaMessage("Outer", "example.v1.Outer", ["inner"])}`;
  const snippet = `context.assertGeneratedProtoHardeningPolicy({
    protoSchema: "schema.proto",
    generatedRust: "gen.rs",
    buffaVersion: "0.1.5",
    scalarFieldClassifications: [
      { message: "Inner", field: "secret", kind: "bytes", sensitivity: "sensitive" },
    ],
  });`;

  // Missing Outer hardening must fail due to transitive closure.
  writeFileSync(join(root, "gen.rs"), innerOnlyRust);
  const missingOuter = runCoreSnippet(root, snippet);
  assert.equal(missingOuter.status, 1);
  assert.match(missingOuter.stderr, /missing native Buffa message \.example\.v1\.Outer/u);

  // Hardening both Inner and Outer passes.
  writeFileSync(join(root, "gen.rs"), bothRust);
  const ok = runCoreSnippet(root, snippet);
  assert.equal(ok.status, 0, ok.stderr);

  const handleSchema = `syntax = "proto3";
package example.v1;
message Empty {}
message Inline { bool flag = 1; }
message Inner {
  // SENSITIVE: caller-local provider reference.
  optional uint64 signer_handle = 1;
}
`;
  const handleRust = "// @generated by reallyme-buffa-codegen 0.1.5. DO NOT EDIT.\n" +
    buffaMessage("Inner", "example.v1.Inner", ["signer_handle", "other"])
      .replace("pub signer_handle: ()", "pub signer_handle: ::core::option::Option<u64>")
      .replace(
        "fn zeroize(&mut self) {}",
        "fn zeroize(&mut self) { ::buffa::sensitive::zeroize_option(&mut self.signer_handle); ::buffa::sensitive::Zeroize::zeroize(&mut self.other); }",
      );
  const onlyHandle = snippet.replace(/scalarFieldClassifications: \[[^\]]*\]/u, "scalarFieldClassifications: []");
  writeFileSync(join(root, "schema.proto"), handleSchema);
  writeFileSync(join(root, "gen.rs"), handleRust);
  const accepted = runCoreSnippet(root, onlyHandle);
  assert.equal(accepted.status, 0, accepted.stderr);
  // Multi-line rustfmt wrapping with trailing comma is also accepted.
  writeFileSync(
    join(root, "gen.rs"),
    handleRust.replace(
      "::buffa::sensitive::zeroize_option(&mut self.signer_handle);",
      "::buffa::sensitive::zeroize_option(\n                &mut self.signer_handle,\n            );",
    ),
  );
  const wrapped = runCoreSnippet(root, onlyHandle);
  assert.equal(wrapped.status, 0, wrapped.stderr);
  for (const [before, after] of [
    ["Option<u64>", "Option<u32>"],
    ["&mut self.signer_handle", "&mut self.other"],
    ["::buffa::sensitive::zeroize_option(&mut self.signer_handle);", "::buffa::sensitive::Zeroize::zeroize(&mut self.signer_handle);"],
    ["::buffa::sensitive::zeroize_option(&mut self.signer_handle);", "::buffa::sensitive::clear_option(&mut self.signer_handle);"],
    ["::buffa::sensitive::zeroize_option(&mut self.signer_handle);", "/* ::buffa::sensitive::zeroize_option(&mut self.signer_handle); */"],
    ['.field("signer_handle"', '.field("other"'],
    ['.field("signer_handle", &::core::format_args!("[REDACTED]"))', '/* .field("signer_handle", &::core::format_args!("[REDACTED]")) */'],
  ]) {
    writeFileSync(join(root, "gen.rs"), handleRust.replace(before, after));
    const invalid = runCoreSnippet(root, onlyHandle);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /sensitive integer/u);
  }
  writeFileSync(join(root, "schema.proto"), handleSchema.replace("uint64 signer_handle", "sint64 exp"));
  writeFileSync(join(root, "gen.rs"), handleRust.replaceAll("signer_handle", "exp").replace("Option<u64>", "Option<i64>"));
  const date = runCoreSnippet(root, onlyHandle);
  assert.equal(date.status, 0, date.stderr);
  for (const modifier of ["repeated", "required", ""]) {
    writeFileSync(join(root, "schema.proto"), handleSchema.replace("optional", modifier));
    assert.match(runCoreSnippet(root, onlyHandle).stderr, /marks non-text field/u);
  }

  // Non-text // SENSITIVE: annotation must fail closed.
  writeFileSync(
    join(root, "schema.proto"),
    `syntax = "proto3";
package example.v1;
message Inner {
  bytes secret = 1;
  uint64 secret_epoch = 2; // SENSITIVE: non-text secret counter
}
`,
  );
  const nonText = runCoreSnippet(root, snippet);
  assert.equal(nonText.status, 1);
  assert.match(nonText.stderr, /marks non-text field Inner\.secret_epoch \(uint64\) as SENSITIVE/u);
});

test("Linux JNI glibc floor verification checks symbol versions and Maven preflight steps", (t) => {
  const clean = checkGlibcFloor("  0x0010:   Name: GLIBC_2.2.5\n  0x0020:   Name: GLIBC_2.31\n", "2.31");
  assert.equal(clean.ok, true);
  assert.equal(clean.maxFound, "2.31");

  const leaked = checkGlibcFloor("  0x0010:   Name: GLIBC_2.17\n  0x0020:   Name: GLIBC_2.39\n", "2.31");
  assert.equal(leaked.ok, false);
  assert.deepEqual(leaked.violations, ["2.39"]);

  const root = createTempRepo(t);
  writeFileSync(
    join(root, ".github/workflows/maven-preflight.yml"),
    `name: Maven Preflight
on: workflow_dispatch
jobs:
  package:
    runs-on: ubuntu-24.04
    steps:
      - name: Verify Linux JNI glibc floor
        run: node .release-readiness/scripts/run-consumer-check.mjs --check-jni-glibc "$PUBLICATION_PATH" 2.31
`,
  );
  writeFileSync(
    join(root, ".github/workflows/maven-preflight-missing.yml"),
    `name: Maven Preflight
on: workflow_dispatch
jobs:
  package:
    runs-on: ubuntu-24.04
    steps:
      - name: Build
        run: ./gradlew build
`,
  );
  const context = createReleaseReadinessContext({
    scriptUrl: pathToFileURL(join(root, "scripts/check.mjs")).href,
    requireTrackedFiles: false,
  });
  const throwingContext = { ...context, fail: (msg) => { throw new Error(msg); } };
  assertLinuxJniGlibcFloorWorkflow(throwingContext, ".github/workflows/maven-preflight.yml", "2.31");
  assert.throws(
    () => assertLinuxJniGlibcFloorWorkflow(throwingContext, ".github/workflows/maven-preflight-missing.yml", "2.31"),
    /GLIBC_2\.31/u,
  );
});

test("approvedHolds allows 30-day bounded approved dependency holds and rejects >30-day extensions", () => {
  const tracked = new Set([".github/dependency-maintenance.json", "Cargo.lock"]);
  const hold = {
    kind: "crate",
    path: "Cargo.lock",
    name: "rsa",
    current: "0.9.8",
    latest: "0.10.0",
    reason: "Upstream 0.10 breaks PKCS#1 v1.5 API; migration scheduled.",
    approvedBy: "brent",
    approvedOn: "2026-12-19",
    expires: "2027-01-18",
  };
  const read = (policy, today = "2026-12-19") =>
    readDependencyExceptions({ readJson: () => policy }, tracked, today);

  // Valid 30-day approved hold passes.
  const accepted = read({ schema: 1, exceptions: [], approvedHolds: [hold] });
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].approvedBy, "brent");

  // >30-day extension (31 days) must fail closed.
  assert.throws(
    () => read({ schema: 1, exceptions: [], approvedHolds: [{ ...hold, expires: "2027-01-19" }] }),
    (error) => error.code === "HOLD_EXTENSION_EXCEEDS_30_DAYS",
  );

  // Missing approvedBy in approvedHolds must fail closed.
  const { approvedBy: _, ...withoutApprover } = hold;
  assert.throws(
    () => read({ schema: 1, exceptions: [], approvedHolds: [withoutApprover] }),
    (error) => error.code === "INVALID_DEPENDENCY_EXCEPTION",
  );
});

test("assertSwiftSourcePolicy rejects Swift inout property wiping (F-03 COW bug) while allowing owned variable wipes", (t) => {
  const runSwiftPolicy = (swiftSource) => {
    const root = createTempRepo(t);
    mkdirSync(join(root, "Sources/Demo"), { recursive: true });
    writeFileSync(join(root, "Package.swift"), "StrictConcurrency warnings-as-errors\n");
    writeFileSync(join(root, "Sources/Demo/Wipe.swift"), swiftSource);
    initGit(root);
    return runCoreSnippet(
      root,
      `context.assertSwiftSourcePolicy({
        roots: ["Sources"],
        configuration: { files: [{ path: "Package.swift", required: ["StrictConcurrency"] }] },
        verification: [{ roles: ["format", "lint", "build", "test"], command: "true", args: [] }],
      });`,
    );
  };

  // Direct owned variable and self stored property wipes are allowed.
  const ok = runSwiftPolicy(`final class Holder {
  private var key: [UInt8] = []
  func close() {
    var local: [UInt8] = []
    clearOwned(&local)
    clearOwned(&key)
    clearOwned(&self.key)
  }
}
`);
  assert.equal(ok.status, 0, ok.stderr);

  // Passing a SwiftProtobuf message property or oneof computed property as inout triggers COW copies.
  const badField = runSwiftPolicy(`func wipe(_ message: inout ProtoMessage) {
  ReallyMeJOSEMemory.clearOwned(&message.protectedHeaderJson)
}
`);
  assert.equal(badField.status, 1);
  assert.match(badField.stderr, /COW copies/u);

  const badOneof = runSwiftPolicy(`func wipe(_ message: inout ProtoResponse) {
  switch message.outcome {
  case .result: clearSensitiveFields(&message.result)
  case nil: break
  }
}
`);
  assert.equal(badOneof.status, 1);
  assert.match(badOneof.stderr, /COW copies/u);
});

test("assertWorkflowPrivacyWiring catches broken publish-time and fuzz-crash privacy wiring (F-01, F-07)", (t) => {
  const checkWiring = ({ gitignore, fuzzGitignore, workflowName, workflowContent, includeScript = true }) => {
    const root = createTempRepo(t);
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    if (gitignore) writeFileSync(join(root, ".gitignore"), gitignore);
    if (fuzzGitignore) {
      mkdirSync(join(root, "fuzz"), { recursive: true });
      writeFileSync(join(root, "fuzz/.gitignore"), fuzzGitignore);
    }
    if (includeScript) {
      writeFileSync(join(root, "scripts/check_release_privacy.py"), "#!/usr/bin/env python3\n");
      writeFileSync(join(root, "scripts/check_repository_privacy.py"), "#!/usr/bin/env python3\n");
    }
    writeFileSync(join(root, ".github/workflows", workflowName), workflowContent);
    return runCoreSnippet(root, "context.assertWorkflowPrivacyWiring();");
  };

  // F-01: check_release_privacy.py on gitignored build/npm/... without --release-payload fails.
  const brokenNpm = checkWiring({
    gitignore: "build/\n",
    workflowName: "npm-package-release.yml",
    workflowContent: `name: npm
on: workflow_dispatch
jobs:
  publish:
    runs-on: ubuntu-24.04
    steps:
      - name: Promote exact verified npm tarball
        run: |
          python3 scripts/check_repository_privacy.py index
          python3 scripts/check_release_privacy.py "build/npm/pkg-1.0.0.tgz"
`,
  });
  assert.equal(brokenNpm.status, 1);
  assert.match(brokenNpm.stderr, /without --release-payload/u);

  // Passing --release-payload npm satisfies F-01.
  const fixedNpm = checkWiring({
    gitignore: "build/\n",
    workflowName: "npm-package-release.yml",
    workflowContent: `name: npm
on: workflow_dispatch
jobs:
  publish:
    runs-on: ubuntu-24.04
    steps:
      - name: Promote exact verified npm tarball
        run: |
          python3 scripts/check_repository_privacy.py index
          python3 scripts/check_release_privacy.py --release-payload npm "build/npm/pkg-1.0.0.tgz"
`,
  });
  assert.equal(fixedNpm.status, 0, fixedNpm.stderr);

  // F-07: check-artifact-privacy on gitignored fuzz/artifacts without release-payload fails.
  const brokenFuzz = checkWiring({
    fuzzGitignore: "artifacts/\n",
    workflowName: "fuzz.yml",
    workflowContent: `name: Fuzz
on: workflow_dispatch
jobs:
  scheduled:
    runs-on: ubuntu-latest
    steps:
      - name: Check artifact privacy
        id: artifact-privacy-5
        if: failure()
        uses: ./.github/actions/check-artifact-privacy
        with:
          path: fuzz/artifacts/\${{ matrix.target }}
      - name: Upload crash artifacts
        if: \${{ (failure()) && steps.artifact-privacy-5.outcome == 'success' }}
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
`,
  });
  assert.equal(brokenFuzz.status, 1);
  assert.match(brokenFuzz.stderr, /without a release-payload capability/u);

  // Providing release-payload satisfies F-07.
  const fixedFuzz = checkWiring({
    fuzzGitignore: "artifacts/\n",
    workflowName: "fuzz.yml",
    workflowContent: `name: Fuzz
on: workflow_dispatch
jobs:
  scheduled:
    runs-on: ubuntu-latest
    steps:
      - name: Check artifact privacy
        id: artifact-privacy-5
        if: failure()
        uses: ./.github/actions/check-artifact-privacy
        with:
          path: fuzz/artifacts/\${{ matrix.target }}
          release-payload: fuzz-crash-artifacts
      - name: Upload crash artifacts
        if: \${{ (failure()) && steps.artifact-privacy-5.outcome == 'success' }}
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9
`,
  });
  assert.equal(fixedFuzz.status, 0, fixedFuzz.stderr);
});

test("assertGeneratedProtoHardeningPolicy handles multiline proto declarations, oneof sensitive fields, and indented Rust blocks (F-21)", (t) => {
  const root = createTempRepo(t);
  mkdirSync(join(root, "proto"), { recursive: true });
  mkdirSync(join(root, "src/gen"), { recursive: true });
  writeFileSync(join(root, "buf.gen.yaml"), `version: v2
plugins:
  - local: protoc-gen-reallyme-buffa
    out: src/gen
    opt:
      - views=true
      - json=true
      - zeroize=true
      - unknown_fields=false
      - deny_unknown_json_fields=true
      - borrowed_views_only_in=.
      - bytes_type_custom_in=.demo.v1.Envelope.secret=crate::SecretBytes
      - json_policy_type=crate::SecretBytes
  - local: protoc-gen-reallyme-buffa-packaging
    out: src/gen
`);
  writeFileSync(join(root, "proto/demo.proto"), `syntax = "proto3";
package demo.v1;

message Envelope
{
  oneof payload { // SENSITIVE: secret key
    bytes secret = 1;
  }
  // SENSITIVE: multiline sensitive field check
  optional uint64
    handle = 2;
}
`);
  writeFileSync(join(root, "src/gen/demo.rs"), `// @generated by reallyme-buffa-codegen 0.1.5. DO NOT EDIT.
pub mod v1 {
    pub struct Envelope {
        pub handle: ::core::option::Option<u64>,
    }
    impl ::buffa::MessageName for Envelope {
        const FULL_NAME: &'static str = "demo.v1.Envelope";
    }
    impl ::buffa::sensitive::Zeroize for Envelope {
        fn zeroize(&mut self) {
            ::buffa::sensitive::zeroize_option(&mut self.handle);
        }
    }
    impl ::buffa::sensitive::ZeroizeOnDrop for Envelope {}
    impl ::core::ops::Drop for Envelope {
        fn drop(&mut self) {
            ::buffa::sensitive::Zeroize::zeroize(self);
        }
    }
    impl<'de> ::serde::Deserialize<'de> for Envelope {
        fn deserialize<D>(_: D) -> Result<Self, D::Error> {
            let _ = ::buffa::sensitive::JsonErrorReason::UnknownField;
            unimplemented!()
        }
    }
    impl ::core::fmt::Debug for Envelope {
        fn fmt(&self, f: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {
            f.debug_struct("Envelope")
                .field("handle", &::core::format_args!("[REDACTED]"))
                .finish()
        }
    }
}
`);
  const ok = runCoreSnippet(
    root,
    `context.assertGeneratedProtoHardeningPolicy({
      protoSchema: "proto/demo.proto",
      generatedRust: "src/gen/demo.rs",
      buffaVersion: "0.1.5",
      scalarFieldClassifications: [
        { message: "Envelope", field: "secret", kind: "bytes", sensitivity: "sensitive" },
      ],
    });`,
  );
  assert.equal(ok.status, 0, ok.stderr);

  // Misclassifying the oneof sensitive bytes field as public must be caught.
  const bad = runCoreSnippet(
    root,
    `context.assertGeneratedProtoHardeningPolicy({
      protoSchema: "proto/demo.proto",
      generatedRust: "src/gen/demo.rs",
      buffaVersion: "0.1.5",
      scalarFieldClassifications: [
        { message: "Envelope", field: "secret", kind: "bytes", sensitivity: "public" },
      ],
    });`,
  );
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /did not classify it as sensitive/u);
});
