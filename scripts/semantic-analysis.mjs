// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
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
  if (prefix.split(".").length > 100 || !msg?.name || (msg.field !== undefined && !Array.isArray(msg.field))) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_DESCRIPTOR_SET, "invalid or deeply nested descriptor");
  }
  const qualified = prefix ? `${prefix}.${msg.name}` : msg.name;
  const fullName = pkg ? `${pkg}.${qualified}` : qualified;
  const fields = msg.field ?? [];
  if (state.messages.has(fullName) || fields.some(field => typeof field?.name !== "string")) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_DESCRIPTOR_SET, "duplicate message or invalid field");
  }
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
  if (!isPlainObject(descriptorSet) || !Array.isArray(descriptorSet.file) || !descriptorSet.file.length) {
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
    if (!isPlainObject(file) || typeof file.name !== "string" || !file.name.endsWith(".proto")) {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_DESCRIPTOR_SET, "invalid file descriptor");
    }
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
      crateName: item.crate_id === undefined || item.crate_id === (rootItem.crate_id ?? 0)
        ? crateName : rustdocJson.external_crates?.[String(item.crate_id)]?.name ?? null,
      name: exportedName,
      kind,
      originalName: item.name,
      file: item.span?.filename ?? null,
      line: item.span?.begin?.[0] ?? null,
      reexport: isReexport,
      fields: kind === "struct" ? resolveRustStructFields(rustdocJson, item.inner) : [],
    });
  };

  visitRustExports(rustdocJson, rootItem, crateName, symbols, pushItem);
  return { crateName, symbols };
}

function visitRustBinding({ binding, rustdocJson, item, symbols, invalid, work }) {
  if (binding.id == null) invalid();
  const target = rustdocJson.index[String(binding.id)];
  if (target) {
    work.push({ id: binding.id, exported: true, alias: binding.is_glob ? undefined : binding.name });
  } else {
    const path = rustdocJson.paths?.[String(binding.id)];
    if (!path || binding.is_glob || !binding.name) invalid();
    symbols.push({ name: binding.name, kind: path.kind, reexport: true, file: item.span?.filename ?? null });
  }
}

function visitRustExports(rustdocJson, rootItem, crateName, symbols, pushItem) {
  // Rustdoc indexes public declarations in private modules as well as
  // dependency items. Visibility alone does not imply crate reachability.
  const visited = new Set();
  const invalid = () => {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "invalid or unresolved rustdoc export graph");
  };
  if (!Array.isArray(rootItem?.inner?.module?.items) || !crateName) invalid();
  const work = [{ id: rustdocJson.root, exported: true }];
  while (work.length) {
    const { id, exported, alias } = work.pop();
    const item = rustdocJson.index[String(id)];
    if (!isPlainObject(item?.inner)) invalid();
    if (!exported && item.visibility !== "public") continue;
    const key = String(id) + ":" + (alias ?? "");
    if (visited.has(key)) continue;
    visited.add(key);
    const binding = item.inner.use ?? item.inner.import;
    if (binding) {
      visitRustBinding({ binding, rustdocJson, item, symbols, invalid, work });
    } else if (item.inner.module) {
      if (!Array.isArray(item.inner.module.items)) invalid();
      for (const child of item.inner.module.items) work.push({ id: child, exported: false });
    } else {
      if (RUST_PUBLIC_KINDS.has(Object.keys(item.inner)[0]) && !item.name) invalid();
      pushItem(id, item, alias || item.name, exported);
      for (const implId of item.inner.struct?.impls ?? item.inner.enum?.impls ?? []) {
        const impl = rustdocJson.index[String(implId)]?.inner?.impl;
        if (impl && !impl.trait) {
          if (!Array.isArray(impl.items)) invalid();
          for (const method of impl.items) work.push({ id: method, exported: false });
        }
      }
    }
  }
}

export { extractTypeScriptPublishedApi } from "./typescript-api.mjs";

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
    const classMatch = /^public\s+(?:(?:final|abstract|sealed|open|data|value|annotation|static)\s+)*(class|interface|object|enum\s+class)\s+([^\s{:]+)/u.exec(line);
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
    const memberMatch = /^public\s+(?:(?:static|final|abstract|synthetic|suspend|open|bridge)\s+)*(?:fun|val|var|field)\s+([^\s(]+)/u.exec(line);
    if (memberMatch !== null && currentClass !== null) {
      symbols.push({
        name: memberMatch[1],
        qualifiedName: `${currentClass}.${memberMatch[1]}`,
        kind: "member",
        file: filePath,
        line: idx + 1,
      });
    } else if (/^(?:public|protected)\s/u.test(line)) {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "unsupported Kotlin API declaration");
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
  const inventories = [...rustApis, ...typescriptApis, ...swiftApis, ...kotlinApis];
  if (inventories.length === 0 || inventories.some(api => !Array.isArray(api?.symbols) || !api.symbols.length)) {
    report("EVIDENCE-002", { classification: "insufficient-verification-evidence",
      message: "semantic verification requires non-empty compiler inventories" });
  }
  const protoShortNames = new Map();
  for (const msg of protoContract.messages.values()) protoShortNames.set(normalizeSymbolKey(msg.name), msg.file);
  for (const en of protoContract.enums.values()) protoShortNames.set(normalizeSymbolKey(en.name), en.file);

  const checkSymbol = (lang, sym) => {
    if (!sym.name) {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "missing public symbol identity");
    }
    if (sym.file && generatedFiles.has(sym.file) && (!sym.originalName || sym.originalName === sym.name)) return;
    // A short name may occur in several packages or languages. Native
    // approvals belong only to the verified definition, never an alias.
    if (lang === "Rust" && sym.kind === "struct" && sym.name === sym.originalName && sym.crateName &&
        approvedPrimitives.has([sym.crateName, sym.file, sym.name].join("#"))) return;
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
    if (sym.file && approvedPlatformSymbols.has([lang, sym.file, sym.kind, sym.name].join("#"))) return;
    {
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
