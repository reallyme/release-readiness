// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { projectedTypeExport } from "./mixed-projections.mjs";
import { installedGraph } from "./sdk-test-programs.mjs";
import { presetAssertion } from "./compiler-descriptors.mjs";
import { internalCalls, sdkCompilerCalls } from "./sdk-compiler-calls.mjs";
import { operations } from "./preview-bindings.mjs";
import { verifiedPreview } from "./javascript-test-programs.mjs";
import { compiler, parseTool } from "./typescript-compiler.mjs";

// These two compilations share an output directory. A name can therefore
// resolve through a declaration emitted by the first compilation. Keep the
// reviewed clean build, lock, both configs and source closure inseparable.
const sdk = "packages/ts/";
const src = sdk + "src/";
const gen = "gen/typescript/";
const build = ["package.json", "package-lock.json", "tsconfig.json", "tsconfig.generated.json", "scripts/clean-dist.mjs"];
const reviewed = "d562ada093ebb117ac98796a85cd382cb6057efcfee55116bfaf80a4ef368f0d";

/** @typedef {ReturnType<typeof import("./mixed-projections.mjs").projectedApi>} Projections
 * @param {{projectedApi?: Projections, trackedFiles: ReadonlySet<string>, generated: ReadonlySet<string>, readText: (file: string) => string}} sources */
export function compiledOverlay({ trackedFiles, generated, readText, projectedApi }) {
  const inputs = build.map(name => sdk + name);
  if (!inputs.every(file => trackedFiles.has(file))) return;
  const files = new Map();
  for (const file of trackedFiles) {
    if (file.startsWith(sdk + "dist/")) return;
    if (!file.startsWith(src) && !file.startsWith(gen)) continue;
    if (file.startsWith(gen) && !generated.has(file)) return;
    inputs.push(file);
  }
  const hash = createHash("sha256");
  for (const file of inputs.sort()) {
    const text = readText(file);
    hash.update(file).update("\0").update(createHash("sha256").update(text).digest());
    if (file.startsWith(src) || file.startsWith(gen)) files.set(file, text);
  }
  if (hash.digest("hex") !== reviewed) return;
  /** @type {ExportLinks} */
  const links = new Map();
  const entries = new Set(["index", "web", "node", "identityContract", "openid4vp", "openid4vci",
    "wallet", "zk", "issuerHistory"].map(name => src + name + ".ts"));
  /** @type {ReturnType<typeof internalCalls>} */
  let calls = new Map();
  const sites = namedOverlayExports(files, generated, links, program => {
    calls = internalCalls(program, entries, generated, true);
  }, projectedApi);
  if (sites) return { sites, links, calls };
}

// A handwritten export is still a violation. Keep its possible reporting
// relationship separate from the set of approved generated exports.
/** @typedef {Map<string, readonly string[]>} ExportLinks
 * @typedef {import("typescript-compiler-api").Declaration} Declaration */

/** @param {Declaration} declaration */
function exportedStatement(declaration) {
  const ts = compiler();
  if (ts.isVariableDeclaration(declaration)) {
    const list = declaration.parent;
    if (!ts.isIdentifier(declaration.name) || !ts.isVariableDeclarationList(list) ||
        list.declarations.length !== 1 || !ts.isVariableStatement(list.parent)) return;
    return list.parent;
  }
  if (ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration) ||
      ts.isEnumDeclaration(declaration) || ts.isClassDeclaration(declaration) ||
      (ts.isFunctionDeclaration(declaration) && declaration.body)) return declaration;
}

// After a duplicate binding error the compiler may expose only the first
// symbol. Check for competing declarations before using that identity.
/** @param {import("typescript-compiler-api").SourceFile} tree @param {string} name
 * @param {import("typescript-compiler-api").Statement} [owner] */
function competingDeclaration(tree, name, owner) {
  const ts = compiler();
  for (const node of tree.statements) {
    if (node === owner) continue;
    if (ts.isExportDeclaration(node) && !node.exportClause) return true;
    if (ts.isVariableStatement(node)) {
      for (const binding of node.declarationList.declarations) {
        if (!ts.isIdentifier(binding.name) || binding.name.text === name) return true;
      }
    }
    if (ts.isDeclarationStatement(node) && node.name && ts.isIdentifier(node.name) && node.name.text === name) return true;
  }
  return false;
}

/** @param {Declaration} declaration @param {string} target @param {string} name */
function declarationSite(declaration, target, name) {
  const ts = compiler();
  const statement = exportedStatement(declaration);
  if (!statement || !ts.isSourceFile(statement.parent) || statement.parent.fileName !== "/" + target) return;
  if (competingDeclaration(statement.parent, name, statement)) return;
  if (statement.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword || m.kind === ts.SyntaxKind.DeclareKeyword)) return;
  const token = statement.modifiers?.find(item => item.kind === ts.SyntaxKind.ExportKeyword);
  if (token) return target + ":" + token.getStart(statement.parent);
}

/**
 * Resolve only explicit, unrenamed lists through a closed virtual source
 * tree. Never consult checkout dist files, ambient typings or node_modules.
 * @param {ReadonlyMap<string,string>} files
 * @param {ReadonlySet<string>} generated
 * @param {ExportLinks} [links]
 * @param {(program:import("typescript-compiler-api").Program) => void} [inspect]
 * @param {Projections} [projections]
 */
export function namedOverlayExports(files, generated, links, inspect, projections) {
  const ts = compiler();
  const options = {
    strict: true, noLib: true, types: [], noEmit: true,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022, rootDirs: ["/" + src, "/" + gen],
  };
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => "/";
  host.fileExists = file => file.startsWith("/") && files.has(file.slice(1));
  host.readFile = file => file.startsWith("/") ? files.get(file.slice(1)) : undefined;
  host.getDirectories = () => [];
  host.directoryExists = () => true;
  host.realpath = file => file;
  host.getSourceFile = file => {
    const text = host.readFile(file);
    return text === undefined ? undefined : ts.createSourceFile(file, text, options.target, true);
  };
  const program = ts.createProgram([...files.keys()].map(file => "/" + file), options, host);
  if (program.getSyntacticDiagnostics().length) return;
  inspect?.(program);
  const checker = program.getTypeChecker();
  /** @param {string} file @param {string} spec */
  function resolveOverlay(file, spec) {
    if (!/^\.\/[A-Za-z0-9_/-]+\.js$/u.test(spec)) return undefined;
    const local = posix.join(posix.dirname(file), spec.slice(0, -3) + ".ts");
    const output = gen + local.slice(src.length);
    // Reject shadowing even when the compiler prefers one of the two roots.
    if (files.has(local) === files.has(output)) return undefined;
    return files.has(local) ? local : output;
  }

  /** @param {import("typescript-compiler-api").SourceFile} tree @param {string} name */
  function uniqueForward(tree, name) {
    let match;
    for (const node of tree.statements) {
      if (!ts.isExportDeclaration(node)) continue;
      if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return undefined;
      for (const item of node.exportClause.elements) {
        if (item.name.text !== name) continue;
        if (match || item.propertyName || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) return undefined;
        match = { spec: node.moduleSpecifier.text, value: !node.isTypeOnly && !item.isTypeOnly };
      }
    }
    return match;
  }

  // The compiler resolves through aliases, including a rename followed by
  // its inverse. Require an explicit unchanged binding at every hop too.
  /** @param {string} file @param {string} name @param {number} depth
   * @param {boolean} hasValue @param {boolean} [needsValue] @returns {string | undefined} */
  function directOwner(file, name, depth, hasValue, needsValue = false) {
    if (depth > 12) return undefined;
    if (file.startsWith(gen) || generated.has(file)) {
      return generated.has(file) && (!needsValue || hasValue) ? file : undefined;
    }
    const tree = program.getSourceFile("/" + file);
    if (!tree || competingDeclaration(tree, name)) return undefined;
    const link = uniqueForward(tree, name);
    // Verbatim module emit erases type exports. Following aliases alone
    // can skip that erasure and incorrectly certify a runtime export.
    if (!link || (needsValue && !link.value)) return undefined;
    const next = resolveOverlay(file, link.spec);
    return next ? directOwner(next, name, depth + 1, hasValue, link.value) : undefined;
  }
  /** @param {import("typescript-compiler-api").ExportSpecifier} item */
  function aliasOwner(item) {
    if (item.propertyName || !ts.isIdentifier(item.name)) return;
    const alias = checker.getSymbolAtLocation(item.name);
    if (!alias || !(alias.flags & ts.SymbolFlags.Alias) ||
        alias.declarations?.length !== 1 || alias.declarations[0] !== item) return;
    const owner = checker.getAliasedSymbol(alias);
    if (owner.name === item.name.text && owner.declarations?.length === 1) return owner;
  }

  // A clean regeneration may also emit a standalone module in the package
  // source tree. For these require a concrete named declaration there, never
  // a second forwarding layer or a declared ambient member.
  /** @param {string} file @param {string} name @param {import("typescript-compiler-api").Symbol} owner */
  function generatedOwner(file, name, owner) {
    const declaration = owner.declarations?.[0];
    if (!declaration) return false;
    const path = declaration.getSourceFile().fileName.slice(1);
    if (path === file) return false;
    if (!generated.has(path)) {
      const source = program.getSourceFile("/" + file);
      if (!source || competingDeclaration(source, name) || (owner.flags & ts.SymbolFlags.Value)) return false;
      if (!path.startsWith(src) || path.endsWith(".d.ts") ||
          !(ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration)) ||
          declaration.name.text !== name || !declarationSite(declaration, path, name)) return false;
      const link = uniqueForward(source, name);
      return !!link && !link.value && resolveOverlay(file, link.spec) === path &&
        projectedTypeExport(projections, path, declaration);
    }
    if (path.startsWith(src) && (path.endsWith(".d.ts") || !declarationSite(declaration, path, name))) return false;
    return directOwner(file, name, 0, !!(owner.flags & ts.SymbolFlags.Value)) === path;
  }

  // Only group a complete list from a single immediate source. The
  // compiler follows aliases through other files, so check the syntax
  // and declaration file as well as the resolved symbol.
  /** @param {string} file @param {import("typescript-compiler-api").NamedExports} clause */
  function declarations(file, clause) {
    const origins = [];
    for (const item of clause.elements) {
      const name = item.name.text;
      if (competingDeclaration(clause.getSourceFile(), name)) return;
      const link = uniqueForward(clause.getSourceFile(), name);
      const owner = aliasOwner(item);
      if (!link || !owner || (link.value && !(owner.flags & ts.SymbolFlags.Value))) return;
      const target = resolveOverlay(file, link.spec);
      if (!target?.startsWith(src) || generated.has(target) || target === file) return;
      // The complete list still needs proof. A generated name has no
      // independently reported source declaration to link. Every other
      // name must be declared directly in this one immediate source.
      if (generatedOwner(file, name, owner)) continue;
      const declaration = owner.declarations?.[0];
      const site = declaration && declarationSite(declaration, target, name);
      if (!site) return;
      origins.push(site);
    }
    return origins.length ? origins : undefined;
  }

  const sites = new Map();
  for (const tree of program.getSourceFiles()) {
    const file = tree.fileName.slice(1);
    if (!file.startsWith(src)) continue;
    for (const node of tree.statements) {
      if (!ts.isExportDeclaration(node) || !node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier) ||
          !node.exportClause || !ts.isNamedExports(node.exportClause) || !node.exportClause.elements.length) continue;
      const names = new Set();
      const verified = node.exportClause.elements.every(item => {
        const owner = aliasOwner(item);
        if (!owner || names.has(item.name.text)) return false;
        names.add(item.name.text);
        return generatedOwner(file, item.name.text, owner);
      });
      if (!verified) {
        const origins = links && declarations(file, node.exportClause);
        if (origins) links?.set(file + ":" + node.getStart(tree), origins);
        continue;
      }
      const offsets = sites.get(file) ?? new Set();
      offsets.add(node.getStart(tree));
      sites.set(file, offsets);
    }
  }
  return sites;
}

/** @typedef {Readonly<{mode:"record"|"positional", fields:readonly (readonly [string,string])[]}>} Binding
 * @typedef {NonNullable<ReturnType<typeof parseTool>>} Tool
 * @typedef {Parameters<typeof compiledOverlay>[0] & {generatorInputs?: ReadonlySet<string>,
 * projectedApi?: ReturnType<typeof import("./mixed-projections.mjs").projectedApi>}} Sources */

/** @param {Sources} sources */
export function operationExports(sources) {
  const root = "integrations/mcp/";
  /** @type {Map<string, Set<number>>} */
  const result = new Map();
  if (!reviewedCompiler(sources)) return result;
  for (const [caller, file, name, contract] of operations) {
    const owner = root + "generated/" + file;
    if (!sources.generated.has(owner)) continue;
    const tool = parseTool(sources.readText(root + caller), 128, true);
    if (!tool) continue;
    const offset = boundExport(tool, "./generated/" + file, name, contract);
    if (offset !== undefined) {
      const sites = result.get(root + caller) ?? new Set();
      sites.add(offset);
      result.set(root + caller, sites);
    }
  }
  return result;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").Expression} expression @param {string} name */
function localHandler({ ts, checker, file, references }, expression, name) {
  if (!ts.isIdentifier(expression) || expression.text !== name) return false;
  const declarations = checker.getSymbolAtLocation(expression)?.declarations;
  const fn = declarations?.[0];
  return declarations?.length === 1 && !!fn && ts.isFunctionDeclaration(fn) &&
    fn.parent === file && !!fn.body && !fn.asteriskToken &&
    references(expression)?.every(use => use === fn.name || use === expression) === true &&
    !fn.modifiers?.some(modifier => modifier.kind !== ts.SyntaxKind.AsyncKeyword);
}

// Inspect the expressions themselves. Stripping assertions or unwrapping
// arbitrary expressions would lose evidence about the actual handler.
/** @param {Tool} tool @param {import("typescript-compiler-api").CallExpression} call @param {Binding} contract */
function handlerArguments(tool, call, { mode, fields }) {
  const { ts } = tool;
  const args = call.arguments;
  if (mode === "positional") {
    return args.length === fields.length && fields.every(([, handler], i) => {
      const arg = args[i];
      return !!arg && localHandler(tool, arg, handler);
    });
  }
  const record = args[0];
  if (mode !== "record" || args.length !== 1 || !record || !ts.isObjectLiteralExpression(record) ||
      record.properties.length !== fields.length) return false;
  return fields.every(([key, handler], i) => {
    const field = record.properties[i];
    return !!field && ts.isPropertyAssignment(field) && ts.isIdentifier(field.name) &&
      field.name.text === key && localHandler(tool, field.initializer, handler);
  });
}

/** @param {Tool} tool @param {import("typescript-compiler-api").CallExpression} call
 * @param {string} specifier @param {string} name */
function directBinder({ts, checker}, call, specifier, name) {
  if (call.questionDotToken || call.typeArguments || !ts.isIdentifier(call.expression) || call.expression.text !== name) return false;
  const declarations = checker.getSymbolAtLocation(call.expression)?.declarations;
  const origin = declarations?.[0];
  if (declarations?.length !== 1 || !origin || !ts.isImportSpecifier(origin) || origin.propertyName ||
      origin.isTypeOnly || origin.parent.parent.isTypeOnly) return false;
  const source = origin.parent.parent.parent.moduleSpecifier;
  return ts.isStringLiteral(source) && source.text === specifier;
}

/** @param {Tool} tool @param {string} specifier @param {string} name @param {Binding} contract */
export function boundExport(tool, specifier, name, contract) {
  const {ts, file} = tool;
  const members = contract.fields.map(([key]) => key);
  for (const node of file.statements) {
    if (!ts.isVariableStatement(node) || node.modifiers?.length || !(node.declarationList.flags & ts.NodeFlags.Const)) continue;
    const [binding] = node.declarationList.declarations;
    if (!binding || node.declarationList.declarations.length !== 1 || binding.type || binding.exclamationToken ||
        !ts.isObjectBindingPattern(binding.name) || binding.name.elements.length !== members.length) continue;
    if (binding.name.elements.some(field => field.propertyName || field.initializer || field.dotDotDotToken)) continue;
    const call = binding.initializer;
    if (!call || !ts.isCallExpression(call) || !directBinder(tool, call, specifier, name)) continue;
    if (!handlerArguments(tool, call, contract)) return;
    return bindingSite(tool, binding.name.elements.map(entry => entry.name), members);
  }
}

/** @param {NonNullable<ReturnType<typeof parseTool>>} tool
 * @param {import("typescript-compiler-api").BindingName[]} names @param {string[]} members */
function bindingSite({ts, file, checker}, names, members) {
  for (const entry of file.statements) {
    if (!ts.isExportDeclaration(entry) || entry.isTypeOnly || entry.moduleSpecifier || !entry.exportClause ||
        !ts.isNamedExports(entry.exportClause) || entry.exportClause.elements.length !== names.length) continue;
    if (entry.exportClause.elements.every((item, index) => {
      const value = names[index];
      return value && ts.isIdentifier(value) && value.text === members[index] &&
        !item.isTypeOnly && !item.propertyName && item.name.text === value.text && checker.getSymbolAtLocation(value) !== undefined &&
        checker.getExportSpecifierLocalTargetSymbol(item) === checker.getSymbolAtLocation(value);
    })) return entry.getStart(file);
  }
}

// Only the isolated descriptor compiler and its test imports have these
// bindings. Require the full generation receipt as well as the reviewed
// import graph. An executable added to the package invalidates the proof.
const driver = "scripts/generate-identity.mjs";

/** @param {Sources} sources */
export function reviewedCompiler(sources) {
  const { generated, generatorInputs, trackedFiles } = sources;
  if (!generatorInputs?.has(driver) || !verifiedPreview(sources)) return false;
  if (createHash("sha256").update([...generatorInputs].sort().join("\0")).digest("hex") !==
      "531ad0e1254374fe6dc8cd018076d3b404ee5ccff4312ba9a6f7d6b6240e5991") return false;
  if (createHash("sha256").update([...generated].sort().join("\0")).digest("hex") !==
      "acc1d298c804fb79523d8012c6fc3058a1433c0e448ba50575dffe7b1d88aa84") return false;
  return [...generatorInputs, ...generated].every(file => trackedFiles.has(file));
}

/** @param {Sources} sources */
export function projectionModules(sources) {
  const {generatorInputs, readText} = sources;
  /** @type {Map<string, ReturnType<typeof compilerSites>>} */
  const empty = new Map();
  if (generatorInputs?.has(templates)) return templateCompiler(sources);
  if (!generatorInputs || !reviewedCompiler(sources)) return empty;
  const tool = parseTool(readText(driver), 128);
  if (!tool) return empty;
  const modules = new Map([[driver, compilerSites(driver, tool)]]);
  for (const item of tool.file.statements) {
    if (!tool.ts.isImportDeclaration(item) || !tool.ts.isStringLiteral(item.moduleSpecifier)) continue;
    const spec = item.moduleSpecifier.text;
    if (!/^\.\/[a-z-]+\.mjs$/u.test(spec)) continue;
    const path = posix.join("scripts", spec);
    if (!generatorInputs.has(path)) return empty;
    const child = parseTool(readText(path), 128);
    if (!child) return empty;
    modules.set(path, compilerSites(path, child));
  }
  const harness = "scripts/check_release_readiness.mjs";
  const preset = presetAssertion(readText(harness), "biome.json");
  if (preset !== undefined) modules.set(harness, { sites: new Set([preset]), independent: new Set(), uncertain: new Set() });
  return modules;
}

// A compiler can also contain application code. Only descriptor input,
// fixture output and the reviewed enum projection use JSON here.
const templates = "scripts/generation/generate-credential-templates.mjs";
const descriptorCalls = new Map([
  [templates, new Set([
    'JSON.parse(readFileSync(resolve(repository, "contracts/sources/schemas.lock"), "utf8"))',
    "JSON.parse(source)", "JSON.stringify(id)", "JSON.stringify(field)",
  ])],
  [driver, new Set(["JSON.stringify(commandFixture(image))", "JSON.stringify(workflowFixture(image))", "JSON.stringify(request)"])],
  ["scripts/identity-descriptor.mjs", new Set(['JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))'])],
  ["scripts/generate-inspection.mjs", new Set(["JSON.stringify([one(api.enumType, name).value[0].name, ...values])"])],
]);

/** @param {string} path @param {Tool} tool */
export function compilerSites(path, {ts, file}) {
  const sites = new Set();
  const independent = new Set();
  const allowed = descriptorCalls.get(path);
  /** @param {import("typescript-compiler-api").Node} node */
  function inspect(node) {
    if (ts.isCallExpression(node) && allowed?.has(node.getText(file))) {
      // The source lexer treats an interpolated literal as one token. Only
      // the graph-pinned catalog renderer quotes fields in that position.
      const span = node.parent;
      if (path === templates && ts.isTemplateSpan(span) && span.expression === node &&
          ts.isTemplateExpression(span.parent)) {
        sites.add(span.parent.getStart(file));
      } else {
        sites.add(node.getStart(file));
      }
    }
    if (ts.isReturnStatement(node) && node.expression) {
      const value = node.expression;
      const template = ts.isTaggedTemplateExpression(value) && value.tag.getText(file) === "String.raw" ? value.template : value;
      if (ts.isTemplateExpression(template) && template.head.text.startsWith("// SPDX-FileCopyrightText:")) {
        sites.add(template.getStart(file));
      }
    }
    ts.forEachChild(node, inspect);
  }
  for (const item of file.statements) {
    if (ts.isExportDeclaration(item) && !item.moduleSpecifier) independent.add(item.getStart(file));
    if (ts.isFunctionDeclaration(item)) {
      const binding = item.modifiers?.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
      if (binding) independent.add(binding.getStart(file));
    }
    inspect(item);
  }
  return {sites, independent, uncertain: new Set()};
}

// This compiler reads an immutable SSI catalog and quotes only validated
// identifiers and field paths in seven language projections. Require each
// independently regenerated output, including its source receipt.
const catalogFiles = [
  "crates/identity/src/credentials/credential_templates/generated/catalog.rs",
  "gen/kotlin/credential-templates/me/really/identity/CredentialTemplates.kt",
  "packages/csharp/src/ReallyMe.Identity/CredentialTemplates.cs",
  "packages/go/credential_templates.go",
  "packages/python/src/reallyme_identity/credential_templates.py",
  "packages/swift/Sources/ReallyMe/Generated/CredentialTemplates.swift",
  "packages/ts/src/credentialTemplates.ts",
];

/** @param {Sources} sources */
function templateCompiler(sources) {
  const {trackedFiles, generated, generatorInputs, readText} = sources;
  /** @type {Map<string, ReturnType<typeof compilerSites>>} */
  const result = new Map();
  const lock = "contracts/sources/schemas.lock";
  if (!trackedFiles.has(templates) || !trackedFiles.has(lock) || !generatorInputs?.has(lock)) return result;
  if (createHash("sha256").update(readText(lock)).digest("hex") !==
      "2141408da2feefd6cc2c1c34b610a839815dcdeec490cb4f0e6ce3e6716f0601") return result;
  if (!installedGraph(trackedFiles, readText)) return result;
  for (const file of catalogFiles) {
    if (!generated.has(file) || !trackedFiles.has(file)) return result;
    const lines = readText(file).split("\n", 8);
    if (!lines.some(line => line.endsWith("SSI source revision: 75be0cd361fe6764dcd07d1b344680d01b890dea")) ||
        !lines.some(line => line.endsWith("Source SHA-256: 5f2b7d8d472ce39eb5b7d15941de9547d41864ce1e762b5d090b3e3dc4c596cd"))) return result;
  }
  const tool = parseTool(readText(templates), 128);
  if (!tool) return result;
  const evidence = compilerSites(templates, tool);
  if (evidence.sites.size === 16 && !evidence.independent.size) result.set(templates, evidence);
  for (const [path, proof] of sdkCompilerCalls(sources)) result.set(path, proof);
  return result;
}
