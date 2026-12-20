// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { hasRequiredRunStep } from "./core-workflow-steps.mjs";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";

// Final enforcement boundary: verify what consumers actually receive in shipped
// packages (published public API inventory, packaged file surface, and clean
// consumer build/test verification against packaged artifacts).

const DEFAULT_FORBIDDEN_PACKAGED_PATTERNS = Object.freeze([
  /(?:^|\/)\.github\//u,
  /(?:^|\/)\.git\//u,
  /(?:^|\/)fuzz\//u,
  /(?:^|\/)AGENTS\.md$/u,
  /(?:^|\/)CLAUDE\.md$/u,
  /(?:^|\/)\.env(?:\.|$)/iu,
  /(?:^|\/)(?:\.npmrc|\.netrc|\.pypirc|[^/]+\.(?:pem|p12|key))$/iu,
  /(?:^|\/)(?:__tests__|testFixtures)\//u,
  /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/u,
  /(?:^|\/)[^/]+_tests?\.rs$/u,
  /\.dSYM\//u,
]);

const DEFAULT_FORBIDDEN_INTERNAL_SYMBOL_PATTERNS = Object.freeze([
  /^__internal/u,
  /^Internal[A-Z]/u,
  /PrivateKeyRaw$/u,
  /TestHelper$/u,
  /Mock[A-Z]/u,
]);

function nonemptyInventory(values) {
  return Array.isArray(values) && values.length > 0 && new Set(values).size === values.length &&
    values.every(value => typeof value === "string" && value.trim() !== "");
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Verify a package's externally reachable API inventory against the union of
// generated contract symbols and explicitly approved platform integration symbols.
export function verifyPublishedApiInventory({
  packageName,
  publishedSymbols = [],
  generatedContractSymbols = [],
  approvedPlatformSymbols = [],
  requiredContractSymbols = [],
  forbiddenSymbolPatterns = DEFAULT_FORBIDDEN_INTERNAL_SYMBOL_PATTERNS,
  collector = null,
}) {
  const diagnostics = [];
  const add = (rule, details) => {
    const entry = { rule, ...details };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (!nonemptyInventory(publishedSymbols) || !nonemptyInventory(generatedContractSymbols) ||
      !nonemptyInventory(requiredContractSymbols) || !Array.isArray(approvedPlatformSymbols)) {
    add("PACKAGE-001", { symbol: packageName, message: "missing or invalid published, generated or required API inventory" });
    return { ok: false, diagnostics };
  }
  const allowed = new Set([...generatedContractSymbols, ...approvedPlatformSymbols]);
  const published = new Set(publishedSymbols);

  for (const sym of published) {
    for (const pattern of forbiddenSymbolPatterns) {
      if (pattern.test(sym)) {
        add("PACKAGE-001", {
          symbol: sym,
          message: `published package ${packageName} leaks internal/test/sensitive symbol ${sym}`,
        });
      }
    }
    if (!allowed.has(sym)) {
      add("PACKAGE-001", {
        symbol: sym,
        message: `published package ${packageName} exposes undeclared public symbol ${sym} outside generated contract and approved platform surface`,
      });
    }
  }
  for (const required of requiredContractSymbols) {
    if (!published.has(required) || !generatedContractSymbols.includes(required)) {
      add("PACKAGE-001", {
        symbol: required,
        message: `published package ${packageName} is missing required contracted public symbol ${required}`,
      });
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

// Verify the actual file list inside a packaged release artifact (.crate, .tgz,
// .jar, .aar, .xcframework zip) contains required files and zero dev/internal leakage.
export function verifyPackagedArtifactFiles({
  packageName,
  packagedFiles = [],
  requiredFiles = [],
  forbiddenPatterns = DEFAULT_FORBIDDEN_PACKAGED_PATTERNS,
  allowedExtraFiles = [],
  collector = null,
}) {
  const diagnostics = [];
  const add = (rule, details) => {
    const entry = { rule, ...details };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (!nonemptyInventory(packagedFiles) || !nonemptyInventory(requiredFiles) || !Array.isArray(allowedExtraFiles)) {
    add("PACKAGE-002", {
      symbol: packageName,
      message: `packaged artifact for ${packageName} requires a file inventory and required files`,
    });
    return { ok: false, diagnostics };
  }

  const normalized = packagedFiles.map((file) => file.replaceAll("\\", "/").replace(/^\.\//u, ""));
  const fileSet = new Set(normalized);
  if (fileSet.size !== normalized.length || normalized.some(path => !isSafeRepoPath(path))) {
    add("PACKAGE-002", { symbol: packageName, message: "ambiguous or unsafe packaged file path" });
  }

  const approvedExtras = new Set(allowedExtraFiles);
  for (const file of normalized) {
    // A documented local command can be part of the product. Require
    // explicit inventory and approval, and still check every forbidden path.
    if (/\.local\.[^/]+$/iu.test(file) &&
        !(approvedExtras.has(file) && requiredFiles.includes(file) && file.endsWith(".sh"))) {
      add("PACKAGE-002", { file, symbol: packageName, message: "undeclared local file in package" });
    }
    for (const pattern of forbiddenPatterns) {
      if (pattern.test(file)) {
        add("PACKAGE-002", {
          file,
          symbol: packageName,
          message: `packaged artifact ${packageName} leaks internal or development-only file ${file}`,
        });
        break;
      }
    }
  }
  for (const required of requiredFiles) {
    if (!fileSet.has(required)) {
      add("PACKAGE-002", {
        file: required,
        symbol: packageName,
        message: `packaged artifact ${packageName} is missing required release file ${required}`,
      });
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

// Verify that a clean consumer build/test lane validates the packaged artifact
// (not only workspace-local path dependencies).
export function verifyCleanConsumerVerification({
  packageName,
  cleanConsumer,
  trackedFiles,
  readText,
  collector = null,
}) {
  const diagnostics = [];
  const add = (details) => {
    const entry = {
      rule: "PACKAGE-003",
      symbol: packageName,
      classification: "insufficient-verification-evidence",
      ...details,
    };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (!isPlainObject(cleanConsumer)) {
    add({ message: `published package ${packageName} must declare cleanConsumer artifact verification` });
    return { ok: false, diagnostics };
  }
  const { workflow, step, command, consumerProjectPath = null } = cleanConsumer;
  if (typeof workflow !== "string" || !trackedFiles.has(workflow)) {
    add({
      file: typeof workflow === "string" ? workflow : null,
      message: `clean consumer workflow ${String(workflow)} for ${packageName} is not tracked`,
    });
    return { ok: false, diagnostics };
  }
  if (typeof step !== "string" || !step.trim() || !hasRequiredRunStep(workflow, readText(workflow), step, command)) {
    add({ file: workflow, message: "clean consumer command requires a unique blocking step without if: false or other conditions" });
  }
  if (typeof consumerProjectPath !== "string" || !trackedFiles.has(consumerProjectPath)) {
    add({
      file: consumerProjectPath,
      message: `clean consumer manifest ${consumerProjectPath} for ${packageName} is not tracked`,
    });
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

export function verifyPublishedPackagePolicy({
  packages = [],
  trackedFiles,
  readText,
  collector = null,
}) {
  const diagnostics = [];
  if (!Array.isArray(packages) || packages.length === 0) {
    const entry = {
      rule: "PACKAGE-001",
      message: "published package policy requires at least one package specification",
    };
    diagnostics.push(entry);
    collector?.add(entry);
    return { ok: false, diagnostics };
  }
  for (const pkg of packages) {
    if (!isPlainObject(pkg) || typeof pkg.name !== "string" || pkg.name.length === 0) {
      const entry = { rule: "PACKAGE-001", message: "published package entry requires a name" };
      diagnostics.push(entry);
      collector?.add(entry);
      continue;
    }
    const shared = { packageName: pkg.name, collector };
    diagnostics.push(...verifyCleanConsumerVerification({
      ...shared, cleanConsumer: pkg.cleanConsumer, trackedFiles, readText,
    }).diagnostics);
    diagnostics.push(...verifyPublishedApiInventory({
      ...shared,
      publishedSymbols: pkg.publishedSymbols,
      generatedContractSymbols: pkg.generatedContractSymbols,
      approvedPlatformSymbols: pkg.approvedPlatformSymbols,
      requiredContractSymbols: pkg.requiredContractSymbols,
    }).diagnostics);
    diagnostics.push(...verifyPackagedArtifactFiles({
      ...shared,
      packagedFiles: pkg.packagedFiles,
      requiredFiles: pkg.requiredFiles,
      allowedExtraFiles: pkg.allowedExtraFiles,
    }).diagnostics);
  }
  return { ok: diagnostics.length === 0, diagnostics };
}
