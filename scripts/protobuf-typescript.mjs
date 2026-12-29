// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  writerPath,
  manifest,
  caller,
  root,
  descriptor,
  closedPackage,
  occurrences,
  writer,
  approvedCaller,
  decodeReference,
  symbol,
  referencesWriter,
} from "./typescript-entrypoints.mjs";
import { connectExports } from "./javascript-connect.mjs";
import { loopbackHelpers } from "./compiler-descriptors.mjs";
import { independentSites, installedExercises, previewFixtureSites } from "./javascript-test-programs.mjs";
import { generatorDataExport } from "./javascript-generator-data.mjs";
import { toolEvidence } from "./javascript-evidence.mjs";
import { dedicatedTest } from "./protobuf-package-surface.mjs";
import { exposedModules, javascriptRoles } from "./javascript-roles.mjs";
import { importedFunction, typeIndexSites, parseTool } from "./typescript-compiler.mjs";
import { MAX_DEPTH, nameKey, CONTRACT_SUFFIX, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { previewContracts } from "./preview-contracts.mjs";
import { packageChecks } from "./preview-package.mjs";
import { compiledOverlay, operationExports, projectionModules } from "./typescript-overlay.mjs";
import { posix } from "node:path";
export { workflowCommands } from "./core-workflow-steps.mjs";
export { writerPath } from "./typescript-entrypoints.mjs";
export { privateCryptoHelpers, privateCryptoHelperExport } from "./typescript-private.mjs";
// Verification scripts compare source text and hash the writer file. A
// literal used as a module specifier, computed property, or executable
// template is still a reference, even in a repository check.
function verificationLiteral(tokens, index) {
  const { literal, quote } = tokens[index];
  if (!literal || quote === "`") return false;
  const before = tokens[index - 1]?.value;
  const after = tokens[index + 1]?.value;
  if (before === "(" && ["assertContains", "assertNotContains"].includes(tokens[index - 2]?.value) &&
      after === ",") return true;
  if (before === "," && after === ")") {
    return tokens[index - 3]?.value === "(" &&
      ["assertContains", "assertNotContains"].includes(tokens[index - 4]?.value);
  }
  if (["[", ","].includes(before) && [",", "]"].includes(after)) {
    let cursor = index;
    while (tokens[cursor - 1]?.value === "," && tokens[cursor - 2]?.literal !== undefined) cursor -= 2;
    return tokens[cursor - 1]?.value === "[" && tokens[cursor - 2]?.value === ":" &&
      ["requiredNeedles", "forbiddenNeedles"].includes(tokens[cursor - 3]?.value);
  }
  if (literal !== writerPath || before !== "=" || after !== ";" || tokens[index - 3]?.value !== "const") {
    return false;
  }
  // A path variable must not become a way to hide a dynamic import.
  const name = tokens[index - 2].value;
  if (!/^[A-Za-z_$][\w$]*$/u.test(name)) return false;
  let hashed = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.value === name && i !== index - 2 &&
        !(tokens[i - 2]?.value === "assertContains" && tokens[i - 1]?.value === "(" &&
          tokens[i + 1]?.value === ",")) return false;
    if (token.quote !== "`" || !token.literal.includes(name)) continue;
    if (token.literal !== "../${" + name + "}" ||
        tokens.slice(Math.max(0, i - 7), i).map(({ value }) => value).join(" ") !==
          "update ( readFileSync ( new URL (") return false;
    hashed = true;
  }
  return hashed;
}

export function privateWriterExport({ tokens, trackedFiles, generated, readText, isVerificationSource, lex }) {
  if (![manifest, caller, root + "src/index.ts"].every((path) => trackedFiles.has(path)) ||
      !generated.has(descriptor) || !closedPackage(readText(manifest)) ||
      !/^export const CodecApiOperationRequestSchema: GenMessage<CodecApiOperationRequest> =/mu.test(readText(descriptor))) {
    return undefined;
  }
  const matches = occurrences(tokens, lex(writer));
  if (matches.length !== 1 || tokens.filter(({ value }) => value === "export").length !== 1 ||
      occurrences(tokens, lex("new Uint8Array(")).length !== 1 ||
      occurrences(tokens, lex("for (const field of message.sortedFields)")).length !== 2 ||
      !occurrences(tokens, lex("field.number")).length ||
      !occurrences(tokens, lex('import { isReflectList, isReflectMessage, reflect } from "@bufbuild/protobuf/reflect";')).length ||
      !approvedCaller(lex(readText(caller)), lex)) return undefined;

  // Include generated barrels and direct subpath references. A second
  // consumer or a re-export requires another review of the package boundary.
  for (const path of trackedFiles) {
    if (path === writerPath || path === caller || !/\.[cm]?[jt]sx?$/iu.test(path)) continue;
    if (isVerificationSource(path) && /^packages\/ts\/tests?\//u.test(path)) continue;
    const source = readText(path);
    // Avoid lexing unrelated tooling (including JS regex literals) as TS.
    if (!/serializeExactBinary/iu.test(source) &&
        (!/[\\%]/u.test(source) || !decodeReference(source).includes(symbol.toLowerCase()))) continue;
    const verification = isVerificationSource(path);
    const other = lex(source);
    if (other.some((token, i) => referencesWriter(token) &&
        !(verification && verificationLiteral(other, i)))) return undefined;
  }
  return matches[0];
}
// These helpers move or validate already-typed values across implementation
// modules. No provider, DTO, serializer, operation or package entry point belongs
// here. Authorize the export token only, never the declaration or its body.
const internalHelpers = new Map([
  ["boundedOperationResponse", ["resourceLimitOperationResponse"]],
  ["classifyOperationError", ["errorForCodecErrorMessage", "errorCodeForCodecErrorMessage"]],
  ["convertDagCbor", ["dagCborValueToProto", "dagCborValueFromDeterministic"]],
  ["operationContract", ["processGeneratedOperationRequest"]],
  ["wasmProvider", ["requireReallyMeCodecWasmProvider"]],
  ["readDeterministicCborProto", ["providerFailure", "requireNoProviderUnknownFields", "deterministicCborValueFromProto"]],
  ["writeDeterministicCborProto", ["deterministicCborValueToProto"]],
  ["readOutput", [
    "ensureBytesInput", "snapshotBoundedBytesInput", "snapshotProviderBytes", "withSnapshotBytesInput",
    "ensureStringInput", "ensureStringValue", "readBooleanOutput", "readBytesOutput",
    "readIndependentBoundedBytesOutput", "readNumberOutput", "readObjectOutput", "readStringOutput",
    "readStringProperty", "readStringValueProperty", "readBooleanProperty", "readBytesProperty",
    "readOptionalLengthProperty",
  ]],
  ["boundary", ["requireBoundaryAggregate", "utf8ByteLength", "writeUtf8", "strictUtf8ByteLength", "requireBoundaryUtf8String"]],
  ["clearCbor", ["wipeDeterministicCborValueBytes", "wipeProtoDeterministicCborValueBytes"]],
  ["snapshotDeterministicCbor", [
    "deterministicCborMapKeySet", "recordDeterministicCborMapKey", "deterministicCborValidationState",
    "wipeOwnedByteSnapshots", "consumeDeterministicCborBudget", "consumeDeterministicCborText",
    "requireDeterministicCborObject", "readDeterministicCborDataProperty", "snapshotDeterministicCborArray",
    "snapshotDeterministicCborBytes", "requireDeterministicCborDepth",
  ]],
  ["validateGeneratedCbor", [
    "requireNoGeneratedUnknownFields", "hasUnknownFields", "requireProtoBytes", "protoUtf8Length",
    "validateGeneratedDeterministicCborValue", "validateGeneratedDagCborValue",
  ]],
  ["validateGeneratedOperation", ["validateGeneratedOperationRequest"]],
  ["validateDagCbor", ["invalidCborInput", "isRecord", "wipeDagCborValueBytes", "validateCborInteger", "validateCborValue"]],
  ["validateDeterministicCbor", ["normalizeDeterministicCborValue"]],
]);
// A generated barrel can expose an otherwise private module. Treat a reference
// from any package entry or generated file as loss of evidence for that helper.
export function privateHelpers({ trackedFiles, generated, readText }) {
  const allowed = new Map();
  if (!trackedFiles.has(manifest) || !trackedFiles.has(root + "src/index.ts") ||
      !generated.has(descriptor) || !closedPackage(readText(manifest)) ||
      !/^export const CodecApiOperationRequestSchema: GenMessage<CodecApiOperationRequest> =/mu.test(readText(descriptor))) {
    return allowed;
  }
  const helperPaths = new Map();
  const entries = new Set([root + "src/index.ts", root + "src/proto.ts"]);
  for (const path of generated) {
    if (/\.[cm]?[jt]sx?$/iu.test(path)) entries.add(path);
  }
  for (const [module, names] of internalHelpers) {
    const path = root + "src/" + module + ".ts";
    if (trackedFiles.has(path)) {
      allowed.set(path, new Set(names));
      helperPaths.set(path.slice(0, -3).toLowerCase(), path);
    }
  }
  for (const path of entries) {
    if (!trackedFiles.has(path)) continue;
    const source = readText(path);
    if (source.length > 8 * 1024 * 1024) return new Map();
    // Only the generated ownership walker's direct field snapshots may
    // cross this boundary. A reference assigned to an alias can escape via
    // a later export, even if the export never mentions the original name.
    const walker = path === root + "src/proto/generated/resultOwners.ts";
    const inspected = walker ? source
      .replace(/^import \{ snapshotProviderBytes \} from "\.\.\/\.\.\/readOutput\.js";$/mu, "")
      .replace(/^[ \t]*message\.(\w+) = snapshotProviderBytes\(message\.\1\);$/gmu, "") : source;
    const decoded = decodeReference(inspected);
    // An entry point may re-export generated code outside the package.
    // Resolve its paths so an unrelated module with the same basename
    // in a different package does not invalidate a private helper.
    if (!path.startsWith(root)) {
      for (const [, specifier] of decoded.matchAll(/["'`](\.{1,2}\/[^"'`\r\n]+)["'`]/gu)) {
        const target = posix.join(posix.dirname(path), specifier).toLowerCase();
        const module = target.replace(/[?#].*$/u, "").replace(/\.[cm]?[jt]sx?$/u, "");
        allowed.delete(helperPaths.get(module));
      }
      continue;
    }
    if (walker && decoded.includes("snapshotproviderbytes")) allowed.delete(root + "src/readOutput.ts");
    for (const module of internalHelpers.keys()) {
      if (decoded.includes("/" + module.toLowerCase())) allowed.delete(root + "src/" + module + ".ts");
    }
  }
  return allowed;
}

export function privateHelperExport(tokens, i, names, operations) {
  if (names?.has("consumeDeterministicCborBudget") && tokens[i + 1]?.value === "type") {
    const state = "type DeterministicCborValidationState = { nodes : number ; textBytes : number ; byteStringBytes : number ; ownedBytes : Uint8Array [ ] ; } ;";
    return state.split(" ").every((word, offset) => tokens[i + 1 + offset]?.value === word);
  }
  if (!names || tokens[i + 1]?.value !== "const" || tokens[i + 3]?.value !== "=") return false;
  const name = tokens[i + 2].value;
  if (!names.has(name) || operations.has(name.replaceAll("_", "").toLowerCase())) return false;
  let start = i + 4;
  if (name === "withSnapshotBytesInput" && tokens[start]?.value === "<" &&
      tokens[start + 1]?.value === "T" && tokens[start + 2]?.value === ">") start += 3;
  if (tokens[start]?.value !== "(") return false;
  // A comma declaration would export subsequent names under the first one's permission.
  let depth = 0;
  let arrow = false;
  for (let j = start; j < tokens.length; j++) {
    const value = tokens[j].value;
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
    if (depth < 0) return false;
    if (depth !== 0) continue;
    if (value === "," || value === "export") return false;
    if (value === "=" && tokens[j + 1]?.value === ">") arrow = true;
    if (value === ";") return arrow;
  }
  return false;
}

// z.json().safeParse validates a value already in memory. Only the actual
// imported factory is a validator. A response.json() call remains governed.
function validationSites({ trackedFiles, readText }, path, tokens) {
  if (!tokens.some((t, i) => t.value === "json" && tokens[i + 4]?.value === "safeParse")) return;
  let dir = posix.dirname(path);
  while (dir !== "." && !trackedFiles.has(posix.join(dir, "package.json"))) dir = posix.dirname(dir);
  const manifestPath = posix.join(dir, "package.json");
  if (!trackedFiles.has(manifestPath)) return;
  try {
    const dependency = JSON.parse(readText(manifestPath)).dependencies?.zod;
    if (typeof dependency !== "string" || !/^[~^]?4\.\d+\.\d+$/u.test(dependency)) return;
    const tool = parseTool(readText(path), MAX_DEPTH, true);
    if (!tool) return;
    const { ts } = tool;
    const sites = new Set();
    for (const id of tool.names) {
      if (id.text !== "json" || !ts.isPropertyAccessExpression(id.parent)) continue;
      const factory = id.parent.expression;
      const call = id.parent.parent;
      if (!ts.isCallExpression(call) || call.expression !== id.parent || call.arguments.length ||
          !ts.isPropertyAccessExpression(call.parent) || call.parent.name.text !== "safeParse" ||
          !ts.isCallExpression(call.parent.parent) || !importedFunction(tool, factory, "zod", "z")) continue;
      if (!tool.references(factory)?.every(ref => ts.isImportSpecifier(ref.parent) ||
          ts.isPropertyAccessExpression(ref.parent) && ref.parent.expression === ref &&
          ts.isCallExpression(ref.parent.parent) && ref.parent.parent.expression === ref.parent)) return;
      sites.add(id.getStart());
    }
    return sites;
  } catch {
    return;
  }
}

// Keep verified grants distinct from candidate matches. Only the former
// can authorize a declaration. The latter identify the missing prerequisite.
export function typescriptBindings(sources) {
  const { generated, pending } = sources;
  const waiting = !generated.has(descriptor) && pending.has(descriptor);
  const inventory = waiting ? { ...sources, generated: new Set([...generated, ...pending]) } : sources;
  const helpers = privateHelpers(inventory);
  const fixtures = compiledFixtures(sources);
  const overlay = compiledOverlay(sources);
  return {
    exportLinks: overlay?.links,
    fixture(path, tokens, i) {
      return fixtures.get(path)?.has(tokens[i]?.offset) ?? false;
    },
    disposition(path, tokens, i, name) {
      const names = sources.surfaces?.get(path);
      return names && !names.has(name) && tokens[i]?.value === "type" &&
        privateDisposition(sources.readText(path), tokens[i]?.offset, names);
    },
    validators: (path, list, text) => typeIndexSites(text, path, list, MAX_DEPTH, validationSites(sources, path, list)),
    writer(path, tokens, lex) {
      if (path !== writerPath) return;
      return privateWriterExport({ ...inventory, tokens, lex });
    },
    helper(path, tokens, i, writer, operations) {
      const helper = overlay?.calls.get(path)?.get(tokens[i]?.offset);
      if (helper && !operations.has(nameKey(helper))) return true;
      if (writer !== i && !privateHelperExport(tokens, i, helpers.get(path), operations)) return;
      return waiting ? { dependency: descriptor } : true;
    },
    module(path, specifier, offset) {
      if (overlay?.sites.get(path)?.has(offset)) return true;
      if (!specifier?.startsWith(".")) return;
      const target = posix.join(posix.dirname(path), specifier);
      for (const file of new Set([target, target.replace(/\.js$/u, ".ts")])) {
        if (generated.has(file)) return true;
        if (pending.has(file)) return { dependency: file };
        if (sources.trackedFiles.has(file)) return;
      }
    },
  };
}

export function privateScriptHelpers(sources) {
  const graph = javascriptRoles({ ...sources, decode: decodeReference });
  const roles = graph?.roles ?? new Map();
  const evidence = toolEvidence(sources, roles, graph?.edges);
  const connect = connectExports(sources);
  const bindings = operationExports(sources);
  const hosts = previewContracts(sources, bindings);
  const projections = projectionModules(sources);
  const loopback = loopbackHelpers(sources);
  const exercises = installedExercises(sources);
  return {
    roles,
    assertions(path, tokens) {
      if (projections.has(path)) return projections.get(path);
      const preview = previewFixtureSites(sources, path, tokens) ?? packageChecks(sources, path);
      if (preview) return preview;
      const adapter = loopback.get(path) ?? exercises.get(path) ?? bindings.get(path) ?? connect(path, tokens);
      if (adapter) return { sites: new Set(), uncertain: new Set(), independent: adapter, host: hosts?.get(path) };
      if (!graph || !roles.has(path)) return;
      const result = evidence(path, tokens);
      const independent = independentSites(sources, graph, path, tokens) ??
        generatorDataExport(sources, graph, path);
      if (!independent) return result;
      return { ...result, uncertain: result?.uncertain ?? new Set(), sites: new Set([...result?.sites ?? [], ...independent]), independent };
    },
  };
}

// Only a separate, executed test compilation can own a fixture. Exclusion
// from the published entry points alone is insufficient evidence.
function testCompilation({ trackedFiles, readText, surfaces }, dir) {
  const read = name => JSON.parse(readText(posix.join(dir, name)));
  if (!["package.json", "tsconfig.package.json"].every(name => trackedFiles.has(posix.join(dir, name)))) return;
  const pkg = read("package.json");
  const build = read("tsconfig.package.json");
  const test = read("tsconfig.test.json");
  if (!Array.isArray(build.exclude) || !Array.isArray(test.include) || !Array.isArray(pkg.files)) return;
  const output = test.compilerOptions?.outDir;
  const dist = build.compilerOptions?.outDir;
  if (!/^[.\w-]+$/u.test(output ?? "") || output === "." || output === ".." || typeof dist !== "string" ||
      output === dist.split("/")[0] || build.compilerOptions.rootDir !== "." || test.compilerOptions.rootDir !== "." ||
      !build.exclude?.includes("tests") || !test.include?.includes("tests/**/*.ts") || test.compilerOptions.noEmit !== false ||
      !pkg.files?.includes(dist) || ![...surfaces.keys()].some(path => posix.dirname(path) === dir)) return;
  const commands = pkg.scripts?.test?.split(/\s*&&\s*/u) ?? [];
  const compile = commands.indexOf("tsc --project tsconfig.test.json");
  if (compile < 0 || commands.indexOf("node --test " + output + "/tests/*.test.js") <= compile) return;
  const prefix = posix.join(dir, "tests") + "/";
  const files = [...trackedFiles].filter(file => file.startsWith(prefix));
  if (files.some(file => file.endsWith("/package.json") || surfaces.has(file))) return;
  return files.filter(file => file.endsWith(".ts"));
}

function testImports(tool, path, targets) {
  const { ts, strings } = tool;
  const children = new Set();
  for (const literal of strings) {
    if (!/^\.{1,2}\//u.test(literal.text)) continue;
    const node = literal.parent;
    const direct = ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly;
    const resource = ts.isNewExpression(node) && node.expression.getText() === "URL" &&
      node.arguments?.[0] === literal && node.arguments[1]?.getText() === "import.meta.url";
    if (!direct && !resource) continue;
    const target = posix.join(posix.dirname(path), literal.text);
    if (targets.has(target)) children.add(target);
  }
  return children;
}

function fixtureSites(tool, sources) {
  const { ts, file } = tool;
  const sites = new Set();
  for (const item of file.statements) {
    const token = item.modifiers?.find(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!token && !ts.isExportAssignment(item)) continue;
    if (ts.isFunctionDeclaration(item) && item.body && item.name && !CONTRACT_SUFFIX.test(item.name.text) &&
        !sources.operations.has(nameKey(item.name.text))) {
      sites.add(token.getStart());
    }
    if (ts.isClassDeclaration(item) && item.name?.text.endsWith("Fixture") &&
        item.members.some(member => ts.isMethodDeclaration(member) && member.name.getText() === "fetch")) sites.add(token.getStart());
    if (ts.isExportAssignment(item) && !item.isExportEquals && ts.isObjectLiteralExpression(item.expression) &&
        item.expression.properties.every(p => ts.isMethodDeclaration(p) && p.name.getText() === "fetch")) sites.add(item.getStart());
  }
  return sites;
}

function testCaller(tool) {
  return tool.names.some(id => tool.ts.isCallExpression(id.parent) && id.parent.expression === id &&
    (importedFunction(tool, id, "node:test", "test") || importedFunction(tool, id, "node:test", "default")));
}

function compiledTargets(sources) {
  const targets = new Set();
  for (const path of sources.trackedFiles) {
    if (posix.basename(path) !== "tsconfig.test.json") continue;
    const files = testCompilation(sources, posix.dirname(path));
    for (const file of files ?? []) targets.add(file);
  }
  return targets;
}

function compiledFixtures(sources) {
  const { surfaces, trackedFiles, readText } = sources;
  const result = new Map();
  if (!surfaces?.size) return result;
  try {
    const targets = compiledTargets(sources);
    if (!targets.size) return result;
    const roots = new Set();
    const edges = new Map();
    const tools = new Map();
    let bytes = 0;
    for (const path of trackedFiles) {
      if (!/\.(?:ts|mjs)$/u.test(path)) continue;
      const source = readText(path);
      const suite = source.includes("node:test") && dedicatedTest(path, source);
      if (!suite && !targets.has(path)) continue;
      bytes += Buffer.byteLength(source);
      if (bytes > 4 * MAX_SOURCE_BYTES) return result;
      const tool = parseTool(source, MAX_DEPTH, path.endsWith(".ts"));
      if (!tool) return result;
      if (suite && testCaller(tool)) roots.add(path);
      tools.set(path, tool);
      edges.set(path, testImports(tool, path, targets));
    }
    const roles = new Set(roots);
    for (const caller of roles) for (const child of edges.get(caller) ?? []) roles.add(child);
    const exposed = exposedModules({ ...sources, decode: decodeReference }, roles, edges);
    for (const path of roles) {
      if (roots.has(path) || exposed.has(path) || !targets.has(path)) continue;
      const tool = tools.get(path);
      result.set(path, fixtureSites(tool, sources));
      if (wasmImport(tool)) {
        bindWasmDeclaration(targets, path, readText, result);
      }
    }
  } catch {
    return new Map();
  }
  return result;
}

function wasmImport(tool) {
  return tool.strings.some(s => s.text.endsWith(".wasm") && tool.ts.isImportDeclaration(s.parent));
}

// The ambient module describes the runtime loader, never fields in a payload.
function bindWasmDeclaration(targets, path, readText, result) {
  for (const file of targets) {
    if (posix.dirname(file) !== posix.dirname(path) || !file.endsWith(".d.ts")) continue;
    const tool = parseTool(readText(file), MAX_DEPTH, true);
    const declaration = tool?.file.statements[0];
    if (!declaration || tool.file.statements.length !== 1 || !tool.ts.isModuleDeclaration(declaration)) continue;
    if (!/^declare module (?:'\*\.wasm'|"\*\.wasm") \{ const module: WebAssembly\.Module; export default module; \}$/u
      .test(declaration.getText().replace(/\s+/gu, " "))) continue;
    result.set(file, new Set([declaration.getStart(), declaration.body.statements[1].getStart()]));
  }
}

// A private validation result can carry live HTTP handles. Restrict the
// alias to return annotations of non-published functions, never arguments,
// persisted state or a second name for a schema type.
function privateDisposition(source, offset, published) {
  try {
    const tool = parseTool(source, MAX_DEPTH, true);
    if (!tool) return false;
    const { ts, file } = tool;
    const alias = file.statements.find(item => item.getStart() === offset && ts.isTypeAliasDeclaration(item));
    if (!alias || alias.modifiers || !ts.isUnionTypeNode(alias.type)) return false;
    const uses = tool.references(alias.name);
    if (!uses || uses.length < 2) return false;
    for (const use of uses) {
      if (use === alias.name) continue;
      let ref = use.parent;
      if (!ts.isTypeReferenceNode(ref)) return false;
      if (ts.isTypeReferenceNode(ref.parent) && ref.parent.typeName.getText() === "Promise") ref = ref.parent;
      const fn = ref.parent;
      if (!ts.isFunctionDeclaration(fn) || fn.type !== ref || !fn.name || published.has(fn.name.text)) return false;
    }
    return handleAlternatives(ts, alias.type.types);
  } catch {
    return false;
  }
}

function handleAlternatives(ts, alternatives) {
  const handles = new Set();
  const cases = new Set();
  for (const type of alternatives) {
    if (!ts.isTypeReferenceNode(type) || type.typeName.getText() !== "Readonly" || type.typeArguments?.length !== 1) return false;
    const record = type.typeArguments[0];
    if (!ts.isTypeLiteralNode(record)) return false;
    const [tag, ...fields] = record.members;
    if (!tag || tag.name?.getText() !== "status" || !tag.type || !ts.isLiteralTypeNode(tag.type) ||
        !ts.isStringLiteral(tag.type.literal) || cases.has(tag.type.literal.text)) return false;
    cases.add(tag.type.literal.text);
    for (const field of fields) {
      if (!ts.isPropertySignature(field) || !field.type) return false;
      const name = field.type.getText();
      if (["Request", "Response"].includes(name)) handles.add(name);
      else if (!["unknown", "string", "number", "string | number"].includes(name)) return false;
    }
  }
  return handles.size === 2;
}
