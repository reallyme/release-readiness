// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { counterTags } from "./rust-fixtures.mjs";
import { rustItemAttributes } from "./rust-targets.mjs";
import { fileSelectors } from "./rust-native-evidence.mjs";
import { hasRestrictedRustVisibility } from "./protobuf-runtime.mjs";
import { MAX_DEPTH, TYPE_KEYWORDS, nameKey } from "./protobuf-lex.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {Readonly<{path: string, line: number, kind: string, name: string, fields: Map<string,string>}> & {partial?: boolean, selections?: readonly string[]}} Owner
 * @typedef {Readonly<{names: Map<string, Owner[]>, shapes: Map<string, Owner[]>}>} Ownership
 * @typedef {(index:number, owners: readonly Owner[])=>boolean} View
 * @typedef {readonly Owner[] | "shape"} RecordEvidence
 * @typedef {readonly Owner[] | "service" | "options" | "operation" | "rpc-binding" | "generator-quote" | "codec-import" | "codec-receiver" | "codec-fragment" | Readonly<{derive: string}>
 *   | "tool-compiler" | "codec-assertion" | Readonly<{dependency: string}> | Readonly<{guardedCodec: string}>
 *   | Readonly<{pythonAnalyzer: string}>} Conflict
 * @typedef {(line: number, reason: string, conflict?: Conflict, index?: number) => void} Report
 */

// An AST call can be hidden inside a formatted string. Keep the import
// blocking unless every unapproved call is visible to the token scanner.
/** @param {import("./protobuf-package-surface.mjs").PythonScope | undefined} scope @param {Tokens} tokens */
export function pythonCodecSites(scope, tokens) {
  if (!scope?.consumers.length) return scope?.quotes;
  const [binding, ...calls] = scope.consumers;
  const pending = new Set(calls);
  for (const [index, token] of tokens.entries()) {
    if (token.offset === undefined || tokens[index - 1]?.value !== "." ||
        !/^(?:loads?|dumps?)$/u.test(token.value)) continue;
    pending.delete(token.offset);
  }
  if (pending.size || binding === undefined) return scope.quotes;
  return new Set([...scope.quotes, binding]);
}

// Missing regeneration leaves native binding and duplicate ownership checks
// unresolved. Preserve each blocking location without assuming authorship.
/** @param {string} rule @param {string} reason @param {string} manifest */
export function outputEvidence(rule, reason, manifest) {
  if (rule === "CONTRACT-002") return {
    message: "unverified generator output contains an export without matching generated native declaration. " +
      "Prove clean regeneration and verify the exported signature against the schema.",
    authoritativeSource: manifest, rootCause: "unverified-native-export",
    remediation: "verify-generated-native-binding",
  };
  if (rule === "CONTRACT-001") return {
    message: "unverified generator output contains a possible contract (" + reason +
      "). Prove clean regeneration or remove the handwritten duplicate.",
    authoritativeSource: manifest, rootCause: "unverified-contract-origin",
    remediation: "verify-generation-before-resolving-duplicates",
  };
}
/** @param {string} reason @param {Exclude<Conflict, string>} conflict */
function sourceEvidence(reason, conflict) {
  if ("pythonAnalyzer" in conflict) {
    return {
      message: "Possible " + reason + " in a reviewed generator. Restore Python analysis and verify the output destination.",
      authoritativeSource: conflict.pythonAnalyzer, rootCause: "unverified-python-roles", remediation: "restore-python-analysis",
    };
  }
  if ("guardedCodec" in conflict) {
    return {
      message: "Guarded codec matches an unverified binding. Prove clean regeneration and verify the pinned Buffa runtime.",
      authoritativeSource: conflict.guardedCodec, rootCause: "unverified-guarded-codec",
      remediation: "verify-generated-codec-binding",
    };
  }
  if ("dependency" in conflict) {
    return {
      message: "TypeScript export depends on an unverified generated module. " +
        "Prove clean regeneration before deciding whether the binding is a " + reason + ".",
      authoritativeSource: conflict.dependency, rootCause: "unverified-typescript-binding",
      remediation: "verify-generated-typescript-binding",
    };
  }
  if ("derive" in conflict) {
    return {
      message: "Serde import matches a derive in " + conflict.derive + ". Prove clean regeneration of the included model.",
      authoritativeSource: conflict.derive, rootCause: "unverified-derive-origin", remediation: "verify-generated-model",
    };
  }
  const owners = conflict.map(owner => owner.path + ":" + owner.line).sort();
  return {
    message: "possible " + reason + " at " + owners.slice(0, 3).join(", ") +
      ". The Rust and protobuf representations differ. Verify ownership before changing the native type.",
    authoritativeSource: conflict.length === 1 ? conflict[0]?.path : null,
    rootCause: "conflicting-contract-representations", remediation: "verify-contract-ownership",
  };
}

// A Rust struct can implement a service or hold local runtime settings.
// Neither a name nor an impl block proves ownership of a contract.
/** @param {string} reason @param {Conflict} conflict @param {import("./rust-visibility.mjs").UnknownVisibility} [visibility] */
export function ownershipEvidence(reason, conflict, visibility) {
  if (typeof conflict === "object") return sourceEvidence(reason, conflict);
  if (conflict === "tool-compiler") {
    return {
      message: "possible " + reason + ". Cannot verify JavaScript tool usage without the pinned TypeScript compiler. " +
        "Run npm ci --include=dev --ignore-scripts in the release-readiness checkout and repeat the check.",
      authoritativeSource: null, rootCause: "unverified-javascript-tool", remediation: "install-pinned-checker-dependencies",
    };
  }
  if (conflict === "generator-quote") {
    return {
      message: "possible " + reason + ". The verified generator quotes a projected value. " +
        "Trace every use to a generated source literal or a schema-owned serializer.",
      authoritativeSource: null, rootCause: "unverified-generator-quote", remediation: "verify-codec-ownership",
    };
  }
  if (conflict === "codec-fragment") {
    return {
      message: "possible " + reason + ". Trace the quoted fragment to its consumer and verify whether it " +
        "checks source text or constructs wire data.",
      authoritativeSource: null, rootCause: "unverified-codec-fragment", remediation: "verify-codec-ownership",
    };
  }
  if (conflict === "codec-assertion") {
    return {
      message: "possible " + reason + ". The fragment matches tracked text, but the assertion is unverified. " +
        "Trace its binding to the managed RELEASE_READINESS_CORE_URL and verify exclusive assertion use.",
      authoritativeSource: null, rootCause: "unverified-codec-fragment", remediation: "verify-codec-ownership",
    };
  }
  if (conflict === "codec-receiver") {
    return {
      message: "possible " + reason + ". Resolve the receiver of .json() and verify whether it selects a format " +
        "or implements serialization.",
      authoritativeSource: null, rootCause: "unverified-codec-receiver", remediation: "verify-codec-ownership",
    };
  }
  if (conflict === "codec-import") {
    return {
      message: "possible " + reason + ". Trace the imported binding to its uses and verify codec ownership. " +
        "An import alone does not identify an implementation.",
      authoritativeSource: null, rootCause: "unverified-codec-import", remediation: "verify-codec-ownership",
    };
  }
  if (conflict === "rpc-binding") {
    return {
      message: "possible " + reason + ". The signature names the RPC request and response. " +
        "Verify the compiler-resolved types, generated service binding and any independently exported API.",
      authoritativeSource: null, rootCause: "unverified-rpc-binding", remediation: "verify-contract-ownership",
    };
  }
  if (conflict === "operation") {
    return {
      message: "possible " + reason + ". The name matches an RPC, but the source has no verified Cargo target " +
        "or matching request in its signature. Verify its consumers and operation binding." +
        (visibility?.staging ? " Also " + visibility.staging + "." : ""),
      authoritativeSource: null, rootCause: "unverified-operation-role", remediation: "verify-contract-ownership",
    };
  }
  if (conflict === "service") {
    return {
      message: "possible " + reason + ". A Service suffix alone cannot distinguish a Rust adapter from a service contract. " +
        "Verify the generated trait binding and check any additional public API.",
      authoritativeSource: null, rootCause: "unverified-service-role", remediation: "verify-service-implementation",
    };
  }
  if (conflict === "options") {
    return {
      message: "possible " + reason + ". An Options suffix alone cannot distinguish internal execution settings " +
        "from a configuration contract. Verify the type's consumers and trace any contract to its schema." +
        (visibility ? " Resolve visibility in " + JSON.stringify(visibility.crateRoot) + " (" + visibility.reason + ")." : ""),
      authoritativeSource: null, rootCause: "unverified-options-role", remediation: "verify-contract-ownership",
    };
  }
}

// Short names and field sets need not be unique across protobuf packages.
// Preserve ambiguity instead of selecting the last schema visited.
/** @param {Map<string, Owner[]>} index @param {string} key @param {Owner} owner */
function remember(index, key, owner) {
  const group = index.get(key);
  if (group) group.push(owner);
  else index.set(key, [owner]);
}

// Compare complete field sets across snake_case and camelCase. A single field
// is too ambiguous to identify a renamed record (e.g. a private value guard).
/** @param {Iterable<string>} fields */
function shape(fields) {
  return [...fields].sort().join(",");
}
/** @param {Tokens} tokens @param {number} start */
function requestName(tokens, start) {
  let cursor = start;
  if (tokens[cursor]?.value === "stream" && tokens[cursor + 1]?.value !== ")") cursor++;
  if (tokens[cursor]?.value === ".") cursor++;
  while (tokens[cursor + 1]?.value === ".") cursor += 2;
  return tokens[cursor + 1]?.value === ")" ? tokens[cursor]?.value : undefined;
}

/** @param {Tokens} tokens @param {number} start @param {string} operation
 * @param {string | undefined} request @param {Set<string>} pairs */
function indexResponse(tokens, start, operation, request, pairs) {
  if (!request) return;
  let end = start;
  while (tokens[end] && tokens[end]?.value !== ")" && end - start < 128) end++;
  if (tokens[end + 1]?.value !== "returns" || tokens[end + 2]?.value !== "(") return;
  const response = requestName(tokens, end + 3);
  if (response) pairs.add(operation + ":" + request + ":" + response);
}

// Spelled type paths can point to local aliases. Use a matching pair only
// to request compiler evidence, never to authorize a public declaration.
/** @param {Tokens} tokens @param {number} start @param {string} operation
 * @param {{requests: ReadonlySet<string>, rpcPairs: ReadonlySet<string>}} schema */
export function rpcBindingCandidate(tokens, start, operation, schema) {
  const requests = new Set();
  let result = false;
  for (let i = start; i < tokens.length && i - start < 256; i++) {
    const value = tokens[i]?.value;
    if (!value || ["{", ";", "fn"].includes(value)) break;
    if (value === "-" && tokens[i + 1]?.value === ">") result = true;
    if (tokens[i - 1]?.value !== ":" || tokens[i - 2]?.value !== ":") continue;
    if (!result && schema.requests.has(operation + ":" + value)) requests.add(value);
    if (result) {
      for (const request of requests) if (schema.rpcPairs.has(operation + ":" + request + ":" + value)) return true;
    }
  }
  return false;
}

// Only a proved implementation role can supply these inputs. A name collision
// is still ambiguous when any overload is missing or shares request fields.
/** @param {Ownership & { requests: ReadonlySet<string> }} schema
 * @param {string} operation @param {ReadonlySet<string>} inputs */
export function distinctRequestInputs({ names, requests }, operation, inputs) {
  const keys = new Set([...inputs].map(nameKey));
  let matched = false;
  for (const request of requests) {
    if (!request.startsWith(operation + ":")) continue;
    const type = nameKey(request.slice(operation.length + 1));
    const owners = names.get(type);
    if (keys.has(type) || owners?.length !== 1) return false;
    const owner = owners[0];
    if (owner?.kind !== "message" || owner.partial || !owner.fields.size) return false;
    for (const field of owner.fields.keys()) if (keys.has(field)) return false;
    matched = true;
  }
  return matched;
}

/** @param {string} path @param {Tokens} tokens
 * @param {Ownership & { operations: Set<string>, requests: Set<string>, rpcPairs: Set<string>, fieldsByName: Set<string> }} schema
 */
export function addSchema(path, tokens, { names, operations, requests, rpcPairs, shapes, fieldsByName }) {
  /** @type {Array<Owner | null>} */
  const bodies = [];
  const selectors = fileSelectors(tokens);
  for (const [i, { value: kind }] of tokens.entries()) {
    const name = nameKey(tokens[i + 1]?.value ?? "");
    if (kind === "{") {
      const header = tokens[i - 2];
      if (header && ["message", "enum", "service"].includes(header.value)) {
        const owner = { path, line: header.line, kind: header.value,
          name: nameKey(tokens[i - 1]?.value ?? ""), fields: new Map(), selections: selectors.get(i - 2) };
        remember(names, owner.name, owner);
        bodies.push(owner);
      } else bodies.push(null);
    } else if (kind === "}") {
      const owner = bodies.pop();
      if (owner?.kind === "message" && owner.fields.size > 1) remember(shapes, shape(owner.fields.keys()), owner);
    } else if (kind === "oneof" || kind === "extensions" || kind === "group") {
      // Nested and extensible fields are not fully indexed by this pass.
      const owner = bodies.at(-1);
      if (owner?.kind === "message") owner.partial = true;
    } else if (kind === "=" && /^(?:0x[0-9a-f]+|\d+)$/u.test(name)) {
      const owner = bodies.at(-1);
      const field = tokens[i - 1]?.value;
      if (owner && field && /^[A-Za-z_]\w*$/u.test(field)) {
        owner.fields.set(nameKey(field), tokens[i - 2]?.value ?? "");
        if (owner.kind === "message") fieldsByName.add(nameKey(field));
      }
    }
    if (kind === "rpc" && tokens[i + 2]?.value === "(") {
      operations.add(name);
      const request = requestName(tokens, i + 3);
      requests.add(name + ":" + (request ?? ""));
      indexResponse(tokens, i + 3, name, request, rpcPairs);
    }
  }
}

/** @param {Tokens} tokens @param {number} index @param {ReadonlySet<number>} [emitted] */
function startsRecordDeclaration(tokens, index, emitted) {
  if (emitted?.has(index)) return false;
  const previous = tokens[index - 1]?.value;
  // A member called `type` cannot declare the next object literal.
  return TYPE_KEYWORDS.has(tokens[index]?.value ?? "") && /^[A-Za-z_$][\w$]*$/u.test(tokens[index + 1]?.value ?? "") &&
    previous !== "." && previous !== "import";
}

/** @typedef {{index: number, fields: Map<string,string>, variants: Set<string>}} SourceRecord */

// A conflicting native representation is a reason to verify ownership,
// never evidence that a similarly named contract may be handwritten.
/** @param {SourceRecord} record @param {Tokens} tokens @param {Owner} owner */
function conflictingName(record, tokens, owner) {
  const kind = tokens[record.index]?.value;
  // A oneof can be projected as a Rust enum without a named field record.
  if (kind === "enum" && owner.kind === "message") return owner.fields.size > 0;
  if (kind === "enum" && owner.kind === "enum" && record.variants.size) {
    for (const field of owner.fields.keys()) {
      const variant = field.startsWith(owner.name) ? field.slice(owner.name.length) : field;
      if (record.variants.has(field) || record.variants.has(variant)) return false;
    }
    return owner.fields.size > 0;
  }
  if (kind !== "struct" || owner.kind !== "message" || owner.fields.size < 2) return false;
  const tuple = tokens[record.index + 2]?.value === "(";
  return (tuple || record.fields.size > 0) && record.fields.size !== owner.fields.size &&
    ![...record.fields.keys()].some(field => owner.fields.has(field));
}

/** @param {Tokens} tokens @param {number} i */
function fieldType(tokens, i) {
  const value = tokens[i + 1]?.value ?? "";
  if (value === "Vec" && tokens[i + 2]?.value === "<" && tokens[i + 3]?.value === "u8" &&
      tokens[i + 4]?.value === ">") return "Vec<u8>";
  return value;
}

// Preserve a blocking match even when the native types disagree. A
// different representation can still encode the very same wire contract.
const SCALARS = new Map([
  ["String", "string"], ["Vec<u8>", "bytes"], ["bool", "bool"],
  ["f32", "float"], ["f64", "double"],
]);
const PROTO_SCALARS = new Set(SCALARS.values());

/** @param {SourceRecord} record @param {string} name @param {Owner} owner */
function conflictingFields(record, name, owner) {
  if (name === owner.name) return false;
  for (const [field, type] of record.fields) {
    const scalar = SCALARS.get(type);
    const schema = owner.fields.get(field);
    if (scalar && schema && PROTO_SCALARS.has(schema) && schema !== scalar) return true;
  }
  return false;
}

// Symbolic inputs to an assertion can share field names with an unrelated
// message. Bind the proof operations to the same inherent implementation.
/** @param {Tokens} tokens */
function proofWitnesses(tokens) {
  const names = new Set();
  let depth = 0;
  let owner;
  let symbolic = false;
  let assertion = false;
  for (const [i, { value }] of tokens.entries()) {
    if (!depth && value === "impl" && tokens[i + 2]?.value === "{") {
      owner = tokens[i + 1]?.value;
      symbolic = assertion = false;
    }
    if (value === "{") depth++;
    if (value === "}") depth--;
    if (!owner) continue;
    if (value === "kani" && tokens.slice(i, i + 5).map(t => t.value).join("") === "kani::any(") symbolic = true;
    if (value === "assert" && tokens[i + 1]?.value === "!") assertion = true;
    if (value === "}" && depth === 0) {
      if (symbolic && assertion) names.add(owner);
      owner = undefined;
    }
  }
  return names;
}

/** @param {SourceRecord} record @param {Tokens} tokens @param {ReadonlySet<string>} witnesses
 * @param {readonly Owner[]} owners */
function unrelatedWitness(record, tokens, witnesses, owners) {
  if (!witnesses.has(tokens[record.index + 1]?.value ?? "") ||
      tokens[record.index]?.value !== "struct" || tokens[record.index - 1]?.value === "pub") return false;
  // An integer scalar cannot be the generated storage for a byte sequence.
  // Matching names, compatible types and ambiguous encodings stay governed.
  return [...record.fields].every(([key, type]) => /^[ui](?:8|16|32|64|128)$/u.test(type) &&
    owners.every(owner => owner.fields.get(key) === "bytes"));
}

/** @param {SourceRecord} record @param {Tokens} tokens @param {Ownership} contract
 * @param {string} language @param {Report} rejectAt @param {Map<number,RecordEvidence>} records
 * @param {ReadonlySet<string> | undefined} witnesses @param {View} [view] */
function compareRecord(record, tokens, contract, language, rejectAt, records, witnesses, view) {
  const name = nameKey(tokens[record.index + 1]?.value ?? "");
  const named = contract.names.get(name);
  const matches = contract.shapes.get(shape(record.fields.keys()));
  if (matches) {
    if (language === "rs" && view?.(record.index, matches)) return;
    if (!named && witnesses && unrelatedWitness(record, tokens, witnesses, matches)) return;
    records.set(record.index, "shape");
    const different = language === "rs" && matches.every(owner => conflictingFields(record, name, owner));
    rejectAt(tokens[record.index]?.line ?? 1, "duplicate contract field set", different ? matches : undefined);
  } else if (language === "rs" && named?.every(owner => conflictingName(record, tokens, owner))) {
    records.set(record.index, named);
  }
}

/** @param {Tokens} tokens @param {number} i */
function fieldSeparator(tokens, i) {
  return tokens[i]?.value === ":" && tokens[i - 1]?.value !== ":" && tokens[i + 1]?.value !== ":";
}

/** @param {Tokens} tokens @param {Ownership} contract @param {string} language @param {Report} rejectAt
 * @param {boolean} [proof] @param {ReadonlySet<number>} [emitted] @param {View} [view] */
export function checkRecordShapes(tokens, contract, language, rejectAt, proof = false, emitted, view) {
  const witnesses = proof ? proofWitnesses(tokens) : undefined;
  /** @type {Map<number, RecordEvidence>} */
  const records = new Map();
  /** @type {Array<SourceRecord | null>} */
  const stack = [];
  let declaration;
  for (const [i, { value, line }] of tokens.entries()) {
    if (startsRecordDeclaration(tokens, i, emitted)) declaration = i;
    if (value === ";" || value === "}") declaration = undefined;
    if (value === "{" || value === "(") {
      if (stack.length >= MAX_DEPTH) {
        rejectAt(line, "source nesting limit exceeded");
        return records;
      }
      stack.push(declaration === undefined ? null : { index: declaration, fields: new Map(), variants: new Set() });
      declaration = undefined;
    } else if (value === "}" || value === ")") {
      const record = stack.pop();
      if (record) compareRecord(record, tokens, contract, language, rejectAt, records, witnesses, view);
    } else if (fieldSeparator(tokens, i)) {
      const field = tokens[i - (tokens[i - 1]?.value === "?" ? 2 : 1)];
      if (field) stack.at(-1)?.fields.set(nameKey(field.literal ?? field.value), fieldType(tokens, i));
    } else if (language === "rs" && (tokens[i - 1]?.value === "{" || tokens[i - 1]?.value === ",")) {
      if (/^[A-Za-z_]\w*$/u.test(value)) stack.at(-1)?.variants.add(nameKey(value));
    }
  }
  return records;
}

// A verified opaque declaration accounts for the public handle only.
// Schema names, field sets and serialization are checked independently.
/** @param {string} name @param {{internal: boolean, options: boolean, bound: boolean}} evidence */
export function rustStructRole(name, { internal, options, bound }) {
  if (internal && (name.endsWith("Policy") || options)) return;
  if (internal && name.endsWith("Options")) return "options";
  if (bound && /(?:Policy|Service)$/u.test(name)) return;
  return name.endsWith("Service") ? "service" : "suffix";
}

// Schema names, record shapes and codecs take priority over observed local use.
/** @param {string} language @param {Tokens} tokens @param {number} i @param {Ownership["names"]} names @param {() => Tokens} parent */
export function runtimeEnum(language, tokens, i, names, parent) {
  if (language !== "rs" || tokens[i]?.value !== "enum" || !hasRestrictedRustVisibility(tokens, i)) return false;
  const name = tokens[i + 1]?.value;
  if (!name || !/(?:Event|Policy)$/u.test(name)) return false;
  const shape = runtimeVariants(tokens, i + 2);
  if (!shape || shape.variants.size < 2) return false;
  for (const owners of names.values()) {
    for (const owner of owners) {
      if (owner.kind !== "enum") continue;
      const values = [...owner.fields.keys()].map(key => key.startsWith(owner.name) ? key.slice(owner.name.length) : key);
      if ([...shape.variants].every(key => values.includes(nameKey(key)))) return false;
    }
  }
  return localSignal(tokens, i, parent, name, shape.variants, shape.payload);
}

/** @param {Tokens} tokens @param {number} i @param {() => Tokens} parent
 * @param {string} name @param {ReadonlySet<string>} variants @param {boolean} payload */
function localSignal(tokens, i, parent, name, variants, payload) {
  const inherited = tokens[i - 1]?.value === ")" && tokens[i - 2]?.value === "super";
  const uses = inherited ? [...tokens, ...parent()] : tokens;
  if (uses.some(t => /^(?:serde.*|Serialize|Deserialize|repr|prost|encode|decode)$/u.test(t.value))) return false;
  if (!payload) return name.endsWith("Event") && rustItemAttributes(tokens, i).test && counterTags(tokens, i, variants);
  const source = " " + uses.map(t => t.value).join(" ") + " ";
  if (!source.includes(" match ") || ![...variants].every(v => source.includes(" " + name + " : : " + v + " "))) return false;
  if (name.endsWith("Policy")) return true;
  return source.includes(" mpsc : : Sender < " + name + " >") && /\. (?:try_)?send \( /u.test(source);
}

/** @param {Tokens} tokens @param {number} cursor */
function runtimeVariants(tokens, cursor) {
  if (tokens[cursor]?.value === "<" && tokens[cursor + 2]?.value === ">") cursor += 3;
  if (tokens[cursor]?.value !== "{") return;
  const variants = new Set();
  let depth = 0, payload = false;
  for (let i = cursor + 1; i < tokens.length; i++) {
    const value = tokens[i]?.value;
    if (!value || ["#", "=", "!", ";"].includes(value)) return;
    if (!depth && value === "}") return { variants, payload };
    if (!depth && ["{", ","].includes(tokens[i - 1]?.value ?? "")) {
      if (!/^[A-Z]\w*$/u.test(value)) return;
      variants.add(value);
    }
    if (value === "(" || value === "{") {
      depth++;
      payload = true;
    }
    if (value === ")" || value === "}") depth--;
  }
}
