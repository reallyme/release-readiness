// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { compiler, invalidInventory, packageHost } from "./typescript-compiler.mjs";

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {string} target */
function normalizeExportPath(target) {
  const local = target.replace(/^\.\//u, "");
  if (/[\\:*\x00-\x1f]/u.test(local) || local.split("/").some(p => ["", ".", ".."].includes(p))) {
    invalidInventory();
  }
  return local;
}

// Use the compiler's conditional exports resolution in the same ESM mode
// as the consuming program. A dependency's legacy typesVersions entries
// for unrelated subpaths do not determine the root import.
/** @param {string} name @param {(path: string) => string | undefined} read */
export function resolveImportDeclaration(name, read) {
  const ts = compiler();
  const prefix = "/node_modules/" + name + "/";
  /** @param {string} path */
  const readFile = path => path.startsWith(prefix) ? read(path.slice(prefix.length)) : undefined;
  const result = ts.resolveModuleName(name, "/consumer.mts", {
    moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext,
  }, { readFile, fileExists: path => readFile(path) !== undefined }, undefined, undefined, ts.ModuleKind.ESNext);
  const file = result.resolvedModule?.resolvedFileName;
  if (!file?.startsWith(prefix) || !/\.d\.m?ts$/u.test(file)) return undefined;
  return "./" + normalizeExportPath(file.slice(prefix.length));
}

/** @param {Record<string, unknown>} manifest */
function entrypoints(manifest) {
  /** @type {Set<string>} */
  const entries = new Set();
  /** @param {unknown} target @param {number} depth */
  function visit(target, depth) {
    if (depth > 32) invalidInventory();
    if (target === null) return;
    if (Array.isArray(target)) {
      for (const child of target) visit(child, depth + 1);
      return;
    }
    if (record(target)) {
      // Declaration and runtime branches are independently publishable.
      // A clean .d.ts file cannot vouch for additional JavaScript exports.
      for (const child of Object.values(target)) visit(child, depth + 1);
      return;
    }
    if (typeof target !== "string" || !/\.(?:[cm]?[jt]sx?|wasm)$/u.test(target)) invalidInventory();
    const local = normalizeExportPath(target);
    if (!local.endsWith(".wasm")) entries.add(local);
  }
  for (const key of ["types", "typings", "exports", "main", "module"]) {
    if (Object.hasOwn(manifest, key)) visit(manifest[key], 0);
  }
  if (!entries.size || manifest.typesVersions !== undefined) invalidInventory();
  return [...entries].sort();
}

/**
 * @param {Readonly<{packageJson: unknown, readText: (path: string) => string | undefined,
 * packageDir?: string, trackedFiles?: ReadonlySet<string>}>} input
 */
export function extractTypeScriptPublishedApi({ packageJson, readText, packageDir = ".", trackedFiles }) {
  if (!record(packageJson) || posix.isAbsolute(packageDir) || packageDir.split("/").includes("..")) invalidInventory();
  const ts = compiler();
  const names = entrypoints(packageJson);
  /** @param {string} path */
  const isRuntime = path => /\.[cm]?jsx?$/u.test(path);
  const symbols = [];
  const dependencies = record(packageJson.dependencies) ? packageJson.dependencies : {};
  for (const runtime of [false, true]) {
    const roots = names.filter(name => isRuntime(name) === runtime).map(name => "/pkg/" + name);
    if (!roots.length) continue;
    const host = packageHost(ts, readText, packageDir, trackedFiles, runtime);
    symbols.push(...publishedSymbols(ts, roots, host, packageDir, dependencies));
  }
  return { packageName: packageJson.name, entrypoints: names, symbols };
}

/**
 * @param {typeof import("typescript-compiler-api")} ts
 * @param {string[]} roots
 * @param {import("typescript-compiler-api").CompilerHost} host
 * @param {string} packageDir
 * @param {Readonly<Record<string, unknown>>} dependencies
 */
function publishedSymbols(ts, roots, host, packageDir, dependencies) {
  const program = ts.createProgram(roots, {
    noEmit: true, noLib: true, strict: true, allowJs: true, types: [],
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  }, host);
  if (program.getSyntacticDiagnostics().length) invalidInventory();
  const checker = program.getTypeChecker();
  const symbols = [];
  const external = externalSpecifiers(ts, program, checker, dependencies);
  for (const root of roots) {
    const source = program.getSourceFile(root);
    if (source?.fileName !== root) invalidInventory();
    const module = checker.getSymbolAtLocation(source);
    if (!module) invalidInventory();
    const exports = checker.getExportsOfModule(module);
    if (!exports.length) invalidInventory();
    for (const item of exports) {
      const target = item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
      const own = item.declarations?.[0];
      if (own && ts.isExportSpecifier(own) && external.has(own)) {
        const origin = own.getSourceFile();
        symbols.push({
          name: item.getName(), kind: "ExportSpecifier",
          file: posix.join(packageDir, origin.fileName.slice(5)),
          line: origin.getLineAndCharacterOfPosition(own.getStart()).line + 1,
          reexport: true, unresolvedExternal: true, externalPackage: external.get(own),
          originalName: (own.propertyName ?? own.name).text, fields: [],
        });
        continue;
      }
      const declaration = target.declarations?.[0];
      if (!declaration) invalidInventory();
      const origin = declaration.getSourceFile();
      // Merging an authored declaration into a generated one must not
      // inherit the first file's provenance for the whole symbol.
      if (target.declarations?.some(part => part.getSourceFile() !== origin)) {
        invalidInventory("TypeScript public declaration spans multiple source files");
      }
      symbols.push({
        name: item.getName(), kind: ts.SyntaxKind[declaration.kind],
        file: posix.join(packageDir, origin.fileName.slice(5)),
        line: origin.getLineAndCharacterOfPosition(declaration.getStart()).line + 1,
        reexport: source !== origin, originalName: target.getName(),
        fields: publicDataFields(ts, checker, target),
      });
    }
  }
  return symbols;
}

// The compiler knows the exact public names in a named re-export even
// when the external module is unavailable. Preserve those declarations as
// unresolved evidence. A wildcard cannot provide a complete inventory.
/** @param {typeof import("typescript-compiler-api")} ts
 * @param {import("typescript-compiler-api").Program} program
 * @param {import("typescript-compiler-api").TypeChecker} checker
 * @param {Readonly<Record<string, unknown>>} dependencies
 */
function externalSpecifiers(ts, program, checker, dependencies) {
  /** @type {Map<import("typescript-compiler-api").ExportSpecifier, string>} */
  const external = new Map();
  for (const source of program.getSourceFiles()) {
    for (const statement of source.statements) {
      if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier ||
          checker.getSymbolAtLocation(statement.moduleSpecifier)) continue;
      const { moduleSpecifier, exportClause } = statement;
      if (!ts.isStringLiteral(moduleSpecifier) || !exportClause || !ts.isNamedExports(exportClause) ||
          !/^(?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(moduleSpecifier.text) ||
          !Object.hasOwn(dependencies, moduleSpecifier.text) ||
          typeof dependencies[moduleSpecifier.text] !== "string") {
        invalidInventory("TypeScript package contains a re-export outside the verified module inventory");
      }
      for (const specifier of exportClause.elements) external.set(specifier, moduleSpecifier.text);
    }
  }
  return external;
}

/**
 * Type aliases and inherited properties can expose the same contract under
 * unrelated names. Use the compiler's resolved type, excluding behavior and
 * private state from the shape compared with descriptor fields.
 * @param {typeof import("typescript-compiler-api")} ts
 * @param {import("typescript-compiler-api").TypeChecker} checker
 * @param {import("typescript-compiler-api").Symbol} symbol
 */
function publicDataFields(ts, checker, symbol) {
  if (!(symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Class))) return [];
  const type = checker.getDeclaredTypeOfSymbol(symbol);
  const fields = [];
  for (const property of checker.getPropertiesOfType(type)) {
    if (!(property.flags & ts.SymbolFlags.Property)) continue;
    const member = property.valueDeclaration ?? property.declarations?.[0];
    if (!member || (ts.isPropertyDeclaration(member) && ts.isPrivateIdentifier(member.name))) continue;
    const access = ts.getCombinedModifierFlags(member);
    if (access & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) continue;
    fields.push(property.getName());
  }
  return fields;
}

/** @param {typeof import("typescript-compiler-api")} ts @param {import("typescript-compiler-api").Expression} expression */
function unwrapped(ts, expression) {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
         ts.isTypeAssertionExpression(expression) || ts.isNonNullExpression(expression) ||
         ts.isSatisfiesExpression(expression)) {
    expression = expression.expression;
  }
  return expression;
}

/** @param {typeof import("typescript-compiler-api")} ts @param {import("typescript-compiler-api").ThrowStatement} statement */
function genericThrow(ts, statement) {
  const value = unwrapped(ts, statement.expression);
  if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value)) return true;
  if (!ts.isNewExpression(value) && !ts.isCallExpression(value)) return false;
  const target = unwrapped(ts, value.expression);
  const generic = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "URIError", "EvalError", "AggregateError"]);
  if (ts.isIdentifier(target)) return generic.has(target.text);
  if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return false;
  if (!ts.isIdentifier(target.expression) || target.expression.text !== "globalThis") return false;
  if (ts.isPropertyAccessExpression(target)) return generic.has(target.name.text);
  return ts.isStringLiteralLike(target.argumentExpression) && generic.has(target.argumentExpression.text);
}

/** @param {typeof import("typescript-compiler-api")} ts @param {import("typescript-compiler-api").SourceFile} source */
function moduleFacts(ts, source) {
  let publicSymbols = 0;
  let responsibilities = 0;
  let wildcard = false;
  for (const item of source.statements) {
    if (ts.isClassDeclaration(item) || ts.isInterfaceDeclaration(item) || ts.isEnumDeclaration(item) ||
        ts.isTypeAliasDeclaration(item)) responsibilities++;
    if (ts.isExportDeclaration(item)) {
      if (!item.exportClause) wildcard = true;
      else publicSymbols += ts.isNamedExports(item.exportClause) ? item.exportClause.elements.length : 1;
    } else if (ts.isExportAssignment(item)) {
      publicSymbols++;
    } else if (ts.canHaveModifiers(item) && ts.getModifiers(item)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      publicSymbols += ts.isVariableStatement(item) ? item.declarationList.declarations.length : 1;
    }
  }
  return { publicSymbols, responsibilities, wildcard };
}

// The test directory also contains reusable helpers. Only a module that
// actually registers cases with the Node test runner gets the test ceiling.
/** @param {string} path @param {string} text */
export function registersNodeTests(path, text) {
  const ts = compiler();
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const facts = moduleFacts(ts, source);
  if (facts.publicSymbols || facts.wildcard) return false;
  const runners = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== "node:test") continue;
    const clause = statement.importClause;
    if (clause?.name) runners.add(clause.name.text);
    const bindings = clause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      if ((binding.propertyName ?? binding.name).text === "test") runners.add(binding.name.text);
    }
  }
  return source.statements.some(statement => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const call = statement.expression;
    return ts.isIdentifier(call.expression) && runners.has(call.expression.text) &&
      call.arguments.some(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
  });
}

/**
 * Parse implementation modules with the same compiler used for public exports.
 * Nested callbacks have their own control flow, independent of their callers.
 * @param {string} path
 * @param {string} text
 */
export function inspectJavaScript(path, text) {
  const ts = compiler();
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  let throwsGenericError = false;
  /** @type {Set<string>} */
  const imports = new Set();
  /** @type {Array<Readonly<{name: string, complexity: number, nesting: number, lines: number}>>} */
  const functions = [];
  /** @param {import("typescript-compiler-api").Node} node */
  function inspect(node) {
    if (ts.isThrowStatement(node) && genericThrow(ts, node)) throwsGenericError = true;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)) imports.add(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] && ts.isStringLiteral(node.arguments[0])) imports.add(node.arguments[0].text);
    if (ts.isFunctionLike(node)) {
      const name = node.name?.getText(source) ??
        (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : "<callback>");
      let complexity = 1;
      let nesting = 0;
      /** @param {import("typescript-compiler-api").Node} part @param {number} depth */
      function measure(part, depth) {
        if (ts.isFunctionLike(part)) return;
        if (ts.isIfStatement(part) || ts.isIterationStatement(part, false) ||
            ts.isSwitchStatement(part) || ts.isCatchClause(part) || ts.isConditionalExpression(part)) {
          if (!(ts.isIfStatement(part.parent) && part.parent.elseStatement === part)) depth++;
          nesting = Math.max(depth, nesting);
          if (!ts.isSwitchStatement(part)) complexity++;
        }
        if (ts.isCaseClause(part) || part.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            part.kind === ts.SyntaxKind.BarBarToken) complexity++;
        ts.forEachChild(part, child => measure(child, depth));
      }
      ts.forEachChild(node, child => measure(child, 0));
      const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      const end = source.getLineAndCharacterOfPosition(node.end).line;
      functions.push({ name, complexity, nesting, lines: end - start + 1 });
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
  return { imports: [...imports], functions, throwsGenericError, ...moduleFacts(ts, source) };
}

// The parser decides whether a line break ends an initializer. Only a
// single immutable top-level binding can supply a package resource limit.
/** @param {string} path @param {string} text @param {string} name */
export function constantInitializer(path, text, name) {
  const ts = compiler();
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  let initializer;
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue;
      if (!(statement.declarationList.flags & ts.NodeFlags.Const) || !declaration.initializer || initializer !== undefined) {
        return undefined;
      }
      initializer = declaration.initializer.getText(source);
    }
  }
  return initializer;
}

// Accept only direct, unconditional writes to the declared owner. A nearby
// buffer, nested callback, or zero-length range proves nothing about it.
/** @param {typeof import("typescript-compiler-api")} ts @param {import("typescript-compiler-api").Statement} statement
 * @param {string | null} binding */
function filledMember(ts, statement, binding) {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return null;
  const call = statement.expression;
  const method = call.expression;
  const [value] = call.arguments;
  if (!value || !ts.isNumericLiteral(value) || value.text !== "0" || call.arguments.length !== 1 ||
      !ts.isPropertyAccessExpression(method) || method.name.text !== "fill" ||
      call.questionDotToken || method.questionDotToken) return null;
  const buffer = method.expression;
  if (binding !== null && ts.isIdentifier(buffer) && buffer.text === binding) return "";
  if (!ts.isPropertyAccessExpression(buffer) || buffer.questionDotToken) return null;
  const owner = buffer.expression;
  const owned = binding === null ? owner.kind === ts.SyntaxKind.ThisKeyword
    : ts.isIdentifier(owner) && owner.text === binding;
  return owned ? buffer.name.text : null;
}

/** @param {typeof import("typescript-compiler-api")} ts @param {import("typescript-compiler-api").Node} member */
function byteField(ts, member) {
  if (!ts.isPropertyDeclaration(member) && !ts.isPropertySignature(member) && !ts.isParameter(member)) return null;
  if (ts.isParameter(member) && !ts.isParameterPropertyDeclaration(member, member.parent)) return null;
  if (!ts.isIdentifier(member.name) && !ts.isPrivateIdentifier(member.name)) return null;
  if (member.type && ts.isTypeReferenceNode(member.type) && member.type.typeName.getText() === "Uint8Array") {
    return member.name.text;
  }
  if (ts.isPropertyDeclaration(member) && member.initializer && ts.isNewExpression(member.initializer) &&
      member.initializer.expression.getText() === "Uint8Array") return member.name.text;
  return null;
}

/** @param {typeof import("typescript-compiler-api")} ts @param {import("typescript-compiler-api").SourceFile} source @param {string} type */
function declaredBuffers(ts, source, type) {
  /** @type {Set<string>} */
  const buffers = new Set();
  for (const item of source.statements) {
    if (!ts.isClassDeclaration(item) && !ts.isInterfaceDeclaration(item) && !ts.isTypeAliasDeclaration(item)) continue;
    if (item.name?.text !== type) continue;
    const record = ts.isTypeAliasDeclaration(item) ? item.type : item;
    if (ts.isTypeReferenceNode(record) && record.typeName.getText(source) === "Uint8Array") buffers.add("");
    if (!ts.isClassDeclaration(record) && !ts.isInterfaceDeclaration(record) && !ts.isTypeLiteralNode(record)) continue;
    for (const member of record.members) {
      for (const field of ts.isConstructorDeclaration(member) ? member.parameters : [member]) {
        const name = byteField(ts, field);
        if (name !== null) buffers.add(name);
      }
    }
  }
  return buffers;
}

/** @param {string} path @param {string} text @param {string} type */
export function hasTypedBufferWipe(path, text, type) {
  const ts = compiler();
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const buffers = declaredBuffers(ts, source, type);
  /** @param {import("typescript-compiler-api").Block} body @param {string | null} binding */
  function covers(body, binding) {
    const fills = new Set(body.statements.map(statement => filledMember(ts, statement, binding)));
    return fills.size > 0 && !fills.has(null) && [...buffers].every(name => fills.has(name));
  }
  for (const statement of source.statements) {
    if (ts.isClassDeclaration(statement) && statement.name?.text === type) {
      for (const method of statement.members) {
        if (!ts.isMethodDeclaration(method) || !method.body ||
            method.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)) continue;
        if (covers(method.body, null)) return true;
      }
    }
    if (!ts.isFunctionDeclaration(statement) || !statement.body) continue;
    for (const parameter of statement.parameters) {
      if (!ts.isIdentifier(parameter.name) || !parameter.type || !ts.isTypeReferenceNode(parameter.type) ||
          parameter.type.typeName.getText(source) !== type) continue;
      if (covers(statement.body, parameter.name.text)) return true;
    }
  }
  return false;
}

// Resolve the source/output correspondence only from an explicit compiler
// mapping. Guessing by suffix can assign an export to a different module.
/** @param {Record<string, unknown>} pkg @param {string} directory
 * @param {ReadonlySet<string>} files @param {(file:string) => string} read */
export function packageLayout(pkg, directory, files, read) {
  const other = ["main", "module", "browser", "bin", "imports", "types", "typings", "typesVersions", "react-native", "directories"];
  if (pkg.type !== "module" || !Array.isArray(pkg.files) || other.some(key => Object.hasOwn(pkg, key))) return;
  const roots = pkg.files.filter(file => typeof file !== "string" || !/^LICENSE(?:-[A-Z0-9-]+)?(?:\.md|\.txt)?$/u.test(file));
  if (roots.length !== 1 || typeof roots[0] !== "string") return;
  const output = roots[0].replace(/\/$/u, "");
  if (!safeDirectory(output)) return;
  const source = sourceDirectory(directory, output, files, read);
  if (source === undefined || source === output || source.startsWith(output + "/")) return;
  return { output, source, files: [output] };
}

/** @param {string} directory @param {string} output
 * @param {ReadonlySet<string>} files @param {(file:string) => string} read */
function sourceDirectory(directory, output, files, read) {
  /** @type {Set<string>} */
  const mappings = new Set();
  for (const file of files) {
    if (posix.dirname(file) !== directory || !/^tsconfig(?:\.[\w-]+)?\.json$/u.test(posix.basename(file))) continue;
    const config = compiler().parseConfigFileTextToJson(file, read(file));
    if (config.error || !record(config.config)) return;
    const options = config.config.compilerOptions;
    if (!record(options) || typeof options.outDir !== "string") continue;
    if (options.outDir.replace(/^\.\//u, "").replace(/\/$/u, "") !== output) continue;
    if (options.noEmit === true || options.declarationDir || options.outFile || options.rootDirs ||
        typeof options.rootDir !== "string") return;
    const root = options.rootDir.replace(/^\.\//u, "").replace(/\/$/u, "");
    if (root !== "." && !safeDirectory(root)) return;
    mappings.add(root);
  }
  if (!mappings.size && output === "dist") mappings.add("src");
  return mappings.size === 1 ? [...mappings][0] : undefined;
}

/** @param {string} path */
function safeDirectory(path) {
  return /^[\w-]+(?:\/[\w-]+)*$/u.test(path) && !path.split("/").includes("node_modules");
}

// A closed module can share a local discriminator without exporting a DTO.
// The separate schema-name and duplicate-shape checks still see the type.
/** @param {ReadonlyArray<{readonly value:string}>} tokens @param {number} start */
export function privateLiteralUnion(tokens, start) {
  if (tokens[start + 2]?.value !== "=") return false;
  for (let i = start + 3; i < tokens.length; i += 2) {
    if (tokens[i]?.value !== "<literal>") return false;
    if (tokens[i + 1]?.value === ";") return i > start + 3;
    if (tokens[i + 1]?.value !== "|") return false;
  }
  return false;
}
