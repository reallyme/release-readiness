// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { resolveRustdocReexports } from "./rustdoc-api.mjs";
import { checkedDescriptorSet } from "./descriptor-set.mjs";
export { compileProtoDescriptorSet } from "./descriptor-set.mjs";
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

export function extractProtoDescriptorContract(input) {
  const descriptorSet = checkedDescriptorSet(input);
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

export { extractRustdocPublicApi } from "./rustdoc-api.mjs";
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

// A verified dependency is still a public platform decision. Bind its
// approval to the package, version and original name, including aliases.
function platformIdentity(lang, symbol) {
  const identity = [lang, symbol.file, symbol.kind, symbol.name];
  if (symbol.externalPackage) {
    identity.push(symbol.externalPackage, symbol.externalVersion, symbol.originalName);
  }
  return identity.join("#");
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
    // Neither a generated barrel nor a platform waiver proves the origin
    // of a declaration in an external dependency.
    if (sym.unresolvedExternal === true) {
      report("EVIDENCE-002", {
        file: sym.file, line: sym.line, symbol: sym.name,
        classification: "insufficient-verification-evidence",
        rootCause: "unresolved-external-export",
        message: `${lang} re-export ${sym.name} requires verified dependency declarations`,
      });
      return;
    }
    if (!sym.externalPackage && sym.file && generatedFiles.has(sym.file) &&
        (!sym.originalName || sym.originalName === sym.name)) return;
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
    if (sym.file && approvedPlatformSymbols.has(platformIdentity(lang, sym))) return;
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

  const rustOrigins = resolveRustdocReexports(rustApis);
  for (const [lang, apis] of [
    ["Rust", rustApis],
    ["TypeScript", typescriptApis],
    ["Swift", swiftApis],
    ["Kotlin", kotlinApis],
  ]) {
    for (const api of apis) {
      for (const sym of api.symbols) {
        const originalName = rustOrigins.get(sym);
        if (!originalName) {
          checkSymbol(lang, sym);
        } else if (originalName !== sym.name) {
          // The defining inventory is checked separately. A different
          // exported name introduces a public alias of its own.
          checkSymbol(lang, { ...sym, originalName, unresolvedExternal: false });
        }
      }
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}
