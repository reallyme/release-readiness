// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import { scrubJavaScriptCommentsAndStrings } from "./core-scrub.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const normalizeSymbolKey = (name) => name.replaceAll("_", "").toLowerCase();

function collectFieldPrimitiveAnnotation(field, fullName, fileName, out) {
  const options = field.options;
  if (!isPlainObject(options)) return;
  const fixedLength = options.fixedLength ?? options["[reallyme.fixed_length]"] ?? options.reallymeFixedLength;
  const nativePrimitive = options.nativePrimitive ?? options["[reallyme.native_primitive]"] ?? options.reallymeNativePrimitive;
  if (fixedLength !== undefined || nativePrimitive !== undefined) {
    out.push({
      file: fileName,
      message: fullName,
      field: field.name,
      fixedLength: fixedLength ?? null,
      nativePrimitive: nativePrimitive ?? null,
    });
  }
}

function visitDescriptorMessage(msg, pkg, fileName, state, prefix = "") {
  const qualified = prefix ? `${prefix}.${msg.name}` : msg.name;
  const fullName = pkg ? `${pkg}.${qualified}` : qualified;
  const fields = Array.isArray(msg.field) ? msg.field : [];
  const fieldNames = fields.map((field) => normalizeSymbolKey(field.name)).sort();
  state.messages.set(fullName, {
    name: msg.name,
    qualified,
    fullName,
    file: fileName,
    oneofs: (msg.oneofDecl ?? []).map((entry) => entry.name).filter((n) => typeof n === "string"),
    fields: fields.map((field) => ({
      name: field.name,
      number: field.number,
      type: field.type,
      typeName: field.typeName ?? null,
      label: field.label ?? null,
      oneofIndex: field.oneofIndex ?? null,
      options: field.options ?? null,
    })),
  });
  if (fieldNames.length > 1) {
    state.fieldShapes.set(fieldNames.join(","), { fullName, file: fileName });
  }
  for (const field of fields) {
    collectFieldPrimitiveAnnotation(field, fullName, fileName, state.primitiveAnnotations);
  }
  for (const nested of msg.nestedType ?? []) {
    if (nested.options?.mapEntry === true) continue;
    visitDescriptorMessage(nested, pkg, fileName, state, qualified);
  }
  for (const nestedEnum of msg.enumType ?? []) {
    const enumFull = pkg ? `${pkg}.${qualified}.${nestedEnum.name}` : `${qualified}.${nestedEnum.name}`;
    state.enums.set(enumFull, {
      name: nestedEnum.name,
      fullName: enumFull,
      file: fileName,
      values: (nestedEnum.value ?? []).map((entry) => ({ name: entry.name, number: entry.number })),
    });
  }
}

// Parse a compiled Protobuf FileDescriptorSet (JSON format from `buf build --as-file-descriptor-set -o -#format=json`
// or `protoc`) into authoritative contract facts.
export function extractProtoDescriptorContract(descriptorSet) {
  if (!isPlainObject(descriptorSet) || !Array.isArray(descriptorSet.file)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_DESCRIPTOR_SET,
      "protobuf descriptor set must contain a file array",
    );
  }
  const state = {
    messages: new Map(),
    enums: new Map(),
    services: new Map(),
    operations: new Set(),
    fieldShapes: new Map(),
    primitiveAnnotations: [],
  };
  for (const file of descriptorSet.file) {
    if (!isPlainObject(file) || typeof file.name !== "string") continue;
    const pkg = typeof file.package === "string" ? file.package : "";
    for (const msg of file.messageType ?? []) visitDescriptorMessage(msg, pkg, file.name, state);
    for (const enumType of file.enumType ?? []) {
      const fullName = pkg ? `${pkg}.${enumType.name}` : enumType.name;
      state.enums.set(fullName, {
        name: enumType.name,
        fullName,
        file: file.name,
        values: (enumType.value ?? []).map((entry) => ({ name: entry.name, number: entry.number })),
      });
    }
    for (const service of file.service ?? []) {
      const fullName = pkg ? `${pkg}.${service.name}` : service.name;
      const methods = (service.method ?? []).map((method) => {
        state.operations.add(normalizeSymbolKey(method.name));
        return { name: method.name, inputType: method.inputType ?? null, outputType: method.outputType ?? null };
      });
      state.services.set(fullName, { name: service.name, fullName, file: file.name, methods });
    }
  }
  return state;
}

export function compileProtoDescriptorSet({ cwd, target = "." }) {
  const result = spawnSync(
    "buf",
    ["build", target, "--as-file-descriptor-set", "-o", "-#format=json"],
    { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
  );
  if (result.error || result.status !== 0) {
    return {
      ok: false,
      error: result.error?.message ?? (result.stderr || `buf build exited with ${result.status}`).trim(),
    };
  }
  try {
    return { ok: true, descriptorSet: JSON.parse(result.stdout) };
  } catch {
    return { ok: false, error: "buf build did not return valid FileDescriptorSet JSON" };
  }
}

const RUST_PUBLIC_KINDS = Object.freeze(new Set([
  "struct", "enum", "trait", "function", "type_alias", "constant", "union",
]));

function resolveRustStructFields(rustdocJson, inner) {
  const fields = [];
  if (!isPlainObject(inner.struct?.kind?.plain)) return fields;
  for (const fieldId of inner.struct.kind.plain.fields ?? []) {
    const fieldItem = rustdocJson.index[String(fieldId)];
    if (typeof fieldItem?.name === "string") fields.push(fieldItem.name);
  }
  return fields;
}

// Extract resolved public Rust API symbols from rustdoc JSON (`cargo rustdoc --output-format json`),
// including `pub use` re-exports that expose private submodule types at the crate root.
export function extractRustdocPublicApi(rustdocJson) {
  if (!isPlainObject(rustdocJson) || !isPlainObject(rustdocJson.index)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY,
      "rustdoc JSON must contain an index object",
    );
  }
  const symbols = [];
  const seenIds = new Set();
  const rootItem = rustdocJson.index[String(rustdocJson.root)];
  const crateName = typeof rootItem?.name === "string" ? rootItem.name : null;

  const pushItem = (id, item, exportedName = item.name, isReexport = false) => {
    if (!isPlainObject(item) || !isPlainObject(item.inner)) return;
    const [kind] = Object.keys(item.inner);
    if (!RUST_PUBLIC_KINDS.has(kind)) return;
    const key = `${id}:${exportedName}`;
    if (seenIds.has(key)) return;
    seenIds.add(key);
    symbols.push({
      crateName,
      name: exportedName,
      kind,
      file: item.span?.filename ?? null,
      line: item.span?.begin?.[0] ?? null,
      reexport: isReexport,
      fields: kind === "struct" ? resolveRustStructFields(rustdocJson, item.inner) : [],
    });
  };

  for (const [id, item] of Object.entries(rustdocJson.index)) {
    if (!isPlainObject(item) || item.visibility !== "public" || !isPlainObject(item.inner)) continue;
    const useItem = item.inner.use ?? item.inner.import;
    if (isPlainObject(useItem) && useItem.id !== undefined && useItem.id !== null) {
      const target = rustdocJson.index[String(useItem.id)];
      if (target !== undefined) {
        const aliasName = typeof useItem.name === "string" && useItem.name.length > 0 ? useItem.name : target.name;
        pushItem(String(useItem.id), target, aliasName, true);
      }
      continue;
    }
    pushItem(id, item, item.name, false);
  }
  return { crateName, symbols };
}

function collectTsExportEntrypoints(packageJson) {
  const entrypoints = new Set();
  if (typeof packageJson.types === "string") entrypoints.add(packageJson.types);
  if (typeof packageJson.typings === "string") entrypoints.add(packageJson.typings);
  const walk = (node) => {
    if (typeof node === "string") {
      if (node.endsWith(".d.ts") || node.endsWith(".ts")) entrypoints.add(node);
      return;
    }
    if (!isPlainObject(node)) return;
    if (typeof node.types === "string") entrypoints.add(node.types);
    for (const value of Object.values(node)) walk(value);
  };
  if (packageJson.exports !== undefined) walk(packageJson.exports);
  return [...entrypoints].sort();
}

// Extract resolved public TypeScript package exports from comment-scrubbed `.d.ts` / `.ts`
// entrypoints declared in package.json, including multiline re-export blocks.
export function extractTypeScriptPublishedApi({ packageJson, readText, packageDir = "." }) {
  if (!isPlainObject(packageJson)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY,
      "TypeScript packageJson must be an object",
    );
  }
  const entrypoints = collectTsExportEntrypoints(packageJson);
  const symbols = [];
  const declPattern =
    /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(interface|type|class|enum|function|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gmu;
  const reexportPattern = /\bexport\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/gu;

  for (const entry of entrypoints) {
    const resolved = posix.normalize(posix.join(packageDir, entry));
    let raw;
    try {
      raw = readText(resolved);
    } catch {
      continue;
    }
    const content = scrubJavaScriptCommentsAndStrings(raw, { preserveStrings: true });
    const lineOf = (offset) => content.slice(0, offset).split("\n").length;
    for (const match of content.matchAll(declPattern)) {
      symbols.push({ name: match[2], kind: match[1], file: resolved, line: lineOf(match.index), reexport: false });
    }
    for (const match of content.matchAll(reexportPattern)) {
      const line = lineOf(match.index);
      for (const rawItem of match[1].split(",")) {
        const trimmed = rawItem.trim();
        if (!trimmed) continue;
        const parts = trimmed.split(/\s+as\s+/u);
        const exportedName = (parts[1] ?? parts[0]).replace(/^type\s+/u, "").trim();
        symbols.push({ name: exportedName, kind: "reexport", file: resolved, line, reexport: true, from: match[2] });
      }
    }
  }
  return { packageName: packageJson.name ?? null, entrypoints, symbols };
}

export function extractSwiftSymbolGraphApi(symbolGraphJson) {
  if (!isPlainObject(symbolGraphJson) || !Array.isArray(symbolGraphJson.symbols)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY,
      "Swift symbol graph JSON must contain a symbols array",
    );
  }
  const moduleName = symbolGraphJson.module?.name ?? null;
  const symbols = [];
  for (const sym of symbolGraphJson.symbols) {
    if (!isPlainObject(sym) || !["public", "open"].includes(sym.accessLevel)) continue;
    symbols.push({
      moduleName,
      name: sym.names?.title ?? sym.pathComponents?.at(-1) ?? null,
      path: Array.isArray(sym.pathComponents) ? sym.pathComponents.join(".") : null,
      kind: sym.kind?.identifier ?? "unknown",
      file: sym.location?.uri ?? null,
      line: sym.location?.position?.line !== undefined ? sym.location.position.line + 1 : null,
    });
  }
  return { moduleName, symbols };
}

export function extractKotlinApiInventory(apiText, filePath = null) {
  const symbols = [];
  let currentClass = null;
  for (const [idx, rawLine] of apiText.split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//")) continue;
    const classMatch = /^public\s+(?:final\s+|abstract\s+|sealed\s+|open\s+|data\s+|value\s+)?(class|interface|object|enum\s+class)\s+([^\s{:]+)/u.exec(line);
    if (classMatch !== null) {
      currentClass = classMatch[2].replaceAll("/", ".");
      symbols.push({
        name: currentClass.split(".").at(-1),
        qualifiedName: currentClass,
        kind: classMatch[1],
        file: filePath,
        line: idx + 1,
      });
      continue;
    }
    if (line === "}") {
      currentClass = null;
      continue;
    }
    const memberMatch = /^public\s+(?:static\s+|final\s+|abstract\s+)?(?:fun|val|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/u.exec(line);
    if (memberMatch !== null && currentClass !== null) {
      symbols.push({
        name: memberMatch[1],
        qualifiedName: `${currentClass}.${memberMatch[1]}`,
        kind: "member",
        file: filePath,
        line: idx + 1,
      });
    }
  }
  return { symbols };
}

export function verifySemanticContracts({
  protoContract,
  rustApis = [],
  typescriptApis = [],
  swiftApis = [],
  kotlinApis = [],
  generatedFiles = new Set(),
  approvedPrimitives = new Set(),
  approvedPlatformSymbols = new Set(),
  collector = null,
}) {
  const diagnostics = [];
  const report = (rule, details) => {
    const entry = { rule, ...details };
    diagnostics.push(entry);
    collector?.add(entry);
  };
  const protoShortNames = new Map();
  for (const msg of protoContract.messages.values()) protoShortNames.set(normalizeSymbolKey(msg.name), msg.file);
  for (const en of protoContract.enums.values()) protoShortNames.set(normalizeSymbolKey(en.name), en.file);

  const checkSymbol = (lang, sym) => {
    if (!sym.name) return;
    if (sym.file !== null && generatedFiles.has(sym.file)) return;
    if (sym.reexport === true && typeof sym.from === "string" && /(?:^|\/)(?:gen|generated)\//u.test(sym.from)) return;
    if (approvedPrimitives.has(sym.name) || approvedPlatformSymbols.has(sym.name)) return;
    const key = normalizeSymbolKey(sym.name);
    const matchingProto = protoShortNames.get(key) ??
      protoShortNames.get(key.replace(/(?:dto|model|wire|record|data)$/u, ""));
    if (matchingProto !== undefined) {
      report("CONTRACT-001", {
        file: sym.file,
        line: sym.line,
        symbol: sym.name,
        authoritativeSource: matchingProto,
        rootCause: "parallel-public-representation",
        remediation: "eliminate-duplicate-contract",
        message: `${lang} public ${sym.kind} ${sym.name} duplicates protobuf contract defined in ${matchingProto}`,
      });
      return;
    }
    if (Array.isArray(sym.fields) && sym.fields.length > 1) {
      const shapeKey = sym.fields.map(normalizeSymbolKey).sort().join(",");
      const shapeOwner = protoContract.fieldShapes.get(shapeKey);
      if (shapeOwner !== undefined) {
        report("CONTRACT-001", {
          file: sym.file,
          line: sym.line,
          symbol: sym.name,
          authoritativeSource: shapeOwner.file,
          rootCause: "parallel-public-representation",
          remediation: "eliminate-duplicate-contract",
          message: `${lang} public ${sym.kind} ${sym.name} has identical field shape to ${shapeOwner.fullName} in ${shapeOwner.file}`,
        });
        return;
      }
    }
    if (!sym.reexport) {
      report("CONTRACT-002", {
        file: sym.file,
        line: sym.line,
        symbol: sym.name,
        rootCause: "undeclared-public-api",
        remediation: "generate-interface-from-proto",
        message: `${lang} public ${sym.kind} ${sym.name} is neither generated from protobuf nor an approved platform binding`,
      });
    }
  };

  for (const [lang, apis] of [
    ["Rust", rustApis],
    ["TypeScript", typescriptApis],
    ["Swift", swiftApis],
    ["Kotlin", kotlinApis],
  ]) {
    for (const api of apis) {
      for (const sym of api.symbols) checkSymbol(lang, sym);
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}
