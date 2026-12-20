// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { scrubCommentsForAssertion } from "./core-scrub.mjs";

// Final enforcement boundary: verify what consumers actually receive in shipped
// packages (published public API inventory, packaged file surface, and clean
// consumer build/test verification against packaged artifacts).

const DEFAULT_FORBIDDEN_PACKAGED_PATTERNS = Object.freeze([
  /(?:^|\/)\.github\//u,
  /(?:^|\/)\.git\//u,
  /(?:^|\/)fuzz\//u,
  /(?:^|\/)AGENTS\.md$/u,
  /(?:^|\/)CLAUDE\.md$/u,
  /(?:^|\/)\.env(?:\.|$)/u,
  /(?:^|\/)[^/]+\.local\.[^/]+$/u,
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
    if (allowed.size > 0 && !allowed.has(sym)) {
      add("PACKAGE-001", {
        symbol: sym,
        message: `published package ${packageName} exposes undeclared public symbol ${sym} outside generated contract and approved platform surface`,
      });
    }
  }
  for (const required of requiredContractSymbols) {
    if (!published.has(required)) {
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

  if (!Array.isArray(packagedFiles) || packagedFiles.length === 0) {
    add("PACKAGE-002", {
      symbol: packageName,
      message: `packaged artifact for ${packageName} contains no files`,
    });
    return { ok: false, diagnostics };
  }

  const normalized = packagedFiles.map((file) => file.replaceAll("\\", "/").replace(/^\.\//u, ""));
  const fileSet = new Set(normalized);
  const allowedExtra = new Set(allowedExtraFiles);

  for (const file of normalized) {
    if (allowedExtra.has(file)) continue;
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
  const wfText = scrubCommentsForAssertion(workflow, readText(workflow));
  if (typeof step !== "string" || !wfText.includes(step)) {
    add({ file: workflow, message: `workflow ${workflow} is missing clean consumer step "${String(step)}" for ${packageName}` });
  }
  if (typeof command !== "string" || !wfText.includes(command)) {
    add({ file: workflow, message: `workflow ${workflow} does not execute clean consumer command "${String(command)}"` });
  }
  if (/^[ \t]*if:[ \t]*(?:false|\$\{\{\s*false\s*\}\})[ \t]*$/mu.test(wfText)) {
    add({ file: workflow, message: `workflow ${workflow} contains an unconditional if: false bypass` });
  }
  if (consumerProjectPath !== null && !trackedFiles.has(consumerProjectPath)) {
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
    if (Array.isArray(pkg.publishedSymbols)) {
      diagnostics.push(
        ...verifyPublishedApiInventory({
          packageName: pkg.name,
          publishedSymbols: pkg.publishedSymbols,
          generatedContractSymbols: pkg.generatedContractSymbols ?? [],
          approvedPlatformSymbols: pkg.approvedPlatformSymbols ?? [],
          requiredContractSymbols: pkg.requiredContractSymbols ?? [],
          collector,
        }).diagnostics,
      );
    }
    if (Array.isArray(pkg.packagedFiles)) {
      diagnostics.push(
        ...verifyPackagedArtifactFiles({
          packageName: pkg.name,
          packagedFiles: pkg.packagedFiles,
          requiredFiles: pkg.requiredFiles ?? [],
          allowedExtraFiles: pkg.allowedExtraFiles ?? [],
          collector,
        }).diagnostics,
      );
    }
    if (pkg.cleanConsumer !== undefined) {
      diagnostics.push(
        ...verifyCleanConsumerVerification({
          packageName: pkg.name,
          cleanConsumer: pkg.cleanConsumer,
          trackedFiles,
          readText,
          collector,
        }).diagnostics,
      );
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}
