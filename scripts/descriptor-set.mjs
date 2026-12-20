// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";
import { isSafeRepoPath } from "./isolated-regeneration.mjs";

/** @typedef {import("@bufbuild/protobuf/wkt").FileDescriptorSet} DescriptorSet
 * @typedef {import("@bufbuild/protobuf/wkt").DescriptorProto} MessageDescriptor
 * @typedef {import("@bufbuild/protobuf/wkt").EnumDescriptorProto} EnumDescriptor
 */

const MAX_DESCRIPTOR_BYTES = 32 * 1024 * 1024;
const MAX_JSON_DEPTH = 256;
const MAX_FIELD_NUMBER = 536_870_911;

/** @returns {never} */
function invalid() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_DESCRIPTOR_SET, "invalid or incomplete protobuf descriptor set");
}

// Loading compiler tooling lazily keeps the ordinary source CLI usable in a
// clean consumer install. The schema and its runtime must come from one pin.
/** @returns {{ runtime: typeof import("@bufbuild/protobuf"), wkt: typeof import("@bufbuild/protobuf/wkt") }} */
function compiler() {
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("@bufbuild/protobuf");
    /** @type {unknown} */
    const manifest = require(join(dirname(entry), "../../package.json"));
    if (manifest && typeof manifest === "object" && "version" in manifest && manifest.version === "2.17.0") {
      return { runtime: require("@bufbuild/protobuf"), wkt: require("@bufbuild/protobuf/wkt") };
    }
  } catch {
    // Paths, environment details and module loader errors are not diagnostics.
  }
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "the pinned protobuf runtime is required");
}

/** @param {unknown} input
 * @returns {input is import("@bufbuild/protobuf").JsonValue}
 */
function jsonValue(input) {
  const seen = new Set();
  const work = [{ value: input, depth: 0 }];
  while (work.length) {
    const next = work.pop();
    if (!next || next.depth > MAX_JSON_DEPTH) return false;
    const { value, depth } = next;
    if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) continue;
    if (typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    if (!Array.isArray(value) && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return false;
    for (const child of Object.values(value)) work.push({ value: child, depth: depth + 1 });
  }
  return true;
}

/** @param {Set<string>} symbols @param {string} prefix @param {string} name */
function declare(symbols, prefix, name) {
  const id = prefix ? prefix + "." + name : name;
  if (!name || symbols.has(id)) invalid();
  symbols.add(id);
  return id;
}

/** @param {ReadonlyArray<EnumDescriptor>} enums @param {string} prefix @param {Set<string>} symbols */
function validateEnums(enums, prefix, symbols) {
  for (const item of enums) {
    declare(symbols, prefix, item.name);
    if (!item.value.length) invalid();
    // Numeric aliases are legal. Their names still share the enclosing scope.
    for (const value of item.value) declare(symbols, prefix, value.name);
  }
}

/** @param {MessageDescriptor} message @param {string} prefix @param {Set<string>} symbols */
function validateMessage(message, prefix, symbols) {
  const id = declare(symbols, prefix, message.name);
  const numbers = new Set();
  for (const oneof of message.oneofDecl) declare(symbols, id, oneof.name);
  for (const field of message.field) {
    declare(symbols, id, field.name);
    if (field.number < 1 || field.number > MAX_FIELD_NUMBER || numbers.has(field.number) ||
        (field.number >= 19_000 && field.number <= 19_999)) invalid();
    numbers.add(field.number);
    if (Object.hasOwn(field, "oneofIndex") && !message.oneofDecl[field.oneofIndex]) invalid();
  }
  validateEnums(message.enumType, id, symbols);
  for (const child of message.nestedType) validateMessage(child, id, symbols);
}

/** @param {DescriptorSet} set */
function validateDeclarations(set) {
  if (!set.file.length) invalid();
  const files = new Set();
  const symbols = new Set();
  for (const file of set.file) {
    if (!isSafeRepoPath(file.name) || !file.name.endsWith(".proto") || files.has(file.name)) invalid();
    if (file.dependency.some(dep => !files.has(dep))) invalid();
    files.add(file.name);
    for (const message of file.messageType) validateMessage(message, file.package, symbols);
    validateEnums(file.enumType, file.package, symbols);
    for (const service of file.service) {
      const id = declare(symbols, file.package, service.name);
      for (const method of service.method) declare(symbols, id, method.name);
    }
  }
}

// FileDescriptorSet is itself an external contract. Decode with the generated
// google.protobuf schema, then link imports, fields, services and extensions.
// Custom options are only available after loading the extension definitions.
// The first pass builds that registry. Only the strict second pass is consumed.
/** @param {unknown} input @returns {import("@bufbuild/protobuf/wkt").FileDescriptorSetJson} */
export function checkedDescriptorSet(input) {
  const { runtime, wkt } = compiler();
  const schema = wkt.FileDescriptorSetSchema;
  try {
    if (input instanceof Uint8Array) {
      if (input.byteLength > MAX_DESCRIPTOR_BYTES) invalid();
      const set = runtime.fromBinary(schema, input);
      validateDeclarations(set);
      return runtime.toJson(schema, set, { registry: runtime.createFileRegistry(set), enumAsInteger: false });
    }
    if (typeof input === "string" && Buffer.byteLength(input) > MAX_DESCRIPTOR_BYTES) invalid();
    if (!jsonValue(input)) invalid();
    const initial = typeof input === "string"
      ? runtime.fromJsonString(schema, input, { ignoreUnknownFields: true })
      : runtime.fromJson(schema, input, { ignoreUnknownFields: true });
    validateDeclarations(initial);
    const registry = runtime.createFileRegistry(initial);
    const strict = typeof input === "string"
      ? runtime.fromJsonString(schema, input, { registry })
      : runtime.fromJson(schema, input, { registry });
    return runtime.toJson(schema, strict, { registry, enumAsInteger: false });
  } catch {
    return invalid();
  }
}

/** @param {string} cwd @param {string} target */
function localTarget(cwd, target) {
  if (typeof target !== "string") return false;
  const path = target.replace(/^\.\//u, "").replace(/\/$/u, "");
  if (path !== "." && (!isSafeRepoPath(path) || /^-|[#?]/u.test(path))) return false;
  try {
    const root = realpathSync(cwd);
    const local = relative(root, realpathSync(resolve(root, target)));
    return !isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep);
  } catch {
    return false;
  }
}

/** @param {{cwd: string, target?: string}} input */
export function compileProtoDescriptorSet({ cwd, target = "." }) {
  if (!localTarget(cwd, target)) return { ok: false, error: "expected a local protobuf source within the repository" };
  const result = spawnSync(
    "buf", ["build", target, "--as-file-descriptor-set", "-o", "-#format=binpb"],
    { cwd, maxBuffer: MAX_DESCRIPTOR_BYTES, timeout: 60_000 },
  );
  if (result.error || result.status !== 0) return { ok: false, error: "buf build failed" };
  try {
    return { ok: true, descriptorSet: checkedDescriptorSet(result.stdout) };
  } catch (error) {
    return { ok: false, error: error instanceof PolicyError ? error.message : "invalid compiler output" };
  }
}
