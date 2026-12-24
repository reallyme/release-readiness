// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { consumerProbe, declarationIndex, matchingSite, projectionImport } from "./rust-native-declarations.mjs";

/** @typedef {import("./rust-targets.mjs").Sources & {pinProject?:(file:string)=>boolean}} Sources
 * @typedef {Readonly<Record<string,unknown>>} RecordValue
 * @typedef {Map<string,Set<number>>} Sites
 * @typedef {import("./rust-native-declarations.mjs").Site} Site
 * @typedef {{source:string, root:string, path:string, site:Site, guard:string, probe:string, scope:string,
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
      checks.set(key, check);
    }
  }
  return [...checks.values()];
}

/** @param {unknown} item @param {string} root @param {string} path @param {Sources} sources
 * @param {ReadonlySet<string>} authored @param {Map<string,ReturnType<typeof declarationIndex>>} indices
 * @returns {Check | undefined} */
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
  return { source, root, path, site, guard, probe, scope, id, start: 0, end: 0,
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
  for (const check of checks) {
    add(check.source, { offset: check.site.offset, text: tag(check.id), mark: key => { check.actual = key; } });
    // Observe the expected gate outside every module even when a private
    // associated type requires the consumer to live in its owning module.
    const gate = "\n" + check.guard + "\n";
    add(check.root, { offset: sources.readText(check.root).length,
      text: gate + marker + "const _: () = ();\n", mark: key => { check.expected = key; } });
    const allow = check.site.unsafe ? "#[allow(unsafe_code)] " : "";
    const prefix = gate + allow + "const _: () = {\n";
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
    required: root => checks.some(check => check.root === root),
    /** @param {ReadonlyMap<string,string>} files @param {string} output */
    observe(files, output) {
      if (!checks.length) return;
      const active = activeMarkers(output, ids);
      for (const check of checks) {
        if (!files.has(check.root)) continue;
        const present = active.has(check.actual);
        check.mismatch ||= !files.has(check.source) || present !== active.has(check.expected);
        check.mismatch ||= present !== active.has(check.id);
        check.active ||= present;
      }
    },
    /** @param {Sites} internal @param {ReadonlyMap<string,unknown>} unknown */
    finish(internal, unknown) {
      /** @type {Sites} */
      const bindings = new Map();
      for (const check of checks) {
        const { source, site, root, path } = check;
        if (check.mismatch || !check.active || !internal.has(source) || unknown.has(source) || unknown.has(root)) {
          failures.set(path, "native API or its consumer probe lacks matching compiler evidence across supported configurations");
          continue;
        }
        const sites = bindings.get(source) ?? new Set();
        sites.add(site.index);
        if (site.fn !== undefined) sites.add(site.fn);
        bindings.set(source, sites);
      }
      return { bindings, failures };
    },
  };
}
