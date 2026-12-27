// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { MAX_SOURCE_BYTES, hasGeneratorHeader, reject, tokenize } from "./protobuf-lex.mjs";
import { rustNameBorrow } from "./javascript-rust-output.mjs";
import { rustTokenGroups } from "./rust-native-declarations.mjs";
import { dedicatedTest } from "./protobuf-package-surface.mjs";
import { sha256Buffer } from "./provenance-inventory.mjs";

/** @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (file: string) => string,
 *   readBytes?: import("./provenance.mjs").ReadBytes, fail: (message: string) => void,
 *   collector?: ReturnType<typeof import("./diagnostics.mjs").createDiagnosticCollector> | null}>} Inputs
 * @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 */

const ownership = Object.freeze({
  markers: {
    rootCause: "rust-signature-markers", remediation: "keep-non-wire-signatures-in-rust",
    message: "protobuf marker messages, annotations and directives must not describe native Rust method arguments, borrowing, aliases or returns.",
  },
  shim: {
    rootCause: "generated-rust-forwarder", remediation: "implement-reviewed-rust-signature-directly",
    message: "a generated public Rust function forwards to its private _impl counterpart. Keep the declaration and implementation together in Rust.",
  },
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
      if (!trees.has(root)) trees.set(root, []);
      trees.get(root)?.push(file.slice(root.length + 1));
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
    const file = root ? root + "/" + path : path;
    const bytes = inputs.readBytes ? inputs.readBytes(file) : Buffer.from(inputs.readText(file), "utf8");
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
  const groups = Map.groupBy(trees.keys(), root => trees.get(root)?.sort().join("\0"));
  for (const [root, paths] of trees) {
    // A central mirror can retain the full paths of distributed source
    // files even when their consuming crate has no generated directory.
    const first = paths[0];
    if (first && posix.basename(root) === "generated" && paths.some(p => p.endsWith(".rs")) &&
        paths.every(p => inputs.trackedFiles.has(p))) {
      const digest = treeKey(inputs, root, paths);
      if (digest && digest === treeKey(inputs, "", paths)) {
        reportNativeViolation(inputs, root + "/" + first, 1, "duplicate", first);
      }
    }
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
const WIRE_INPUT = /^(?:FileDescriptorSet|FileDescriptorProto|FieldDescriptorProto|read_descriptor_set|descriptor_pb2|schemaMessages|TYPE_(?:STRING|MESSAGE|BYTES)|messageType|enumType|viewFields|enumMembers|requirePair|messageFields|schemaFields|wasm_bindgen|decodeRustProjection|cardinality|wireMessages|nativeProjections|bufferProjections|parseContractConstantsDescriptor|TYPE_UINT32|byteReader)$/u;
const FORWARD_CALL = /\b\w*_impl\s*(?:\(|::<)/u;
const DYNAMIC_FN = /\bpub\s+(?:(?:const|async|unsafe)\s+)*fn\s*(?:$|[$%{])/u;
const FIELD_ACCESSOR = /\bfn\s+\$?\{[^{}\n]+\}\((?:&?self|mut self,[^()\n]+|bits: u\$\{bits\})?\)\s*->/u;
const EMPTY_BOUND = /\bpub\s+trait\s+\w+\s*:\s*[\w:+ \t]+\{\s*\}/gu;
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

// A source may mix descriptor projections and local Rust templates. Keep
// method tables, shims and provider traits visible even in mixed generators.
/** @param {Tokens} tokens */
function projectionSignals(tokens) {
  let descriptor = false;
  let message = false;
  let route = false;
  let fields = false;
  let service = false;
  let enumeration = false;
  for (const t of tokens) {
    const word = t.literal ?? t.value;
    if (WIRE_INPUT.test(word)) descriptor = true;
    if (word === "enumType") enumeration = true;
    if (word === "service" || word === "contract") service = true;
    if (/^(?:messageFields|verifyMessage|schemaMessageBodies|FileDescriptorProtoSchema|messageType|TYPE_(?:MESSAGE|BYTES)|bufferProjections|byteReader|parseContractConstantsDescriptor|nativeProjections)$/u.test(word)) route = true;
    if (/^\w+(?:Request|Result|Response|RequestV\d+)$/u.test(word)) message = true;
    if (/^(?:fields|receipt|viewFields|enumMembers|schemaMessages)$/u.test(word)) fields = true;
  }
  const operation = message && (fields || service);
  return { descriptor: descriptor || operation, route: route || operation, fields, enumeration };
}

/** @param {string} literal @param {ReturnType<typeof projectionSignals>} signals */
function wireTemplate(literal, signals) {
  if (FORWARD_CALL.test(literal) || /\bpub\s+fn\s+\w+<\w+>\s*\(\w+:\s*impl Fn(?:Once|Mut)?\(/u.test(literal)) return false;
  if (!signals.descriptor) {
    // A field-only helper may receive its verified descriptor from a caller.
    return signals.fields && literal.includes("self.receipt") && !/\bpub\s+trait\b/u.test(literal);
  }
  const remainder = literal.replace(EMPTY_BOUND, "")
    .replace(/\bmod sealed\s*\{(?:\s*pub trait \w+\s*\{\s*\})+\s*\}/gu, "")
    .replace(/\bpub trait (?:Sealed\w*|\$\{\w+\.name\}: sealed::Sealed\w*)\b/gu, "");
  if (/\bpub\s+trait\b/u.test(remainder)) return false;
  if (!DYNAMIC_FN.test(literal)) return true;
  if (signals.enumeration && literal.trim() === "pub fn") return true;
  if (signals.fields && FIELD_ACCESSOR.test(literal)) return true;
  // Fixed protocol operations can derive an exported symbol from the
  // descriptor. A Rust signature supplied by a template is not a wire field.
  return signals.route && !/\b(?:impl Fn\w*|dyn \w+|where |\$\{\w*signature\w*\})\b/iu.test(literal);
}

// A descriptor can supply a name for an export. It cannot supply Rust
// syntax, even when a different branch of the generator handles real RPCs.
/** @param {Tokens} tokens @param {number} i */
function signatureFragment(tokens, i) {
  const literal = tokens[i]?.literal ?? "";
  if (!DYNAMIC_FN.test(literal)) return false;
  if (/\$\{(?:method\.|\w*(?:signature|lifetime)\w*)/iu.test(literal)) return true;
  const next = tokens[i + 2]?.value;
  return tokens[i + 1]?.value === "+" && !!next &&
    (/(?:signature|lifetime)/iu.test(next) || /^(?:operation|method|fn)$/u.test(next) && tokens[i + 3]?.value === ".");
}

/** @param {Tokens} tokens */
function emittedDeclaration(tokens) {
  // Wire codecs can expose fixed accessors and type aliases. Recognition of
  // a descriptor input still requires checking for dynamic signatures,
  // forwarding bodies and public provider interfaces.
  const signals = projectionSignals(tokens);
  return tokens.find((token, i) => {
    // A wire generator also emits Rust records. Their ownership is checked
    // on the actual output. A private compiler probe declares no public API.
    if (token.literal === undefined || !RUST_API.test(token.literal)) return false;
    if (wireTemplate(token.literal, signals) && !signatureFragment(tokens, i)) return false;
    // Inspectors match existing Rust source. A search needle is not output.
    if (tokens[i - 1]?.value === "," && tokens[i - 3]?.value === "(" &&
        /^(?:assertContains|assertNotContains)$/u.test(tokens[i - 4]?.value ?? "")) return false;
    const call = tokens[i - 2]?.value ?? "";
    return tokens[i - 1]?.value !== "(" || !/^(?:contains|includes|indexOf|startsWith|endsWith|assertContains)$/u.test(call);
  });
}

/** @param {Tokens} tokens */
function borrowInference(tokens) {
  // A fixed lifetime in a field projection or a higher-ranked ABI check
  // is not inference. Look for the choice of a reference based on another
  // Rust type, or construction of the corresponding signature.
  const projection = tokens.some(t => WIRE_INPUT.test(t.literal ?? t.value));
  /** @param {boolean} abi @param {boolean} inspection @param {boolean} signature */
  const inferred = (abi, inspection, signature) => inspection || signature || !(projection || abi);
  let borrowed;
  let reference = false;
  let inspection = false;
  let signature = false;
  let abi = false;
  for (const token of tokens) {
    if (BORROW_LOGIC.test(token.value)) return token;
    if (token.value === ";") {
      if (borrowed && reference && inferred(abi, inspection, signature)) return borrowed;
      borrowed = undefined;
      reference = inspection = signature = abi = false;
      continue;
    }
    if (token.literal === "const _: ") abi = true;
    if (/^(?:borrow|lifetime)/iu.test(token.value)) borrowed ??= token;
    if (RUST_REFERENCE.test(token.literal ?? "")) reference = true;
    if (/^(?:startsWith|endsWith|includes|test|match|replace|indexOf)$/u.test(token.value)) inspection = true;
    if (/^(?:borrowedResult|borrowReceiver|receiverLifetime|borrowLifetime)$/u.test(token.value)) signature = true;
  }
  if (borrowed && reference && inferred(abi, inspection, signature)) return borrowed;
}

// Follow a prefix or suffix test into the field choice even when the
// descriptor and the Rust reference are handled in separate statements.
/** @param {Tokens} tokens @param {string} source @param {string} file */
function nameBasedBorrow(tokens, source, file) {
  if (!tokens.some(t => /^(?:startsWith|endsWith)$/u.test(t.value)) ||
      !tokens.some(t => /^(?:&'\w+\s|<'\w+>)/u.test(t.literal ?? ""))) return;
  return rustNameBorrow(source, /\.[cm]?tsx?$/iu.test(file), tokens);
}

/** @param {Tokens} tokens */
function inferredFieldBorrow(tokens) {
  // A fixed view can include a lifetime. Selecting a reference by testing
  // the *Rust type* and a list of borrowing owners is an ownership decision,
  // even in a generator that also reads a wire descriptor.
  let selection;
  let compared;
  for (const [i, token] of tokens.entries()) {
    if (token.value === ";") {
      selection = compared = undefined;
      continue;
    }
    if (/^borrow\w*$/iu.test(token.value) && tokens[i + 1]?.value === "." &&
        tokens[i + 2]?.value === "has" && tokens[i + 3]?.value === "(") selection = token;
    if (token.literal === undefined) continue;
    if (tokens[i - 1]?.value === "=" && tokens[i - 2]?.value === "=" &&
        /^(?:String|Vec<.+>|Box<.+>)$/u.test(token.literal)) {
      compared = tokens[i - (tokens[i - 3]?.value === "=" ? 4 : 3)]?.value;
    }
    if (selection && compared && tokens[i - 2]?.value === compared && tokens[i - 1]?.value === "=" &&
        /^&'\w+\s/u.test(token.literal)) return selection;
  }
}

/** @param {Tokens} tokens */
function rpcInventory(tokens) {
  const words = new Set(tokens.map(t => t.value));
  return ["inputType", "outputType", "messageType", "clientStreaming", "serverStreaming"].every(key => words.has(key)) &&
    tokens.some(t => t.literal?.endsWith(".proto")) && tokens.some(t => t.literal?.includes("fn verify("));
}

/** @param {string} file @param {Tokens} tokens @param {boolean} javascript @param {string} source
 * @returns {Readonly<{kind: "inference" | "generator", line: number}> | undefined} */
function generatorFinding(file, tokens, javascript, source) {
  if (!generatorRole(file, tokens)) return;
  const inference = javascript && (borrowInference(tokens) ?? nameBasedBorrow(tokens, source, file) ?? inferredFieldBorrow(tokens));
  if (inference) return { kind: "inference", line: inference.line };
  const native = NATIVE_MODULE.test(posix.basename(file));
  const api = emittedDeclaration(tokens);
  if (api) return { kind: "generator", line: api.line };
  if (native && !file.endsWith(".rs")) {
    const output = tokens.find(t => t.literal?.endsWith(".native-api.json"));
    if (output && !rpcInventory(tokens)) return { kind: "generator", line: output.line };
  }
}

// Generic forwarding functions can pass explicit type arguments. Stop at
// the end of the body so malformed generic syntax cannot consume another item.
/** @param {Tokens} tokens @param {number} cursor @param {number} end */
function callArguments(tokens, cursor, end) {
  if (tokens[cursor]?.value === "(") return cursor;
  if (tokens[cursor]?.value !== ":" || tokens[cursor + 1]?.value !== ":" || tokens[cursor + 2]?.value !== "<") return;
  let depth = 1;
  for (let i = cursor + 3; i < end; i++) {
    if (tokens[i]?.value === "<") depth++;
    if (tokens[i]?.value === ">" && --depth === 0) return tokens[i + 1]?.value === "(" ? i + 1 : undefined;
  }
}

// Inspect the emitted function itself, including macro arms. A method
// named *_impl or a call in a larger body does not establish a shim.
/** @param {Tokens} tokens @param {number} index @param {Map<number,number>} pairs */
function forwards(tokens, index, pairs) {
  let cursor = index + 1;
  while (["const", "async", "unsafe"].includes(tokens[cursor]?.value ?? "")) cursor++;
  if (tokens[cursor]?.value !== "fn") return false;
  const name = tokens[cursor + 1]?.value;
  if (!name) return false;
  for (cursor += 2; cursor < tokens.length; cursor++) {
    const word = tokens[cursor]?.value;
    if (word === "{") break;
    if (word === ";" || word === "pub" || word === "}") return false;
    cursor = pairs.get(cursor) ?? cursor;
  }
  const end = pairs.get(cursor);
  if (!end) return false;
  cursor++;
  if (tokens[cursor]?.value === "return") cursor++;
  while (tokens[cursor + 1]?.value === ":" && tokens[cursor + 2]?.value === ":" &&
      tokens[cursor + 3]?.value !== "<") cursor += 3;
  if (tokens[cursor]?.value === "self" && tokens[cursor + 1]?.value === ".") cursor += 2;
  if (tokens[cursor]?.value !== name + "_impl") return false;
  const call = callArguments(tokens, cursor + 1, end);
  if (call === undefined) return false;
  const close = pairs.get(call);
  if (!close || end - close > 4) return false;
  const tail = tokens.slice(close + 1, end).map(t => t.value).join("");
  return /^(?:\.await)?;?$/u.test(tail);
}

/** @param {Inputs} inputs @param {string} file @param {Tokens} tokens */
function checkForwarders(inputs, file, tokens) {
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return;
  const site = tokens.find((t, i) => t.value === "pub" && forwards(tokens, i, pairs));
  if (site) reportNativeViolation(inputs, file, site.line, "shim");
}

// A driver can invoke Buf and hand the descriptor to a transport compiler.
// Continue inspecting the driver and all local emitters independently.
/** @param {Tokens} tokens */
function descriptorDriver(tokens) {
  return tokens.some((t, i) => t.literal === "buf" && tokens[i + 2]?.literal === "build" &&
    tokens[i + 4]?.literal === "--as-file-descriptor-set") &&
    !tokens.some(t => t.literal?.endsWith(".native-api.json") || RUST_API.test(t.literal ?? ""));
}

// A generic parameter can occupy a field directly, inside a payload
// type, or as the parameter list of a generated Rust alias.
/** @param {string} target @param {ReadonlySet<string | undefined>} parameters @param {boolean} aliases */
function nativeTypeBinding(target, parameters, aliases) {
  if (/^&'\w+\s|^<'\w+>$/u.test(target)) return true;
  if (aliases && parameters.has(target)) return true;
  const parameter = /^(?:[\w:]+<([A-Z])>|([A-Z]))$/u.exec(target);
  return !!parameter && parameters.has("<" + (parameter[1] ?? parameter[2]) + ">");
}

// A generator can encode Rust types as a dictionary of empty protobuf
// messages. Record only concrete bindings for the exact schemas it reads.
// A field named "borrowed" or a lifetime in a wire adapter proves neither.
/** @typedef {Map<string, Set<string>[]>} Bindings */
/** @param {Bindings} bindings @param {string} file @param {Tokens} tokens */
function collectBindings(bindings, file, tokens) {
  if (!/\.(?:[cm]?[jt]sx?|py)$/iu.test(file) || testProgram(file, tokens)) return;
  if (!tokens.some(t => t.literal?.endsWith(".rs"))) return;
  const schemas = new Set(tokens.map(t => t.literal).filter(path => path?.endsWith(".proto")));
  if (!schemas.size) return;
  const parameters = new Set(tokens.map(t => t.literal).filter(text => /^<[A-Z]>$/u.test(text ?? "")));
  const aliases = tokens.some(t => t.literal?.includes("pub type "));
  const exports = tokens.some(t => t.literal?.includes("pub use ")) &&
    tokens.some((t, i) => t.literal === "From" && tokens[i + 1]?.value === "+");
  const selectors = new Set();
  for (const [i, token] of tokens.entries()) {
    const name = token.literal ?? token.value;
    if (exports && /^[A-Z]\w*Exports$/u.test(name)) selectors.add(name + ".From*");
    if (aliases && /^(?:ResultOf|AliasOf)\.[A-Z]\w*$/u.test(name)) selectors.add(name);
    if (!/^\.?(?:[A-Z]\w*\.)*[A-Z]\w*$/u.test(name) || ![":", ","].includes(tokens[i + 1]?.value ?? "")) continue;
    const type = tokens[i + 2]?.value === "[" ? tokens[i + 3] : tokens[i + 2];
    const target = type?.literal ?? "";
    if (nativeTypeBinding(target, parameters, aliases)) selectors.add(name.replace(/^\./u, ""));
  }
  if (!selectors.size) return;
  for (const literal of schemas) {
    if (!literal) continue;
    if (!bindings.has(literal)) bindings.set(literal, []);
    bindings.get(literal)?.push(selectors);
  }
}

/** @param {Inputs} inputs @param {string} file @param {Bindings} bindings */
function checkGenerator(inputs, file, bindings) {
  const name = posix.basename(file);
  const entry = NATIVE_ENTRY.test(name);
  const language = posix.extname(file).slice(1).toLowerCase();
  const javascript = /^[cm]?[jt]sx?$/u.test(language);
  const source = inputs.readText(file);
  if (javascript && dedicatedTest(file, source)) return;
  const projection = language === "rs" && /\b\w+_impl\s*(?:\(|::<)/u.test(source) &&
    (/(?:^|\/)(?:gen|generated)\//u.test(file) || hasGeneratorHeader(source, true));
  // A Rust source declaration is ordinary implementation code. Only source
  // literals in generator tools can establish that a second API is emitted.
  if (!projection && !javascript && !GENERATOR.test(file) && !NATIVE_MODULE.test(name) &&
      !/(?:\.rs|rustfmt|\.native-api\.json)/u.test(source)) return;
  if (!entry && !/(?:\bpub\s|_impl\b|\bfn\s|borrow|lifetime|\.rs|rustfmt|\.native-api\.json|&'|<')/iu.test(source)) return;
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
    return reject(inputs.fail, file, 1, "oversized generator source", inputs.collector);
  }
  const tokens = tokenize(source, language === "sh" || language === "rb" ? "py" : language,
    (line, reason) => reject(inputs.fail, file, line, reason, inputs.collector));
  if (entry && !descriptorDriver(tokens)) return reportNativeViolation(inputs, file, 1, "generator");
  if (projection) checkForwarders(inputs, file, tokens);
  collectBindings(bindings, file, tokens);
  const finding = generatorFinding(file, tokens, javascript, source);
  if (finding) reportNativeViolation(inputs, file, finding.line, finding.kind);
}

/** @param {Inputs} inputs @param {boolean} hasSchemas */
export function checkNativeGeneration(inputs, hasSchemas) {
  /** @type {Bindings} */
  const bindings = new Map();
  for (const file of inputs.trackedFiles) {
    if (!SCRIPT.test(file)) continue;
    // Repositories without a schema need no general source scan. Still
    // enforce generator entry points and output ownership across the org.
    if (hasSchemas || GENERATOR.test(file) || NATIVE_MODULE.test(posix.basename(file)) ||
        /(?:^|\/)generated\/.*\.rs$/u.test(file)) checkGenerator(inputs, file, bindings);
  }
  checkDuplicates(inputs);
  return bindings;
}
