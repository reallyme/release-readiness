// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { authnConsumers, authnRuntimePorts, registryConsumer } from "./rust-authn-consumers.mjs";
import { adapterConsumers } from "./rust-adapter-consumers.mjs";
import { issuerProbeGuard, issuerProviderGuard } from "./rust-provider-guards.mjs";
import { resourceConsumers } from "./rust-identity-resources.mjs";
import { reasonConsumers } from "./rust-reason-access.mjs";
import { statusConsumers } from "./rust-status-delegation.mjs";
import { identityAliases, identityOwners, unownedMessageAlias, ownsGeneratedOperation } from "./rust-identity-owners.mjs";
import { loopbackConsumers } from "./rust-loopback-consumers.mjs";
import { readerConsumers } from "./rust-rmdoc-consumers.mjs";
import { recheckedProjection } from "./provenance.mjs";
import { nativeSelectors } from "./rust-native-selectors.mjs";
import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { CONTRACT_SUFFIX, MAX_SOURCE_BYTES, nameKey } from "./protobuf-lex.mjs";
import { consumerProbe, declarationIndex, matchingSite, projectionImport } from "./rust-native-declarations.mjs";

/** @typedef {import("./rust-targets.mjs").Sources & {pinProject?:(file:string)=>boolean, reviewRoots?: ReadonlySet<string>}} Sources
 * @typedef {Readonly<Record<string,unknown>>} RecordValue
 * @typedef {Map<string,Set<number>>} Sites
 * @typedef {ReturnType<ReturnType<typeof nativeEvidence>["finish"]>} NativeBindings
 * @typedef {import("./rust-native-declarations.mjs").Site} Site
 * @typedef {{source:string, root:string, path:string, schema:string, host?:string, retired?:boolean, messageAlias?:boolean, aliasTarget?:string, delegated?:boolean, status?:readonly number[], site:Site, guard:string, declaration:string, probe:string, scope:string,
 * id:string, start:number, end:number, actual:string, expected:string, active:boolean, mismatch:boolean}} Check
 * @typedef {{offset:number, text:string, mark:(key:string, offset:number)=>void}} Edit
 */

/** @param {unknown} value @returns {value is RecordValue} */
function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @param {string} suffix @param {Sources} sources @returns {value is string} */
function tracked(value, suffix, sources) {
  return typeof value === "string" && value.endsWith(suffix) && isSafeRepoPath(value) && sources.trackedFiles.has(value);
}

/** @param {string} text */
export function nativeInventory(text) {
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return;
  try {
    /** @type {unknown} */
    const data = JSON.parse(text);
    // Require canonical machine output. JSON.parse alone collapses duplicate
    // keys, making it possible for two readers to see different interfaces.
    if (!record(data) || data.version !== 1 || Object.keys(data).length !== 4 ||
        !Array.isArray(data.items) || !data.items.length || data.items.length > 4096) return;
    if (![JSON.stringify(data), JSON.stringify(data, null, 2)].includes(text.trim())) return;
    return data;
  } catch {
    return;
  }
}

/** @param {unknown} value @returns {value is string} */
function configuration(value) {
  return typeof value === "string" && (value === "" ||
    /^#\[cfg\([a-zA-Z0-9_,. +="()-]+\)\]$/u.test(value));
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored
 * @param {ReadonlyMap<string,unknown>} roots @param {Map<string,string>} failures */
function collect(sources, authored, roots, failures) {
  /** @type {Map<string,ReturnType<typeof declarationIndex>>} */
  const indices = new Map();
  /** @type {Map<string,Check>} */
  const checks = new Map();
  for (const path of sources.generated ?? []) {
    if (!path.endsWith(".native-api.json")) continue;
    const data = nativeInventory(sources.readText(path));
    if (!data || !tracked(data.root, ".rs", sources) || !roots.has(data.root) ||
        !tracked(data.schema, ".proto", sources) || !Array.isArray(data.items)) {
      failures.set(path, "invalid native API inventory, library root or schema");
      continue;
    }
    for (const item of data.items) {
      const check = resolve(item, data.root, path, sources, authored, indices);
      if (!check) {
        failures.set(path, "native declaration or consumer probe does not match the generated contract");
        continue;
      }
      const key = check.source + ":" + check.site.index;
      if (checks.has(key)) failures.set(path, "duplicate native API evidence");
      checks.set(key, { ...check, schema: data.schema });
    }
  }
  collectAuthn({ sources, authored, roots, failures, indices, checks });
  for (const entry of [...adapterConsumers(sources, authored, roots), ...readerConsumers(sources, authored, roots),
    ...statusConsumers(sources, authored, roots),
    ...identityOwners(sources, authored, roots), ...identityAliases(sources, authored, roots), ...reasonConsumers(sources, authored, roots),
    ...loopbackConsumers(sources, authored, roots), ...resourceConsumers(sources, authored, roots)]) {
    const key = entry.source + ":" + entry.site.index;
    if (checks.has(key)) failures.set(entry.path, "duplicate reviewed adapter evidence");
    const id = randomBytes(16).toString("hex");
    checks.set(key, { ...entry, id, start: 0, end: 0, actual: "", expected: "", active: false, mismatch: false });
  }
  return [...checks.values()];
}

/** @typedef {{sources: Sources, authored: ReadonlySet<string>, roots: ReadonlyMap<string,unknown>,
 * failures: Map<string,string>, indices: Map<string,ReturnType<typeof declarationIndex>>, checks: Map<string,Check>}} Collection */

/** @param {Collection} collection */
function collectAuthn(collection) {
  const { sources, authored, roots, failures, indices, checks } = collection;
  const reviewed = authnConsumers(sources);
  if (!reviewed) failures.set("Cargo.toml", "missing reviewed authentication consumers or independent signature baseline");
  for (const { name, text } of reviewed ?? []) {
    const data = nativeInventory(text);
    if (!data || !tracked(data.root, ".rs", sources) || !roots.has(data.root) || !Array.isArray(data.items)) {
      failures.set("Cargo.toml", "missing authentication library for approved consumer");
      continue;
    }
    for (const item of data.items) {
      if (name === "http" && record(item) && item.source === "src/ports/http_headers.rs" &&
          item.declaration === "pub struct AuthnHttpHeader {}") continue;
      const check = resolve(item, data.root, data.root, sources, authored, indices);
      if (!check || check.site.unsafe || check.site.projected) {
        failures.set(data.root, "authentication adapter changed from the approved public signature");
        continue;
      }
      const key = check.source + ":" + check.site.index;
      if (checks.has(key)) failures.set(data.root, "duplicate authentication adapter evidence");
      checks.set(key, { ...check, retired: true, schema: "" });
    }
  }
  if (reviewed?.length) {
    collectRegistry(collection);
    for (const entry of authnRuntimePorts(sources, authored, roots)) {
      const key = entry.source + ":" + entry.site.index;
      if (checks.has(key)) failures.set(entry.path, "duplicate authentication port evidence");
      const id = randomBytes(16).toString("hex");
      checks.set(key, { ...entry, id, start: 0, end: 0, actual: "", expected: "", active: false, mismatch: false });
    }
  }
}

/** @param {Collection} collection */
function collectRegistry({ sources, authored, roots, failures, indices, checks }) {
  const registry = registryConsumer(sources);
  const check = registry && roots.has(registry.root) &&
    resolve(registry.item, registry.root, registry.path, sources, authored, indices);
  if (!check || check.site.fn === undefined) {
    failures.set("Cargo.toml", "unverified registry decoder or caller");
  } else {
    const key = check.source + ":" + check.site.index;
    if (checks.has(key)) failures.set(check.path, "duplicate registry adapter evidence");
    checks.set(key, { ...check, retired: true, delegated: true, schema: "" });
  }
}

/** @param {unknown} item @param {string} root @param {string} path @param {Sources} sources
 * @param {ReadonlySet<string>} authored @param {Map<string,ReturnType<typeof declarationIndex>>} indices
 * @returns {Omit<Check, "schema"> | undefined} */
function resolve(item, root, path, sources, authored, indices) {
  if (!record(item) || Object.keys(item).length !== (item.scope === "module" ? 5 : 4)) return;
  const { source, guard, declaration, probe } = item;
  if (!tracked(source, ".rs", sources) || !authored.has(source) || !configuration(guard) ||
      typeof declaration !== "string" || typeof probe !== "string" ||
      declaration.length > 16384 || probe.length > 32768) return;
  const text = sources.readText(source);
  if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return;
  const index = indices.get(source) ?? declarationIndex(text);
  indices.set(source, index);
  const site = matchingSite(index, declaration);
  if (!site || !consumerProbe(probe, site)) return;
  if (site.projected && (!sources.pinProject?.(source) || !projectionImport(text))) return;
  const id = randomBytes(16).toString("hex");
  const scope = item.scope === "module" ? source : root;
  return { source, root, path, site, guard, declaration, probe, scope, id, start: 0, end: 0,
    actual: "", expected: "", active: false, mismatch: false };
}

// Rustc reports an unknown lint only on active items. Use the exact primary
// spans of two checker-inserted attributes to establish equal availability,
// including enclosing modules and impl blocks. No marker is shipped.
const marker = "#[allow(release_readiness_native_item)] ";

// A successful call alone could resolve to a same-named declaration in
// another module. Require rustc to identify the exact declaration used
// inside the generated verifier, even through aliases and re-exports.
/** @param {string} id */
function tag(id) {
  return '#[deprecated(note="native_' + id + '")] ' + marker;
}

/** @param {Sources} sources @param {Check[]} checks */
function overlay(sources, checks) {
  /** @type {Map<string,Edit[]>} */
  const edits = new Map();
  /** @param {string} path @param {Edit} edit */
  function add(path, edit) {
    const list = edits.get(path) ?? [];
    list.push(edit);
    edits.set(path, list);
  }
  const issuer = issuerProviderGuard(sources);
  for (const check of checks) {
    add(check.source, { offset: check.site.offset, text: tag(check.id), mark: key => { check.actual = key; } });
    // Observe the expected gate outside every module even when a private
    // associated type requires the consumer to live in its owning module.
    const gate = "\n" + check.guard + "\n";
    add(check.root, { offset: sources.readText(check.root).length,
      text: gate + marker + "const _: () = ();\n", mark: key => { check.expected = key; } });
    const allow = check.site.unsafe ? "#[allow(unsafe_code)] " : "";
    const prefix = gate + issuerProbeGuard(check.scope, issuer) + allow + "const _: () = {\n";
    const text = prefix + check.probe + "\n};\n";
    add(check.scope, { offset: sources.readText(check.scope).length, text, mark(_key, offset) {
      check.start = offset + Buffer.byteLength(prefix + check.probe.slice(0, check.probe.indexOf("fn verify")));
      check.end = offset + Buffer.byteLength(prefix + check.probe);
    } });
  }
  /** @type {Map<string,string>} */
  const staged = new Map();
  /** @type {Map<string,number[]>} */
  const offsets = new Map();
  for (const [path, list] of edits) {
    const original = sources.readText(path);
    let cursor = 0;
    let bytes = 0;
    const parts = [];
    const positions = [];
    for (const edit of list.sort((a, b) => a.offset - b.offset)) {
      const part = original.slice(cursor, edit.offset);
      bytes += Buffer.byteLength(part);
      const before = edit.text.slice(0, edit.text.indexOf(marker));
      edit.mark(path + ":" + (bytes + Buffer.byteLength(before) + "#[allow(".length), bytes);
      if (edit.text.startsWith("#[deprecated")) positions.push(edit.offset);
      parts.push(part, edit.text);
      cursor = edit.offset;
      bytes += Buffer.byteLength(edit.text);
    }
    staged.set(path, parts.join("") + original.slice(cursor));
    offsets.set(path, positions);
  }
  return {
    /** @param {string} path */
    changed: path => staged.has(path),
    /** @param {string} path */
    readText: path => staged.get(path) ?? sources.readText(path),
    /** @param {string} path */
    shifts: path => offsets.get(path) ?? [],
    width: tag("0".repeat(32)).length,
  };
}

/** @param {unknown} span @returns {span is {file_name:string, byte_start:number, byte_end:number}} */
function primarySpan(span) {
  return record(span) && span.is_primary === true && typeof span.file_name === "string" &&
    typeof span.byte_start === "number" && typeof span.byte_end === "number";
}

/** @param {string} output @param {ReadonlyMap<string,Check>} ids */
function activeMarkers(output, ids) {
  const active = new Set();
  for (const line of output.split("\n")) {
    if (!line.includes("unknown_lints") && !line.includes("native_")) continue;
    /** @type {unknown} */
    const message = JSON.parse(line);
    if (!record(message) || !record(message.code) || message.level !== "warning" ||
        typeof message.message !== "string" || !Array.isArray(message.spans)) continue;
    const id = /: native_([0-9a-f]{32})$/u.exec(message.message)?.[1];
    const check = id && ids.get(id);
    for (const span of message.spans) {
      if (!primarySpan(span)) continue;
      const file = posix.normalize(span.file_name);
      if (message.code.code === "unknown_lints") active.add(file + ":" + span.byte_start);
      if (message.code.code === "deprecated" && check && file === check.scope &&
          span.byte_start >= check.start && span.byte_end <= check.end) active.add(check.id);
    }
  }
  return active;
}

/** @param {Check} check @param {Sites} internal @param {ReadonlyMap<string,unknown>} unknown */
function unresolvedCheck(check, internal, unknown) {
  const { source, root, host } = check;
  return check.mismatch || !check.active || !internal.has(source) || unknown.has(source) || unknown.has(root) ||
    host && (!internal.has(host) || unknown.has(host));
}

/** @param {Sources} sources @param {ReadonlySet<string>} authored @param {ReadonlyMap<string,unknown>} roots */
export function nativeEvidence(sources, authored, roots) {
  /** @type {Map<string,string>} */
  const failures = new Map();
  const checks = collect(sources, authored, roots, failures);
  const snapshot = overlay(sources, checks);
  const ids = new Map(checks.map(check => [check.id, check]));
  return {
    snapshot,
    /** @param {string} root */
    flags: root => checks.some(check => check.root === root) ? ["--force-warn=unknown-lints", "--force-warn=deprecated"] : [],
    /** @param {string} root */
    required: root => sources.reviewRoots?.has(root) || checks.some(check => check.root === root),
    /** @param {ReadonlyMap<string,string>} files @param {string} output */
    observe(files, output) {
      if (!checks.length) return;
      const active = activeMarkers(output, ids);
      for (const check of checks) {
        if (!files.has(check.root)) continue;
        const present = active.has(check.actual);
        check.mismatch ||= !!check.status && !present;
        check.mismatch ||= !files.has(check.source) || present !== active.has(check.expected);
        check.mismatch ||= present !== active.has(check.id);
        check.active ||= present;
      }
    },
    /** @param {Sites} internal @param {ReadonlyMap<string,unknown>} unknown */
    finish(internal, unknown, stagedStatus = false) {
      /** @type {Map<string,readonly number[]>} */
      const borrowedStatus = new Map();
      /** @type {Sites} */
      const bindings = new Map();
      /** @type {Map<string,number>} */
      const delegates = new Map();
      /** @type {Map<string,Check>} */
      const handles = new Map();
      /** @type {Map<string,Check>} */
      const aliases = new Map();
      /** @type {Map<string,{roots:Set<string>,types:Set<string>}>} */
      const schemas = new Map();
      for (const check of checks) {
        const { source, site, root, path } = check;
        if (unresolvedCheck(check, internal, unknown)) {
          failures.set(path, "native API or its consumer probe lacks matching compiler evidence across supported configurations");
          continue;
        }
        // A verified borrow is neither a generated API nor a serializer.
        // Never place its private owner into the general binding inventory.
        if (check.status) {
          borrowedStatus.set(source, check.status);
          continue;
        }
        const sites = bindings.get(source) ?? new Set();
        sites.add(site.index);
        if (site.fn !== undefined) sites.add(site.fn);
        bindings.set(source, sites);
        if (check.aliasTarget && check.retired && site.kind === "type") aliases.set(source + ":" + (site.index + 1), check);
        if (check.delegated && site.fn !== undefined) delegates.set(source, site.fn);
        // Historical signatures prove Rust availability only. They cannot
        // authorize wire ownership, selectors, or serializer implementations.
        if (check.retired) continue;
        const schema = schemas.get(check.schema) ?? { roots: new Set(), types: new Set() };
        schema.roots.add(root);
        schemas.set(check.schema, schema);
        if (site.kind !== "struct" || site.unit || site.projected) continue;
        handles.set(source + ":" + site.index, check);
        schema.types.add(nameKey(site.name));
      }
      const selectors = nativeSelectors(sources, checks.filter(check => !check.retired));
      // A name alone cannot link a handle to a selector in another API.
      // Both inventories must have passed the compiler checks.
      /** @param {string} source @param {number} index @param {import("./protobuf-lex.mjs").Tokens} tokens
       * @param {readonly import("./protobuf-ownership.mjs").Owner[] | undefined} names */
      function separateHandle(source, index, tokens, names) {
        if (failures.size || !names?.length || !names[0]) return false;
        if (tokens[index]?.value === "type") {
          const alias = aliases.get(source + ":" + index);
          return !!alias && sameMessageAlias(alias, tokens, index, names, sources, recheckedProjection(sources.generatorInputs));
        }
        const handle = handles.get(source + ":" + (index - 1));
        if (handle && selectors.markers(handle, names)) return true;
        if (names.length !== 1) return false;
        const catalog = schemas.get(names[0].path);
        return !!handle && catalog?.roots.size === 1 && !catalog.roots.has(handle.root) &&
          schemas.get(handle.schema)?.roots.size === 1 && distinctEnumState(tokens, index, names[0], catalog.types);
      }
      /** @param {string} source @param {number} index @param {readonly import("./protobuf-ownership.mjs").Owner[]} owners */
      function accessorView(source, index, owners) {
        const handle = handles.get(source + ":" + (index - 1));
        return !failures.size && !!handle && selectors.view(handle, owners);
      }
      /** @param {string} source @param {number} index @param {import("./protobuf-lex.mjs").Tokens} tokens
       * @param {ReadonlyMap<string,unknown>} names */
      function unownedAlias(source, index, tokens, names) {
        const alias = aliases.get(source + ":" + index);
        return !failures.size && !!alias && unownedMessageAlias(alias, tokens, index, names, sources,
          recheckedProjection(sources.generatorInputs));
      }
      /** @param {string} path @param {number} index @param {import("./protobuf-lex.mjs").Tokens} tokens */
      function cleanupOwner(path, index, tokens) {
        return !failures.size && ownsGeneratedOperation(sources, path, tokens, index, bindings.get(path),
          recheckedProjection(sources.generatorInputs));
      }
      return { bindings, delegates, failures, separateHandle, unownedAlias, accessorView, cleanupOwner, borrowedStatus: verifiedBorrows(stagedStatus, borrowedStatus) };
    },
  };
}

// Index direct, repeated enum selections on FileOptions. A message option,
// nested enum or aggregate literal cannot establish a file-level selector.
/** @param {import("./protobuf-lex.mjs").Tokens} tokens
 * @returns {ReadonlyMap<number,readonly string[] | undefined>} */
export function fileSelectors(tokens) {
  if (!tokens.some(t => t.value === "FileOptions")) return new Map();
  /** @type {Map<string,string[]>} */
  const options = new Map();
  /** @type {Map<string,string>} */
  const extensions = new Map();
  /** @type {Map<number,string>} */
  const enums = new Map();
  const words = tokens.map(token => token.value);
  let depth = 0, extension = false;
  for (const [i, word] of words.entries()) {
    if (!depth && word === "enum") enums.set(i, words[i + 1] ?? "");
    if (!depth && word === "option" && words[i + 1] === "(" && words[i + 3] === ")" &&
        words[i + 4] === "=" && words[i + 6] === ";") {
      const key = words[i + 2] ?? "";
      const entry = options.get(key) ?? [];
      entry.push(words[i + 5] ?? "");
      options.set(key, entry);
    }
    if (word === "{") {
      if (!depth) extension = words.slice(i - 6, i).join(" ") === "extend google . protobuf . FileOptions";
      depth++;
    }
    if (word === "}") depth--;
    if (extension && depth === 1 && word === "repeated" && words[i + 3] === "=" && words[i + 5] === ";") {
      const type = words[i + 1] ?? "";
      extensions.set(type, extensions.has(type) ? "" : words[i + 2] ?? "");
    }
  }
  return new Map([...enums].map(([index, type]) => [index, options.get(extensions.get(type) ?? "")]));
}

// A repeated enum file option is evidence of a selector only when each
// selected variant names an opaque handle bound to that very schema.
/** @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} i
 * @param {import("./protobuf-ownership.mjs").Owner} owner @param {ReadonlySet<string>} types */
function distinctEnumState(tokens, i, owner, types) {
  const name = tokens[i + 1]?.value;
  if (!name || CONTRACT_SUFFIX.test(name) || tokens[i + 2]?.value !== "{" ||
      owner.kind !== "enum" || !owner.selections?.length) return false;
  const outstanding = new Set(types);
  for (const selection of owner.selections) {
    const key = nameKey(selection);
    if (!owner.fields.has(key) || !key.startsWith(owner.name) || !outstanding.delete(key.slice(owner.name.length))) return false;
  }
  return !outstanding.size && disjointFields(tokens, i, owner);
}

// Opaque storage must be composite and independent of the selector's variants.
/** @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} i
 * @param {import("./protobuf-ownership.mjs").Owner} owner */
function disjointFields(tokens, i, owner) {
  const fields = new Set();
  for (let j = i + 3; j < tokens.length; j += 4) {
    const field = tokens[j]?.value, type = tokens[j + 2]?.value;
    if (!field || !type || tokens[j + 1]?.value !== ":" || !/^[A-Z]\w*$/u.test(type) || type === "String") return false;
    for (const key of [nameKey(field), nameKey(type)]) {
      if (key === owner.name || owner.fields.has(key) || owner.fields.has(owner.name + key)) return false;
    }
    fields.add(nameKey(field));
    if (tokens[j + 3]?.value === "}") return fields.size > 1;
    if (tokens[j + 3]?.value !== ",") return false;
    if (tokens[j + 4]?.value === "}") return fields.size > 1;
  }
  return false;
}

// A direct alias introduces no fields. The exact schema declaration and the
// compiler-checked public name must coincide, even under package collisions.
/** @param {Pick<Check,"site"|"source"|"declaration"|"messageAlias">} alias
 * @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} index
 * @param {readonly import("./protobuf-ownership.mjs").Owner[]} names
 * @param {Pick<Sources,"readText"|"trackedFiles">} sources
 * @param {import("./regeneration-inventory.mjs").Receipt | undefined} receipt */
export function sameMessageAlias(alias, tokens, index, names, sources, receipt) {
  const { site, declaration, source } = alias;
  const owner = names[0];
  const schema = "crates/proto/proto/reallyme/identity/v1/identity.proto";
  const digest = "6dde6904ac599ef5b9e24d6ce6e36c1dae03467d96cb376283a6ed48b4a1ba03";
  const output = "crates/proto/src/generated/buffa/reallyme.identity.v1.identity.rs";
  // Bind the schema and message implementation to the same clean rebuild.
  if (receipt?.inputs[schema] !== digest ||
      receipt.outputs[output] !== "b2f4db7df4f33409bf489c88b346b1876d582a27321eade08e90b241c0504013") return false;
  if (!alias.messageAlias || site.kind !== "type" || site.index + 1 !== index ||
      names.length !== 1 || owner?.path !== schema || owner.kind !== "message" ||
      owner.name !== nameKey(site.name) || !sources.trackedFiles.has(schema)) return false;
  if (tokens[index - 1]?.offset !== site.offset || tokens[index - 1]?.value !== "pub" ||
      tokens[index]?.value !== "type" || tokens[index + 1]?.value !== site.name ||
      declaration !== "pub type " + site.name + " = pb::" + site.name + ";" ||
      sources.readText(source).slice(site.offset, site.offset + declaration.length) !== declaration) return false;
  const text = sources.readText(schema);
  return createHash("sha256").update(text).digest("hex") === digest &&
    text.split("\n")[owner.line - 1] === "message " + site.name + " {";
}

/** @param {boolean} staged @param {Map<string,readonly number[]>} sites */
function verifiedBorrows(staged, sites) {
  return staged ? sites : new Map();
}
