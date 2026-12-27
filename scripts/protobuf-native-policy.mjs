// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { MAX_SOURCE_BYTES, reject, tokenize } from "./protobuf-lex.mjs";
import { dedicatedTest } from "./protobuf-package-surface.mjs";
import { sha256Buffer, sha256String } from "./provenance-inventory.mjs";

/** @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (file: string) => string,
 *   readBytes?: import("./provenance.mjs").ReadBytes, fail: (message: string) => void,
 *   collector?: ReturnType<typeof import("./diagnostics.mjs").createDiagnosticCollector> | null}>} Inputs
 * @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 */

const ownership = Object.freeze({
  options: {
    rootCause: "rust-file-options", remediation: "keep-non-wire-signatures-in-rust",
    message: "FileOptions must not encode non-wire Rust signatures, lifetimes, borrows, traits or forwarding shims. " +
      "Fix any architecture lint requiring them.",
  },
  generator: {
    rootCause: "repository-native-generator", remediation: "remove-local-native-generator",
    message: "repository-local native Rust generators are forbidden. Keep non-wire signatures in Rust and use shared wire generators.",
  },
  inference: {
    rootCause: "rust-borrow-inference", remediation: "keep-borrowing-in-rust",
    message: "JavaScript and TypeScript generators must not infer Rust borrows or lifetimes.",
  },
  duplicate: {
    rootCause: "duplicate-generated-tree", remediation: "share-canonical-generated-output",
    message: "duplicate generated tree. Keep one authoritative copy of the generated output.",
  },
});

/** @param {Inputs} inputs @param {string} file @param {number} line
 * @param {keyof typeof ownership} kind @param {string} [original] */
export function reportNativeViolation({ collector, fail }, file, line, kind, original) {
  const { rootCause, remediation, message } = ownership[kind];
  const detail = original ? message + " Matches " + JSON.stringify(original) + "." : message;
  collector?.add({ rule: "CONTRACT-001", file, line, rootCause, remediation,
    authoritativeSource: original, message: detail });
  reject(fail, file, line, detail, null, "CONTRACT-001");
}

// Group by the complete relative inventory first. Most generated roots belong
// to independent targets and never require reading a single artifact byte.
/** @param {ReadonlySet<string>} files */
function generatedTrees(files) {
  /** @type {Map<string, string[]>} */
  const trees = new Map();
  for (const file of files) {
    for (const match of file.matchAll(/(?:^|\/)(?:gen|generated)(?=\/)/gu)) {
      const root = file.slice(0, match.index + match[0].length);
      const entries = trees.get(root) ?? [];
      entries.push(file.slice(root.length + 1));
      trees.set(root, entries);
    }
  }
  return trees;
}

// Fixed-size digests keep arbitrary binary contents from changing file
// boundaries. Roots in the same group have identical relative path order.
/** @param {Inputs} inputs @param {string} root @param {readonly string[]} paths */
function treeKey(inputs, root, paths) {
  const digests = [];
  for (const path of paths) {
    const file = root + "/" + path;
    if (!inputs.readBytes) {
      digests.push(sha256String(inputs.readText(file)));
      continue;
    }
    const bytes = inputs.readBytes(file);
    if (!(bytes instanceof Uint8Array)) {
      reject(inputs.fail, file, 1, "invalid generated artifact bytes", inputs.collector);
      return;
    }
    digests.push(sha256Buffer(bytes));
  }
  return digests.join("");
}

/** @param {Inputs} inputs */
function checkDuplicates(inputs) {
  const trees = generatedTrees(inputs.trackedFiles);
  /** @type {Map<string, string[]>} */
  const groups = new Map();
  for (const [root, paths] of trees) {
    const key = paths.sort().join("\0");
    const group = groups.get(key) ?? [];
    group.push(root);
    groups.set(key, group);
  }
  for (const roots of groups.values()) {
    if (roots.length < 2 || !roots.some(root => posix.basename(root) === "generated")) continue;
    /** @type {Map<string, string>} */
    const originals = new Map();
    for (const root of roots.sort()) {
      const paths = trees.get(root);
      const first = paths?.[0];
      if (!paths || !first) continue;
      const key = treeKey(inputs, root, paths);
      if (!key) continue;
      const original = originals.get(key);
      if (!original) originals.set(key, root);
      else if (posix.basename(root) === "generated" || posix.basename(original) === "generated") {
        reportNativeViolation(inputs, root + "/" + first, 1, "duplicate", original + "/" + first);
      }
    }
  }
}

const SCRIPT = /\.(?:[cm]?[jt]sx?|py|rs|go|sh|rb)$/iu;
const GENERATOR = /(?:^|[/_.-])(?:codegen|gen|generat(?:e|ion|or)s?|protoc-gen|emit(?:ter)?|render|project|output)(?:[/_.-]|$)/iu;
const NATIVE_ENTRY = /^(?:(?:gen(?:erate)?|codegen)[-_](?:rust[-_])?native|native[-_](?:generator|codegen))\./iu;
const NATIVE_MODULE = /^(?:(?:gen(?:erate)?|emit)[-_])?native[-_]/iu;
const TEST_MODULE = /(?:^|\/)(?:test_[^/]+|[^/]+_tests?|[^/]+\.(?:test|spec))\.\w+$|(?:^|\/)(?:tests?|__tests__)\//iu;
const RUST_API = /\bpub\s+(?:(?:const|async|unsafe)\s+)*(?:fn|trait|type)\b|\b[a-z_]\w*_impl\s*\(/u;
const RUST_REFERENCE = /^&$|&(?:'\w+|(?:mut )?self\b)|<'\w+|\b(?:dyn|impl)\s+[A-Z]/u;
const BORROW_LOGIC = /^(?:(?:infer|derive|resolve|detect|compute|guess|needs?|is|has|requires?)\w*?(?:borrow|lifetime)|(?:borrow|lifetime)Inference)/iu;
const RUST_EMITTER = /^(?:generate|render|emit|write|build|project)(?:_?(?:native|rust))(?:_|[A-Z]|$)/iu;

/** @param {Tokens} tokens */
function writesOutput(tokens) {
  return tokens.some((token, i) => {
    if (token.value === "CodeGeneratorResponse") return true;
    if (token.value === "write" && tokens[i - 2]?.value === "stderr") return false;
    if (!/^(?:writeFile(?:Sync)?|write_text|write_bytes|write)$/u.test(token.value)) return false;
    return tokens[i + 1]?.value === "(";
  });
}

// A test can write a whole source tree for a compiler probe. That alone
// does not make it a generator. Explicit emitters still need inspection.
/** @param {string} file @param {Tokens} tokens */
function generatorRole(file, tokens) {
  if (tokens.some(t => RUST_EMITTER.test(t.value))) return true;
  if (testProgram(file, tokens)) return false;
  const name = posix.basename(file);
  if (GENERATOR.test(file)) return true;
  const native = NATIVE_MODULE.test(name) && !file.endsWith(".rs");
  const output = tokens.some(t => t.literal?.endsWith(".native-api.json") || t.literal === "rustfmt");
  const writes = writesOutput(tokens);
  if (output && (native || writes)) return true;
  if (writes && rustDestination(tokens)) return true;
  return native && !/(?:^|[_-])(?:check|lint|verify|policy)(?:[_.-]|$)/iu.test(name);
}

// A disposable Cargo package may compile a probe from existing fixtures.
// Writing its entry point alone does not establish a generated library.
/** @param {Tokens} tokens */
function rustDestination(tokens) {
  const probe = tokens.some(t => t.value === "TemporaryDirectory") && tokens.some(t => t.literal === "Cargo.toml");
  /** @type {string[]} */
  const calls = [];
  return tokens.some((t, i) => {
    if (t.value === "(") calls.push(tokens[i - 1]?.value ?? "");
    if (t.value === ")") calls.pop();
    const path = t.literal;
    if (!path?.endsWith(".rs")) return false;
    if (!probe) return true;
    if (path === "src/lib.rs" || path === "src/main.rs") return false;
    // The probe can read a fixture or embed a path to the source it tests.
    // A separate write remains evidence, even under a fixture directory.
    if (tokens[i + 1]?.value !== ")") return true;
    if (tokens[i + 2]?.value === ".") {
      const method = tokens[i + 3]?.value;
      return method !== "read_text" && method !== "read_bytes";
    }
    return calls.at(-1) !== "str";
  });
}

/** @param {string} file @param {Tokens} tokens */
function testProgram(file, tokens) {
  if (!TEST_MODULE.test(file) || tokens.some(t => t.value === "export")) return false;
  return tokens.some(t => t.literal === "node:test" || t.value === "unittest" || t.value === "pytest") ||
    (file.endsWith(".rs") && tokens.some((t, i) => t.value === "test" && tokens[i - 1]?.value === "["));
}

/** @param {Tokens} tokens */
function emittedDeclaration(tokens) {
  return tokens.find((token, i) => {
    // A wire generator also emits Rust records. Their ownership is checked
    // on the actual output. A private compiler probe declares no public API.
    if (token.literal === undefined || !RUST_API.test(token.literal)) return false;
    // Inspectors match existing Rust source. A search needle is not output.
    const call = tokens[i - 2]?.value ?? "";
    return tokens[i - 1]?.value !== "(" || !/^(?:contains|includes|indexOf|startsWith|endsWith)$/u.test(call);
  });
}

/** @param {Tokens} tokens */
function borrowInference(tokens) {
  // A Serde borrow attribute and a Rust lifetime in a different template
  // do not establish a dependency. Require the two signals together.
  let borrowed;
  let reference = false;
  for (const token of tokens) {
    if (BORROW_LOGIC.test(token.value)) return token;
    if (token.value === ";") {
      borrowed = undefined;
      reference = false;
      continue;
    }
    if (/^(?:borrow|lifetime)/iu.test(token.value)) borrowed ??= token;
    if (RUST_REFERENCE.test(token.literal ?? "")) reference = true;
    if (borrowed && reference) return borrowed;
  }
}

/** @param {string} file @param {Tokens} tokens @param {boolean} javascript
 * @returns {Readonly<{kind: "inference" | "generator", line: number}> | undefined} */
function generatorFinding(file, tokens, javascript) {
  if (!generatorRole(file, tokens)) return;
  const inference = javascript && borrowInference(tokens);
  if (inference) return { kind: "inference", line: inference.line };
  const native = NATIVE_MODULE.test(posix.basename(file));
  const api = emittedDeclaration(tokens);
  if (api) return { kind: "generator", line: api.line };
  if (native && !file.endsWith(".rs")) {
    const output = tokens.find(t => t.literal?.endsWith(".native-api.json"));
    if (output) return { kind: "generator", line: output.line };
  }
}

/** @param {Inputs} inputs @param {string} file */
function checkGenerator(inputs, file) {
  const name = posix.basename(file);
  if (NATIVE_ENTRY.test(name)) return reportNativeViolation(inputs, file, 1, "generator");
  const language = posix.extname(file).slice(1).toLowerCase();
  const javascript = /^[cm]?[jt]sx?$/u.test(language);
  const source = inputs.readText(file);
  if (javascript && dedicatedTest(file, source)) return;
  // A Rust source declaration is ordinary implementation code. Only source
  // literals in generator tools can establish that a second API is emitted.
  if (!javascript && !GENERATOR.test(file) && !NATIVE_MODULE.test(name) &&
      !/(?:\.rs|rustfmt|\.native-api\.json)/u.test(source)) return;
  if (!/(?:\bpub\s|_impl\b|\bfn\s|borrow|lifetime|\.rs|rustfmt|\.native-api\.json|&'|<')/iu.test(source)) return;
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    return reject(inputs.fail, file, 1, "oversized generator source", inputs.collector);
  }
  const tokens = tokenize(source, language === "sh" || language === "rb" ? "py" : language,
    (line, reason) => reject(inputs.fail, file, line, reason, inputs.collector));
  const finding = generatorFinding(file, tokens, javascript);
  if (finding) reportNativeViolation(inputs, file, finding.line, finding.kind);
}

/** @param {Inputs} inputs @param {boolean} hasSchemas */
export function checkNativeGeneration(inputs, hasSchemas) {
  for (const file of inputs.trackedFiles) {
    if (!SCRIPT.test(file)) continue;
    // Repositories without a schema need no general source scan. Still
    // enforce generator entry points and output ownership across the org.
    if (hasSchemas || GENERATOR.test(file) || NATIVE_MODULE.test(posix.basename(file))) checkGenerator(inputs, file);
  }
  checkDuplicates(inputs);
}
