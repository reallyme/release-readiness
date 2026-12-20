// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { escapeRegExpLiteral, scrubHashCommentsPreservingStrings } from "./core-scrub.mjs";
import { relative } from "node:path";

const RUST_RELEASE_TOOLCHAIN = "1.100.1";
const CARGO_DENY_INSTALL_ACTION = "taiki-e/install-action";

export function createRustRelease({
  assertRequiredVerificationStep,
  extractWorkflowSteps,
  readPublicWorkflow,
  readWorkflowStepInputs,
  fail,
  normalizeWorkflowRunCommand,
  requireTracked,
  assertRegularFile,
  assertPathsAbsent,
  readText,
  readCargoMetadata,
  assertNoUpstreamBuffaDependencies,
  isUpstreamBuffaPackage,
  root,
  assertRepositoryDirectory,
  assertWorkflowRunStep,
  reportPolicy,
}) {
  const assertPublicPolicyWorkflow = (path, job, selfCheck) => {
    const verify = assertRequiredVerificationStep({
      workflow: path, job, step: "Run release readiness checks",
      run: selfCheck ? "npm run check" : "node .release-readiness/scripts/run-consumer-check.mjs",
    }, "public CI policy", []);
    const steps = extractWorkflowSteps(path).filter((step) => step.job === job);
    const lines = readPublicWorkflow(path).lines;
    const checkoutInputs = (directory) => {
      const checkout = steps.findLast((step) =>
        step.index < verify.index && /^actions\/checkout@/u.test(step.uses ?? "") &&
        (readWorkflowStepInputs(path, step, lines).get("path") ?? ".") === directory);
      if (checkout === undefined || checkout.condition !== null ||
          (checkout.continueOnError !== null && checkout.continueOnError !== "false") ||
          !/^actions\/checkout@[0-9a-f]{40}$/u.test(checkout.uses)) {
        fail(`${path} must check out ${directory} with pinned actions/checkout before running policy`);
      }
      return readWorkflowStepInputs(path, checkout, lines);
    };
    const source = checkoutInputs(".");
    if (source.get("persist-credentials") !== "false" ||
        (source.has("ref") && source.get("ref") !== "${{ github.sha }}") ||
        (source.has("repository") && source.get("repository") !== "${{ github.repository }}")) {
      fail(`${path} must check out the policy candidate SHA without persisting credentials`);
    }
    if (selfCheck) return;
    const inputs = checkoutInputs(".release-readiness");
    if (inputs.get("repository") !== "reallyme/release-readiness" ||
        !/^[0-9a-f]{40}$/u.test(inputs.get("ref") ?? "") ||
        inputs.get("persist-credentials") !== "false") {
      fail(`${path} must pin reallyme/release-readiness to a full commit SHA without persisting credentials`);
    }
  };

  const assertFuzzLockfileWorkflow = (workflow, job) => {
    const command = "cargo metadata --manifest-path fuzz/Cargo.toml --locked --format-version 1";
    const check = assertRequiredVerificationStep({
      workflow, job, step: "Verify fuzz lockfile is current",
    }, "fuzz lockfile verification", [], (step) => {
      const run = normalizeWorkflowRunCommand(step.run ?? "");
      if (run !== command && run !== `${command} > /dev/null`) {
        fail(`${workflow} must resolve the fuzz dependency graph with ${command}`);
      }
    });
    // cargo-fuzz can rewrite the lockfile, so checking later can hide staleness.
    const fuzz = /^\s*cargo(?:[ \t]+\S+)?[ \t]+fuzz[ \t]+(?:build|run)(?:\s|$)/mu;
    if (extractWorkflowSteps(workflow).some((step) =>
      step.job === job && step.index < check.index && fuzz.test(step.run ?? ""))) {
      fail(`${workflow} must verify the fuzz lockfile before building or running fuzz targets`);
    }
  };

  const assertCargoDenyInstallStep = (workflow, job, name, step, lines) => {
    const location = `${workflow} ${job}/${name}`;
    if (step.run !== null && step.uses !== null) {
      fail(`${location} must define one installation method`);
    }
    if (step.run !== null) {
      const command = normalizeWorkflowRunCommand(step.run);
      const exactInstall = new RegExp(`^cargo \\+${escapeRegExpLiteral(RUST_RELEASE_TOOLCHAIN)} install cargo-deny --version '=(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)' --locked(?: --force)?$`, "u");
      if (!exactInstall.test(command)) {
        fail(`${location} run command changed; pin an exact stable cargo-deny version and use --locked`);
      }
      if (command.endsWith(" --force")) {
        return;
      }

      for (const candidate of extractWorkflowSteps(workflow)) {
        if (candidate.job !== job || candidate.index >= step.index || candidate.uses === null) {
          continue;
        }
        // A restored crate cache can contain binaries without Cargo's install
        // metadata. A dedicated key separates dependency-only cache entries.
        if (/^swatinem\/rust-cache@/iu.test(candidate.uses)) {
          const inputs = readWorkflowStepInputs(location, candidate, lines);
          if (inputs.get("cache-bin") === "false" && /^[A-Za-z0-9_-]+$/u.test(inputs.get("key") ?? "")) {
            continue;
          }
        } else if (/^taiki-e\/install-action@/iu.test(candidate.uses)) {
          const inputs = readWorkflowStepInputs(location, candidate, lines);
          const tools = inputs.get("tool")?.split(/[\s,]+/u).filter(Boolean);
          if (tools?.length > 0 && tools.every((tool) =>
            /^[a-zA-Z0-9_-]+@\d+\.\d+\.\d+$/u.test(tool) && !tool.startsWith("cargo-deny@"),
          )) {
            continue;
          }
        } else if (!/^actions\/cache[@/]/iu.test(candidate.uses)) {
          continue;
        }
        fail(`${location} can collide with restored tools; use the pinned prebuilt installer, add --force, or separate binaries from the dependency cache`);
      }
      return;
    }

    const prefix = `${CARGO_DENY_INSTALL_ACTION}@`;
    if (!step.uses?.startsWith(prefix) || !/^[0-9a-f]{40}$/u.test(step.uses.slice(prefix.length))) {
      fail(`${location} must use ${CARGO_DENY_INSTALL_ACTION} pinned to a full commit SHA`);
    }
    const inputs = readWorkflowStepInputs(location, step, lines);
    if ([...inputs.keys()].some((key) => !["tool", "fallback", "checksum"].includes(key)) ||
        !/^cargo-deny@(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u.test(inputs.get("tool") ?? "") ||
        inputs.get("fallback") !== "none" || (inputs.get("checksum") ?? "true") !== "true") {
      fail(`${location} must install an exact stable cargo-deny version with checksums and fallback: none`);
    }
  };


  const assertRustReleasePolicy = (policy, defaultCheckerPath = "scripts/check_release_readiness.mjs") => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("Rust release policy must be an object");
    }
    const {
      checkerPath = defaultCheckerPath,
      release,
      artifacts = [],
      msrv = [],
      dependencyReview,
    } = policy;
    const requireInput = (path) => {
      requireTracked(path);
      assertRegularFile(path);
    };
    const normalizeRustVersion = (version) => {
      if (typeof version !== "string" || !/^1\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?$/u.test(version)) {
        return null;
      }
      return version.split(".").length === 2 ? `${version}.0` : version;
    };
    const manifestPath = "Cargo.toml";
    const lockPath = "Cargo.lock";
    const toolchainPath = "rust-toolchain.toml";
    const commonInputs = [checkerPath, manifestPath, lockPath, toolchainPath];
    for (const path of commonInputs) {
      requireInput(path);
    }
    assertPathsAbsent(["rust-toolchain"]);
    const toolchainLines = scrubHashCommentsPreservingStrings(readText(toolchainPath))
      .split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    const toolchainStart = toolchainLines.indexOf("[toolchain]");
    const toolchainEnd = toolchainLines.findIndex((line, index) =>
      index > toolchainStart && line.startsWith("["),
    );
    const settings = toolchainStart < 0 ? [] : toolchainLines.slice(
      toolchainStart + 1, toolchainEnd < 0 ? undefined : toolchainEnd,
    );
    const channels = settings.filter((line) => /^(?:channel|"channel"|'channel')\s*=/u.test(line));
    const expectedChannel = new RegExp(`^channel\\s*=\\s*(["'])${escapeRegExpLiteral(RUST_RELEASE_TOOLCHAIN)}\\1$`, "u");
    if (channels.length !== 1 || !expectedChannel.test(channels[0]) ||
        settings.some((line) => /^(?:path|"path"|'path')\s*=/u.test(line))) {
      fail(`${toolchainPath} must select Rust ${RUST_RELEASE_TOOLCHAIN} in [toolchain]`);
    }

    const metadata = readCargoMetadata([
      `+${RUST_RELEASE_TOOLCHAIN}`, "metadata", "--format-version", "1", "--no-deps", "--locked", "--offline",
    ]);
    if (!Array.isArray(metadata?.packages) || !Array.isArray(metadata?.workspace_members)) {
      fail("Rust release policy requires Cargo workspace metadata");
    }
    const members = new Set(metadata.workspace_members);
    const workspacePackages = metadata.packages.filter((cargoPackage) => members.has(cargoPackage?.id));
    assertNoUpstreamBuffaDependencies(workspacePackages);
    for (const entry of readText(lockPath).split(/^\[\[package\]\]\s*$/mu).slice(1)) {
      const dependency = /^name\s*=\s*"([A-Za-z0-9_-]+)"\s*$/mu.exec(entry)?.[1];
      if (dependency !== undefined && isUpstreamBuffaPackage(dependency)) {
        fail(`${lockPath} resolves upstream ${dependency}; use its ReallyMe Buffa counterpart`);
      }
    }
    const packageVersions = new Map();
    const workspaceManifests = new Set();
    for (const cargoPackage of workspacePackages) {
      if (typeof cargoPackage.manifest_path !== "string" ||
          typeof cargoPackage.name !== "string" || !/^[A-Za-z0-9_-]+$/u.test(cargoPackage.name) ||
          (cargoPackage.publish !== null && !Array.isArray(cargoPackage.publish))) {
        fail("Rust release policy received malformed Cargo package metadata");
      }
      const path = relative(root, cargoPackage.manifest_path).replaceAll("\\", "/");
      requireInput(path);
      workspaceManifests.add(path);
      if (cargoPackage.publish?.length === 0) {
        continue;
      }
      const version = normalizeRustVersion(cargoPackage.rust_version);
      if (version === null) {
        fail(`publishable crate ${cargoPackage.name} must declare rust-version`);
      }
      packageVersions.set(cargoPackage.name, version);
    }
    // Cargo metadata with --no-deps can read an outdated lockfile. Full
    // resolution in the required CI commands enforces --locked on that graph.
    if (members.size === 0 || workspaceManifests.size !== members.size) {
      fail("Rust release policy requires metadata for every workspace member");
    }
    const workspaceInputs = [...new Set([...commonInputs, ...workspaceManifests])];
    const assertCargoTest = (lane, label, version, target, inputs) => {
      const args = [`+${version}`, "test", "--locked", ...target, "--all-features"];
      assertRequiredVerificationStep({ ...lane, run: ["cargo", ...args].join(" ") }, label, inputs);
    };
    assertCargoTest(
      release, "Rust release verification", RUST_RELEASE_TOOLCHAIN, ["--workspace"], workspaceInputs,
    );
    if (!Array.isArray(artifacts)) {
      fail("Rust release policy artifacts must be an array of release build steps");
    }
    for (const lane of artifacts) {
      const { workflow, job, step, run: command, workingDirectory } = lane ?? {};
      const tokens = typeof command === "string" ? command.split(" ") : [];
      if (typeof command !== "string" ||
          !/^[A-Za-z0-9 _./=,+@:-]+$/u.test(command) ||
          tokens[0] !== "cargo" || tokens[1] !== `+${RUST_RELEASE_TOOLCHAIN}` ||
          !["build", "package", "publish"].includes(tokens[2]) ||
          tokens.includes("--") || tokens.includes("--no-verify") || !tokens.includes("--locked")) {
        fail(`Rust artifact steps must use cargo +${RUST_RELEASE_TOOLCHAIN} build, package, or publish with --locked`);
      }
      if (typeof workflow !== "string" || typeof job !== "string" || typeof step !== "string") {
        fail("Rust artifact steps require a workflow, job, and step");
      }
      requireInput(workflow);
      if (workingDirectory !== undefined) {
        assertRepositoryDirectory(workingDirectory, "Rust artifact working directory");
      }
      assertWorkflowRunStep(workflow, step, command, job, workingDirectory ?? null);
    }
    if (!Array.isArray(msrv)) {
      fail("Rust release policy msrv must be an array of crate verification steps");
    }
    const verifiedCrates = new Set();
    for (const lane of msrv) {
      const name = lane?.package;
      if (!packageVersions.has(name) || verifiedCrates.has(name)) {
        fail("Rust MSRV steps must name distinct publishable workspace crates");
      }
      assertCargoTest(lane, `MSRV verification for ${name}`, packageVersions.get(name), ["--package", name], workspaceInputs);
      verifiedCrates.add(name);
    }
    for (const name of packageVersions.keys()) {
      if (!verifiedCrates.has(name)) {
        fail(`publishable crate ${name} is missing a CI test at its declared MSRV ${packageVersions.get(name)}`);
      }
    }

    const { workflow, job, installStep = "Install cargo-deny" } = dependencyReview ?? {};
    const denyConfig = "deny.toml";
    requireInput(denyConfig);
    const denyPrefix = `cargo +${RUST_RELEASE_TOOLCHAIN} deny --locked --workspace --all-features --config ${denyConfig} check `;
    const requiredDenyChecks = ["advisories", "licenses", "sources"];
    const allowedDenyChecks = new Set([...requiredDenyChecks, "bans"]);
    const audit = assertRequiredVerificationStep({
      ...dependencyReview,
    }, "Rust dependency review", [...workspaceInputs, denyConfig], (step) => {
      const command = typeof step.run === "string" ? normalizeWorkflowRunCommand(step.run) : "";
      if (!command.startsWith(denyPrefix)) {
        fail(`${workflow} step ${step.name} run command changed`);
      }
      const categories = command.slice(denyPrefix.length).split(" ").filter(Boolean);
      if (
        categories.length < requiredDenyChecks.length ||
        new Set(categories).size !== categories.length ||
        categories.some((category) => !allowedDenyChecks.has(category)) ||
        requiredDenyChecks.some((category) => !categories.includes(category))
      ) {
        fail(`${workflow} step ${step.name} run command changed`);
      }
    });
    const install = assertRequiredVerificationStep({
      workflow,
      job,
      step: installStep,
    }, "Cargo Deny installation", [], (step, lines) =>
      assertCargoDenyInstallStep(workflow, job, installStep, step, lines),
    );
    if (install.index >= audit.index) {
      fail(`${workflow} ${job} must install Cargo Deny before dependency review`);
    }
    reportPolicy("rust-release");
  };

  return { assertPublicPolicyWorkflow, assertFuzzLockfileWorkflow, assertRustReleasePolicy };
}
