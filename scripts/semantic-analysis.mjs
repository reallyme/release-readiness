// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { resolveRustdocReexports } from "./rustdoc-api.mjs";
import { reviewedRustSymbol } from "./rust-api-review.mjs";
import { checkedDescriptorSet } from "./descriptor-set.mjs";
export { compileProtoDescriptorSet } from "./descriptor-set.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

/** @typedef {import("@bufbuild/protobuf/wkt").DescriptorProtoJson} Message
 * @typedef {import("@bufbuild/protobuf/wkt").FieldDescriptorProtoJson} Field
 * @typedef {import("@bufbuild/protobuf/wkt").EnumDescriptorProtoJson} EnumDescriptor
 * @typedef {ReturnType<typeof import("./rustdoc-api.mjs").extractRustdocPublicApi>} RustInventory
 * @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {Readonly<{name: string, kind: string, file?: string | null, line?: number | null,
 * originalName?: string, crateName?: string | null, fields?: ReadonlyArray<string>, inherentOwner?: string, moduleFunction?: boolean,
 * unresolvedExternal?: boolean, externalPackage?: string, externalVersion?: string}>} PublicSymbol
 * @typedef {Readonly<{symbols: ReadonlyArray<PublicSymbol>}>} Inventory
 * @typedef {Readonly<{file: string, fullName: string}>} Owner
 * @typedef {Readonly<{file: string, message: string, field: string, fixedLength: unknown, nativePrimitive: unknown}>} Annotation
 */

/** @param {unknown} value @returns {value is Metadata} */
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
/** @param {string} name */
const normalizeSymbolKey = (name) => name.replaceAll("_", "").toLowerCase();

/** @param {string | undefined} name */
function descriptorName(name) {
  if (!name) throw new PolicyError(POLICY_ERROR_CODES.INVALID_DESCRIPTOR_SET, "missing descriptor name");
  return name;
}

/** @param {Field} field @param {string} fullName @param {string} fileName @param {Annotation[]} out */
function collectFieldPrimitiveAnnotation(field, fullName, fileName, out) {
  /** @type {unknown} */
  const options = field.options;
  if (!isPlainObject(options)) return;
  const fixedLength = options.fixedLength ?? options["[reallyme.fixed_length]"] ?? options.reallymeFixedLength;
  const nativePrimitive = options.nativePrimitive ?? options["[reallyme.native_primitive]"] ?? options.reallymeNativePrimitive;
  if (fixedLength !== undefined || nativePrimitive !== undefined) {
    out.push({
      file: fileName,
      message: fullName,
      field: descriptorName(field.name),
      fixedLength: fixedLength ?? null,
      nativePrimitive: nativePrimitive ?? null,
    });
  }
}

/** @param {Message} message @param {string} qualified @param {Owner} owner */
function indexMessage(message, qualified, owner) {
  const fields = (message.field ?? []).map(field => ({
    name: descriptorName(field.name),
    number: field.number,
    type: field.type,
    typeName: field.typeName ?? null,
    label: field.label ?? null,
    oneofIndex: field.oneofIndex ?? null,
    options: field.options ?? null,
  }));
  const oneofs = (message.oneofDecl ?? []).map(entry => descriptorName(entry.name));
  return { ...owner, name: descriptorName(message.name), qualified, fields, oneofs };
}

/** @param {EnumDescriptor} descriptor @param {string} prefix @param {string} file */
function indexEnum(descriptor, prefix, file) {
  const name = descriptorName(descriptor.name);
  const fullName = prefix ? prefix + "." + name : name;
  const values = (descriptor.value ?? []).map(entry => ({ name: descriptorName(entry.name), number: entry.number }));
  return { name, fullName, file, values };
}

/** @param {import("@bufbuild/protobuf/wkt").ServiceDescriptorProtoJson} service
 * @param {string} pkg @param {string} file @param {Set<string>} operations
 */
function indexService(service, pkg, file, operations) {
  const name = descriptorName(service.name);
  const fullName = pkg ? pkg + "." + name : name;
  const methods = (service.method ?? []).map(method => {
    const name = descriptorName(method.name);
    operations.add(normalizeSymbolKey(name));
    return { name, inputType: method.inputType ?? null, outputType: method.outputType ?? null };
  });
  return { name, fullName, file, methods };
}

// A normalized name or field set is only a lookup hint. Keep an explicit
// ambiguity marker so descriptor order can never select an arbitrary owner.
/** @param {Map<string, Owner | null>} index @param {string} key @param {Owner} owner */
function recordOwner(index, key, owner) {
  index.set(key, index.has(key) ? null : owner);
}

function contractIndex() {
  /** @type {Map<string, ReturnType<typeof indexMessage>>} */
  const messages = new Map();
  /** @type {Map<string, ReturnType<typeof indexEnum>>} */
  const enums = new Map();
  /** @type {Map<string, ReturnType<typeof indexService>>} */
  const services = new Map();
  /** @type {Set<string>} */
  const operations = new Set();
  /** @type {Map<string, Owner | null>} */
  const fieldShapes = new Map();
  /** @type {Annotation[]} */
  const primitiveAnnotations = [];
  return { messages, enums, services, operations, fieldShapes, primitiveAnnotations };
}

/** @param {Message} msg @param {string} pkg @param {string} file
 * @param {ReturnType<typeof contractIndex>} state @param {string} [prefix]
 */
function visitDescriptorMessage(msg, pkg, file, state, prefix = "") {
  if (prefix.split(".").length > 100) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_DESCRIPTOR_SET, "deeply nested descriptor");
  }
  const name = descriptorName(msg.name);
  const qualified = prefix ? prefix + "." + name : name;
  const fullName = pkg ? pkg + "." + qualified : qualified;
  const owner = { fullName, file };
  const item = indexMessage(msg, qualified, owner);
  state.messages.set(fullName, item);
  if (item.fields.length > 1) {
    const shape = item.fields.map(field => normalizeSymbolKey(field.name)).sort().join(",");
    recordOwner(state.fieldShapes, shape, owner);
  }
  for (const field of msg.field ?? []) {
    collectFieldPrimitiveAnnotation(field, fullName, file, state.primitiveAnnotations);
  }
  for (const nested of msg.nestedType ?? []) {
    if (nested.options?.mapEntry !== true) visitDescriptorMessage(nested, pkg, file, state, qualified);
  }
  for (const nested of msg.enumType ?? []) {
    const entry = indexEnum(nested, fullName, file);
    state.enums.set(entry.fullName, entry);
  }
}

/** @param {unknown} input */
export function extractProtoDescriptorContract(input) {
  const descriptorSet = checkedDescriptorSet(input);
  const state = contractIndex();
  for (const file of descriptorSet.file ?? []) {
    const path = descriptorName(file.name);
    const pkg = file.package ?? "";
    for (const msg of file.messageType ?? []) visitDescriptorMessage(msg, pkg, path, state);
    for (const type of file.enumType ?? []) {
      const entry = indexEnum(type, pkg, path);
      state.enums.set(entry.fullName, entry);
    }
    for (const service of file.service ?? []) {
      const entry = indexService(service, pkg, path, state.operations);
      state.services.set(entry.fullName, entry);
    }
  }
  return state;
}

export { extractRustdocPublicApi } from "./rustdoc-api.mjs";
export { extractTypeScriptPublishedApi } from "./typescript-api.mjs";

/** @returns {never} */
function invalidApi() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "invalid compiler declaration");
}

/** @param {unknown} value */
function requiredText(value) {
  if (typeof value !== "string" || !value.trim()) invalidApi();
  return value;
}

/** @param {unknown} location */
function swiftLocation(location) {
  if (location === undefined) return { file: null, line: null };
  if (!isPlainObject(location) || !isPlainObject(location.position)) invalidApi();
  const { line } = location.position;
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 0 || line >= Number.MAX_SAFE_INTEGER) invalidApi();
  return { file: requiredText(location.uri), line: line + 1 };
}

/** @param {unknown} input */
export function extractSwiftSymbolGraphApi(input) {
  if (!isPlainObject(input) || !Array.isArray(input.symbols)) invalidApi();
  if (input.module !== undefined && !isPlainObject(input.module)) invalidApi();
  const moduleName = input.module === undefined ? null : requiredText(input.module.name);
  const symbols = [];
  for (const sym of input.symbols) {
    if (!isPlainObject(sym)) invalidApi();
    const access = requiredText(sym.accessLevel);
    if (["private", "fileprivate", "internal", "package"].includes(access)) continue;
    if (!["public", "open"].includes(access) || !isPlainObject(sym.kind)) invalidApi();
    if (sym.pathComponents !== undefined && !Array.isArray(sym.pathComponents)) invalidApi();
    if (sym.names !== undefined && !isPlainObject(sym.names)) invalidApi();
    const components = sym.pathComponents?.map(requiredText);
    const title = sym.names?.title;
    symbols.push({
      moduleName, name: requiredText(title ?? components?.at(-1)), path: components?.join(".") ?? null,
      kind: requiredText(sym.kind.identifier), ...swiftLocation(sym.location),
    });
  }
  return { moduleName, symbols };
}

/** @param {unknown} apiText @param {string | null} [filePath] */
export function extractKotlinApiInventory(apiText, filePath = null) {
  if (typeof apiText !== "string") invalidApi();
  if (filePath !== null) requiredText(filePath);
  const symbols = [];
  let currentClass = null;
  for (const [idx, rawLine] of apiText.split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//")) continue;
    const classMatch = /^public\s+(?:(?:final|abstract|sealed|open|data|value|annotation|static)\s+)*(class|interface|object|enum\s+class)\s+([^\s{:]+)/u.exec(line);
    if (classMatch !== null) {
      if (currentClass !== null || !line.endsWith("{")) invalidApi();
      currentClass = requiredText(classMatch[2]).replaceAll("/", ".");
      symbols.push({
        name: requiredText(currentClass.split(".").at(-1)),
        qualifiedName: currentClass,
        kind: requiredText(classMatch[1]),
        file: filePath,
        line: idx + 1,
      });
      continue;
    }
    if (line === "}") {
      if (currentClass === null) invalidApi();
      currentClass = null;
      continue;
    }
    const memberMatch = /^public\s+(?:(?:static|final|abstract|synthetic|suspend|open|bridge)\s+)*(?:fun|val|var|field)\s+([^\s(]+)/u.exec(line);
    if (memberMatch !== null && currentClass !== null) {
      symbols.push({
        name: requiredText(memberMatch[1]),
        qualifiedName: `${currentClass}.${memberMatch[1]}`,
        kind: "member",
        file: filePath,
        line: idx + 1,
      });
    } else {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_COMPILER_INVENTORY, "unsupported Kotlin API declaration");
    }
  }
  if (currentClass !== null) invalidApi();
  return { symbols };
}

// A verified dependency is still a public platform decision. Bind its
// approval to the package, version and original name, including aliases.
/** @param {string} lang @param {PublicSymbol} symbol */
function platformIdentity(lang, symbol) {
  const identity = [lang, symbol.file, symbol.kind, symbol.name];
  if (symbol.externalPackage) {
    identity.push(symbol.externalPackage, requiredText(symbol.externalVersion), requiredText(symbol.originalName));
  }
  return identity.join("#");
}

/** @param {string} lang @param {PublicSymbol} symbol @param {ReadonlySet<string>} platform
 * @param {ReadonlySet<string>} operations @param {object | undefined} review */
function approvedBinding(lang, symbol, platform, operations, review) {
  if (!symbol.file) return false;
  if (lang === "Rust") {
    if (!operations.has(normalizeSymbolKey(symbol.name)) && reviewedRustSymbol(review, symbol, symbol.inherentOwner)) return true;
    // Name-only waivers cannot establish the receiver, ABI or return type.
    if (symbol.kind === "function") return false;
  }
  return platform.has(platformIdentity(lang, symbol));
}

/** @param {PublicSymbol} symbol @param {ReadonlyMap<string, Owner | null>} names
 * @param {ReadonlyMap<string, Owner | null>} shapes */
function contractMatch(symbol, names, shapes) {
  const key = normalizeSymbolKey(symbol.name);
  const name = names.has(key) ? key : key.replace(/(?:dto|model|wire|record|data)$/u, "");
  const named = names.get(name);
  if (named !== undefined) return { owner: named, evidence: "normalized name" };
  if (symbol.fields && symbol.fields.length > 1) {
    const shape = symbol.fields.map(normalizeSymbolKey).sort().join(",");
    const owner = shapes.get(shape);
    if (owner !== undefined) return { owner, evidence: "field shape" };
  }
  return null;
}

/** @param {Readonly<{protoContract: ReturnType<typeof contractIndex>,
 * rustApis?: ReadonlyArray<RustInventory>, typescriptApis?: ReadonlyArray<Inventory>,
 * swiftApis?: ReadonlyArray<Inventory>, kotlinApis?: ReadonlyArray<Inventory>,
 * generatedFiles?: ReadonlySet<string>, approvedPrimitives?: ReadonlySet<string>,
 * approvedPlatformSymbols?: ReadonlySet<string>, rustReview?: object, collector?: {add: (entry: Metadata) => unknown} | null}>} input
 */
export function verifySemanticContracts({
  protoContract,
  rustApis = [],
  typescriptApis = [],
  swiftApis = [],
  kotlinApis = [],
  generatedFiles = new Set(),
  approvedPrimitives = new Set(),
  approvedPlatformSymbols = new Set(),
  rustReview,
  collector = null,
}) {
  /** @type {Metadata[]} */
  const diagnostics = [];
  /** @param {string} rule @param {Metadata} details */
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
  /** @type {Map<string, Owner | null>} */
  const protoShortNames = new Map();
  for (const types of [protoContract.messages, protoContract.enums]) {
    for (const entry of types.values()) recordOwner(protoShortNames, normalizeSymbolKey(entry.name), entry);
  }

  /** @param {string} lang @param {PublicSymbol} sym */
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
    const match = contractMatch(sym, protoShortNames, protoContract.fieldShapes);
    if (match) {
      const { owner, evidence } = match;
      const location = { file: sym.file, line: sym.line, symbol: sym.name };
      if (!owner) {
        report("CONTRACT-001", {
          ...location,
          classification: "insufficient-verification-evidence",
          rootCause: "ambiguous-contract-owner",
          remediation: "resolve-qualified-contract-identity",
          message: `${lang} public ${sym.kind} ${sym.name} matches multiple protobuf contracts by ${evidence}`,
        });
        return;
      }
      report("CONTRACT-001", {
        ...location,
        authoritativeSource: owner.file,
        rootCause: "parallel-public-representation",
        remediation: "eliminate-duplicate-contract",
        message: `${lang} public ${sym.kind} ${sym.name} matches the ${evidence} of ${owner.fullName} in ${owner.file}`,
      });
      return;
    }
    if (approvedBinding(lang, sym, approvedPlatformSymbols, protoContract.operations, rustReview)) return;
    {
      report("CONTRACT-002", {
        file: sym.file,
        line: sym.line,
        symbol: sym.name,
        rootCause: "undeclared-public-api",
        remediation: lang === "Rust" ? "verify-rust-contract-boundary" : "generate-interface-from-proto",
        message: `${lang} public ${sym.kind} ${sym.name} lacks verified contract or platform API evidence`,
      });
    }
  };

  const rustOrigins = resolveRustdocReexports(rustApis);
  /** @type {Array<[string, ReadonlyArray<Inventory>]>} */
  const groups = [
    ["Rust", rustApis],
    ["TypeScript", typescriptApis],
    ["Swift", swiftApis],
    ["Kotlin", kotlinApis],
  ];
  for (const [lang, apis] of groups) {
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
