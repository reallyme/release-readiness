// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { boundConstant } from "./javascript-fixtures.mjs";
import { methodCall } from "./javascript-source-slots.mjs";
import { importedFunction } from "./typescript-compiler.mjs";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").Identifier} Identifier
 * @typedef {import("typescript-compiler-api").FunctionDeclaration} FunctionNode
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path:string) => string,
 *   generatorInputs?: ReadonlySet<string>}>} Sources
 */

/** @param {Tool} tool @param {Node} node @param {string} name @param {string} module */
function namedImport(tool, node, name, module) {
  return tool.names.some(id => id.pos >= node.pos && id.end <= node.end && id.text === name &&
    importedFunction(tool, id, "node:" + module, name));
}

/** @param {Tool} tool @param {Node} node */
function pathImport(tool, node) {
  return tool.names.some(id => id.pos >= node.pos && id.end <= node.end && id.text === "path" &&
    importedFunction(tool, id, "node:path", "default"));
}

/** @param {Tool} tool @param {Identifier} id */
function privateUses(tool, id) {
  return tool.references(id)?.filter(ref => ref !== id) ?? [];
}

/** @param {Tool} tool @param {Node} node */
function host({ ts }, node) {
  for (let n = node.parent; n; n = n.parent) {
    if (ts.isFunctionLike(n)) return ts.isFunctionDeclaration(n) ? n : undefined;
  }
}

/** @param {Tool} tool @param {import("typescript-compiler-api").FunctionDeclaration} fn */
function onlyCall(tool, fn) {
  if (!fn.name || fn.modifiers?.some(m => m.kind !== tool.ts.SyntaxKind.AsyncKeyword) || fn.asteriskToken) return;
  const refs = privateUses(tool, fn.name);
  const call = refs[0]?.parent;
  if (refs.length === 1 && call && tool.ts.isCallExpression(call) &&
      call.expression === refs[0] && !call.questionDotToken) return call;
}

/** @param {Tool} tool @param {Call} call */
function archiveCache(tool, call) {
  const { ts } = tool;
  if (call.getText() !== "JSON.stringify(inputs)" || !call.arguments[0] || !ts.isIdentifier(call.arguments[0])) return false;
  const inputs = boundConstant(tool, call.arguments[0]);
  if (!inputs || !ts.isIdentifier(inputs.name) || inputs.initializer?.getText() !== "[]") return false;
  const refs = privateUses(tool, inputs.name);
  const push = refs.find(id => id !== call.arguments[0])?.parent.parent;
  if (refs.length !== 2 || !push || !ts.isCallExpression(push) ||
      push.getText() !== 'inputs.push([name, createHash("sha256").update(bytes).digest("hex")])' ||
      !namedImport(tool, push, "createHash", "crypto")) return false;
  return archiveReader(tool, push) && archiveTarget(tool, call);
}

/** @param {Tool} tool @param {Call} push */
function archiveReader(tool, push) {
  const { ts } = tool;
  const loop = push.parent.parent.parent;
  if (!ts.isForOfStatement(loop) || loop.initializer.getText() !== "const name" ||
      loop.expression.getText() !== "archiveNames" || !ts.isBlock(loop.statement) ||
      loop.statement.statements.length !== 3) return false;
  const read = loop.statement.statements[1];
  if (!read || !ts.isTryStatement(read) || read.finallyBlock ||
      read.tryBlock.statements[0]?.getText() !== "bytes = readFileSync(path.join(packageDirectory, name));" ||
      read.tryBlock.statements.length !== 1 || !namedImport(tool, read, "readFileSync", "fs") ||
      !pathImport(tool, read.tryBlock) || loop.statement.statements[0]?.getText() !== "let bytes;" ||
      read.catchClause?.block.statements.length !== 1 || !read.catchClause.block.statements[0] ||
      !ts.isThrowStatement(read.catchClause.block.statements[0])) return false;
  return true;
}

/** @param {Tool} tool @param {Call} call */
function archiveTarget(tool, call) {
  const { ts } = tool;
  const digest = call.parent.parent.parent;
  if (!ts.isCallExpression(digest) ||
      digest.getText() !== 'createHash("sha256").update(CACHE_DOMAIN).update(JSON.stringify(inputs)).digest("hex")' ||
      !namedImport(tool, digest, "createHash", "crypto")) return false;
  const label = tool.names.find(id => id.pos >= digest.pos && id.end <= digest.end && id.text === "CACHE_DOMAIN");
  const domain = label && boundConstant(tool, label)?.initializer;
  if (!domain || !ts.isStringLiteral(domain) || !/^[\w.-]+\.packaged-build\.v1$/u.test(domain.text)) return false;
  const owner = digest.parent;
  if (!ts.isVariableDeclaration(owner) || !ts.isIdentifier(owner.name) || boundConstant(tool, owner.name) !== owner) return false;
  const uses = privateUses(tool, owner.name);
  const target = uses[0]?.parent.parent;
  return uses.length === 1 && !!target && ts.isPropertyAssignment(target) &&
    target.getText() === 'CARGO_TARGET_DIR: path.resolve(packageDirectory, "verified-archive-targets", digest)' &&
    pathImport(tool, target) && ts.isReturnStatement(target.parent.parent);
}

/** @param {Tool} tool @param {Call} call @param {Set<number>} sites */
function cargoWorkspace(tool, call, sites) {
  const { ts } = tool;
  const span = call.parent;
  if (!ts.isTemplateSpan(span) || span.expression !== call || call.getText() !== "JSON.stringify(members)") return;
  const template = span.parent;
  if (!workspaceTarget(tool, span)) return;
  const patch = workspacePatch(tool, call, template);
  if (!patch) return;
  sites.add(template.getStart());
  sites.add(patch.getStart());
}

/** @param {Tool} tool @param {import("typescript-compiler-api").TemplateSpan} span */
function workspaceTarget(tool, span) {
  const { ts } = tool;
  const template = span.parent;
  const write = template.parent;
  if (template.head.text !== '[workspace]\nresolver = "3"\nmembers = ' ||
      span.literal.text !== "\n\n[patch.crates-io]\n" || template.templateSpans.length !== 2 ||
      template.templateSpans[1]?.literal.text !== "\n" || !ts.isCallExpression(write) ||
      write.arguments[1] !== template || write.arguments[0]?.getText() !== 'join(verification, "Cargo.toml")' ||
      write.arguments[2]?.getText() !== '{ flag: "wx" }' || !importedFunction(tool, write.expression, "node:fs", "writeFileSync") ||
      !namedImport(tool, write, "join", "path")) return false;
  return true;
}

/** @param {Tool} tool @param {Call} call @param {import("typescript-compiler-api").TemplateExpression} template */
function workspacePatch(tool, call, template) {
  const { ts } = tool;
  const write = template.parent;
  if (!template.templateSpans[1]) return;
  const join = template.templateSpans[1].expression;
  if (!ts.isCallExpression(join) || !ts.isPropertyAccessExpression(join.expression) ||
      join.getText() !== 'patches.join("\\n")' || !call.arguments[0]) return;
  const members = boundConstant(tool, call.arguments[0]);
  const patches = boundConstant(tool, join.expression.expression);
  if (!members || !patches || !ts.isIdentifier(members.name) || !ts.isIdentifier(patches.name) ||
      members.initializer?.getText() !== "[]" || patches.initializer?.getText() !== "[]") return;
  const names = privateUses(tool, members.name);
  const rows = privateUses(tool, patches.name);
  const add = names.find(ref => ref !== call.arguments[0])?.parent.parent;
  const patch = rows.find(ref => ref.getStart() < write.getStart())?.parent.parent;
  if (names.length === 2 && rows.length === 2) return pairedMember(tool, add, patch);
}

/** @param {Tool} tool @param {Node | undefined} add @param {Node | undefined} patch */
function pairedMember(tool, add, patch) {
  const { ts } = tool;
  if (!add || !patch ||
      !ts.isCallExpression(add) || !ts.isCallExpression(patch) || add.parent.parent !== patch.parent.parent ||
      add.getText() !== "members.push(member)" || !add.arguments[0] ||
      patch.getText() !== 'patches.push(`${pkg.name} = { path = ${JSON.stringify(member)} }`)' || !patch.arguments[0]) return;
  const name = boundConstant(tool, add.arguments[0]);
  const loop = add.parent.parent.parent;
  if (name?.initializer?.getText() !== '`${pkg.name}-${pkg.version}`' ||
      !ts.isForOfStatement(loop) || loop.initializer.getText() !== "const pkg" ||
      loop.expression.getText() !== "packages") return;
  return patch.arguments[0];
}

// The sparse index is external build metadata. Require the sole caller
// chain from the registry endpoint and the compact-row equality check.
// A second reader, body producer or observer of the row breaks the proof.
/** @param {Tool} tool @param {Call} parse @param {Set<number>} sites */
function registryRows(tool, parse, sites) {
  const validated = indexDecoder(tool, parse);
  if (!validated) return;
  const { entry, guard } = validated;
  const use = onlyCall(tool, entry);
  const finish = use && host(tool, use);
  const reader = finish && host(tool, finish);
  const read = reader && onlyCall(tool, reader);
  if (!use || !finish?.body || !reader?.body || !read || !indexEndpoint(tool, read) ||
      !indexRow(tool, use, reader) || reader.body.statements.length !== 10 ||
      finish.body.statements.length !== 5 || !indexStream(tool, reader.body.statements[6], finish.body.statements[3])) return;
  const stringify = tool.names.find(id => id.text === "JSON" && id.pos >= guard.pos && id.end <= guard.end);
  if (stringify) {
    sites.add(parse.getStart());
    sites.add(stringify.getStart());
  }
}

/** @param {Tool} tool @param {Call} parse */
function indexDecoder(tool, parse) {
  const { ts } = tool;
  const entry = host(tool, parse);
  if (!entry?.body || entry.parent !== tool.file || entry.parameters.map(p => p.getText()).join(",") !== "bytes,name" ||
      parse.getText() !== "JSON.parse(text)" || entry.body.statements.length !== 4) return;
  const [text, row, guard, result] = entry.body.statements;
  if (text?.getText() !== 'const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);' ||
      row?.getText() !== "const row = JSON.parse(text);" || result?.getText() !== "return row;" ||
      !guard || !ts.isIfStatement(guard) || guard.elseStatement ||
      guard.thenStatement.getText().replace(/\s+/gu, "") !== "{thrownewRegistryIndexError();}") return;
  const conditions = [
    'row === null', 'typeof row !== "object"', 'Array.isArray(row)', 'JSON.stringify(row) !== text',
    '!Object.hasOwn(row, "name")', 'row.name !== name', '!Object.hasOwn(row, "vers")',
    'typeof row.vers !== "string"', 'row.vers.length > 128', '!versionPattern.test(row.vers)',
    '!Object.hasOwn(row, "yanked")', 'typeof row.yanked !== "boolean"', '!Object.hasOwn(row, "cksum")',
    'typeof row.cksum !== "string"', '!hashPattern.test(row.cksum)',
  ];
  if (guard.expression.getText().replace(/\s+/gu, " ") !== conditions.join(" || ")) return;
  return { entry, guard };
}

/** @param {Tool} tool @param {Call} read */
function indexEndpoint(tool, read) {
  const { ts } = tool;
  const endpoint = host(tool, read);
  if (!endpoint?.body ||
      read.arguments.map(a => a.getText()).join(",") !== "response.body,{ name, version }" ||
      endpoint.parameters.map(p => p.getText()).join(",") !== "pkg,request = fetch" ||
      !ts.isAwaitExpression(read.parent) || !ts.isReturnStatement(read.parent.parent)) return false;
  const response = read.arguments[0];
  if (!response || !ts.isPropertyAccessExpression(response)) return false;
  const load = boundConstant(tool, response.expression)?.initializer;
  if (!load || !ts.isAwaitExpression(load) || !ts.isCallExpression(load.expression) ||
      load.expression.expression.getText() !== "request" || load.expression.arguments[0]?.getText() !==
      '`https://index.crates.io/${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`') return false;
  return true;
}

/** @param {Tool} tool @param {Call} use @param {FunctionNode} reader */
function indexRow(tool, use, reader) {
  const { ts } = tool;
  if (use.arguments.map(a => a.getText()).join(",") !== "line.subarray(0, used),pkg.name") return false;
  const item = use.parent;
  if (!ts.isVariableDeclaration(item) || !ts.isIdentifier(item.name) || boundConstant(tool, item.name) !== item ||
      !privateUses(tool, item.name).every(id => ts.isPropertyAccessExpression(id.parent) &&
        ["vers", "cksum", "yanked"].includes(id.parent.name.text))) return false;
  const line = tool.names.find(id => id.pos >= use.pos && id.end <= use.end && id.text === "line");
  if (!line || boundConstant(tool, line)?.initializer?.getText() !== "new Uint8Array(maxRowBytes)" ||
      reader.parameters.map(p => p.getText()).join(",") !== "body,pkg") return false;
  return true;
}

/** @param {Tool} tool @param {Node | undefined} loop @param {Node | undefined} match */
function indexStream(tool, loop, match) {
  const { ts } = tool;
  if (!loop || !ts.isForOfStatement(loop) || !loop.awaitModifier || loop.expression.getText() !== "body" ||
      !ts.isBlock(loop.statement) || loop.statement.statements.length !== 4 ||
      loop.statement.statements[0]?.getText().replace(/\s+/gu, " ") !==
        "if (!(chunk instanceof Uint8Array) || chunk.length > maxIndexBytes - size) { throw new RegistryIndexError(); }") return false;
  const split = loop.statement.statements[3];
  if (!split || !ts.isWhileStatement(split) || !ts.isBlock(split.statement) ||
      split.statement.statements.length !== 8 || split.expression.getText() !== "start < chunk.length" ||
      split.statement.statements[2]?.getText() !== "if (end - start > line.length - used) throw new RegistryIndexError();" ||
      split.statement.statements[3]?.getText() !== "line.set(chunk.subarray(start, end), used);") return false;
  return checksumSelection(ts, match);
}

/** @param {Tool["ts"]} ts @param {Node | undefined} match */
function checksumSelection(ts, match) {
  return !!match && ts.isIfStatement(match) && match.expression.getText() === "entry.vers === pkg.version" &&
    ts.isBlock(match.thenStatement) && match.thenStatement.statements.length === 2 &&
    match.thenStatement.statements[1]?.getText() === "checksum = entry.cksum;";
}

/** @param {Tool} tool @param {Node} name @param {string} expected */
function singleConsumer(tool, name, expected) {
  if (!tool.ts.isIdentifier(name)) return false;
  const uses = privateUses(tool, name);
  return uses.length === 1 && uses[0]?.parent.getText() === expected;
}

/** @param {Tool} tool @param {import("typescript-compiler-api").FunctionDeclaration} fn */
function checkedFixtureDriver(tool, fn) {
  const call = onlyCall(tool, fn);
  const driver = call && host(tool, call);
  if (!call || !driver?.body || driver.parent !== tool.file || !driver.name ||
      !singleConsumer(tool, driver.name, "run(args.length === 1)") ||
      driver.parameters.length !== 1 || driver.parameters[0]?.getText() !== "check" ||
      driver.body.statements.length !== 2 || fn.parameters.length !== 1 || fn.parameters[0]?.getText() !== "descriptor") return false;
  return fixtureRoot(tool) && fixtureBuild(tool, driver.body.statements[1]);
}

/** @param {Tool} tool */
function fixtureRoot(tool) {
  const { ts } = tool;
  const root = tool.names.find(id => id.text === "root" && boundConstant(tool, id)?.name === id);
  const value = root && boundConstant(tool, root)?.initializer;
  if (!value || !ts.isCallExpression(value) || !importedFunction(tool, value.expression, "node:url", "fileURLToPath") ||
      value.getText() !== 'fileURLToPath(new URL("../", import.meta.url))' ||
      tool.names.some(id => id.text === "URL" && tool.checker.getSymbolAtLocation(id))) return false;
  return true;
}

/** @param {Tool} tool @param {Node | undefined} block */
function fixtureBuild(tool, block) {
  const { ts } = tool;
  if (!block || !ts.isTryStatement(block) || block.catchClause || block.tryBlock.statements.length !== 4) return false;
  const [image, build, fixtures, loop] = block.tryBlock.statements;
  if (image?.getText() !== 'const descriptor = join(scratch, "wallet.binpb");' ||
      build?.getText() !== 'execFileSync("buf", ["build", ".", "--exclude-source-info", "-o", descriptor], { cwd: root });' ||
      !namedImport(tool, build, "execFileSync", "child_process") ||
      fixtures?.getText() !== "const fixtures = generateFixtures(descriptor);" ||
      !loop || !ts.isForOfStatement(loop) || loop.expression.getText() !== "directories" ||
      !ts.isBlock(loop.statement) || loop.statement.statements.length !== 1) return false;
  return fixtureLoop(tool, loop.statement.statements[0]);
}

/** @param {Tool} tool @param {Node | undefined} files */
function fixtureLoop(tool, files) {
  const { ts } = tool;
  if (!files || !ts.isForOfStatement(files) || files.expression.getText() !== "fixtures" ||
      files.initializer.getText() !== "const [filename, json]" || !ts.isBlock(files.statement) ||
      files.statement.statements.length !== 3) return false;
  const [path, expected, compare] = files.statement.statements;
  return path?.getText() === "const path = join(root, directory, filename);" &&
    namedImport(tool, path, "join", "path") && expected?.getText() === 'const expected = `${json}\\n`;' &&
    !!compare && ts.isIfStatement(compare) && fixtureComparison(tool, compare);
}

/** @param {Tool} tool @param {import("typescript-compiler-api").IfStatement} compare */
function fixtureComparison(tool, compare) {
  const { ts } = tool;
  return compare.expression.getText() === "check" &&
    !!compare.elseStatement && ts.isBlock(compare.elseStatement) && compare.elseStatement.statements.length === 1 &&
    compare.elseStatement.statements[0]?.getText() === "writeFileSync(path, expected);" &&
    namedImport(tool, compare.elseStatement, "writeFileSync", "fs") &&
    namedImport(tool, compare.thenStatement, "readFileSync", "fs") &&
    ts.isBlock(compare.thenStatement) && compare.thenStatement.statements.length === 1 &&
    !!compare.thenStatement.statements[0] && ts.isIfStatement(compare.thenStatement.statements[0]) &&
    compare.thenStatement.statements[0].expression.getText() === 'readFileSync(path, "utf8") !== expected';
}

/** @param {Tool} tool @param {Sources} sources @param {string} file */
function mirroredFixtures(tool, sources, file) {
  const { ts } = tool;
  const dirs = tool.names.find(id => id.text === "directories" && boundConstant(tool, id)?.name === id);
  const list = dirs && boundConstant(tool, dirs)?.initializer;
  if (!dirs || !list || !ts.isArrayLiteralExpression(list) || list.elements.length < 3 ||
      privateUses(tool, dirs).length !== 1) return false;
  const loop = privateUses(tool, dirs)[0]?.parent;
  if (!loop || !ts.isForOfStatement(loop) || loop.initializer.getText() !== "const directory") return false;
  const directories = list.elements.map(dir => ts.isStringLiteral(dir) ? dir.text : "");
  if (!directories.includes("vectors/protojson") || !directories.some(dir => dir.startsWith("fuzz/corpus/")) ||
      !directories.some(dir => dir.endsWith("/tests/fixtures/proto/protojson")) || new Set(directories).size !== directories.length ||
      !directories.every(dir => /^(?:vectors\/protojson|crates\/[\w-]+\/tests\/fixtures\/(?:proto\/)?(?:protojson|fuzz)|fuzz\/corpus\/[\w-]+)$/u.test(dir))) return false;
  const files = directories.map(dir => dir + "/" + file);
  if (!files.every(path => sources.trackedFiles.has(path))) return false;
  const copies = files.map(path => sources.readText(path));
  return copies.every(text => !!text && text === copies[0] && text.length <= 8192) &&
    rustFixtureCheck(sources, file);
}

/** @param {Sources} sources @param {string} file */
function rustFixtureCheck(sources, file) {
  for (const path of sources.trackedFiles) {
    if (!/^crates\/[\w-]+\/tests\/[\w-]+\.rs$/u.test(path)) continue;
    const rust = sources.readText(path);
    if (rust.includes("/tests/fixtures/proto/protojson/" + file + '"') &&
        rust.includes("ProtoErrorReason::JsonDuplicateKey") && rust.includes("assert!(matches!(")) return true;
  }
  return false;
}

/** @param {Tool} tool @param {Sources} sources @param {Set<number>} sites */
function fixtureWriter(tool, sources, sites) {
  const { ts, file } = tool;
  const fn = file.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === "generateFixtures");
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body || fn.body.statements.length !== 11 ||
      !checkedFixtureDriver(tool, fn) || tool.names.some(id => ["arguments", "require", "eval"].includes(id.text))) return;
  const body = fn.body.statements;
  const parse = fixtureConversion(tool, body[0]);
  const quoted = fixtureRequest(ts, body[1]);
  const repeat = fixtureCases(tool, body);
  const table = fixtureTable(tool, body[10]);
  if (!parse || !quoted || !repeat || !table || !fixtureSchema(sources)) return;
  const outputs = fixtureOutputs(tool, sources, table);
  if (!outputs) return;
  for (const site of [parse, quoted, repeat, ...outputs]) sites.add(site.getStart());
}

/** @param {Tool} tool @param {Node | undefined} convert */
function fixtureConversion(tool, convert) {
  const { ts } = tool;
  if (!convert || !ts.isFunctionDeclaration(convert) || !convert.body || convert.body.statements.length !== 2 ||
      convert.name?.text !== "convert" || convert.parameters.map(p => p.getText()).join(",") !== "operation,input" ||
      !namedImport(tool, convert, "execFileSync", "child_process")) return;
  const [invoke, parse] = convert.body.statements;
  if (invoke?.getText().replace(/\s+/gu, " ") !== 'const json = execFileSync("buf", [ "convert", descriptor, "--type", `reallyme.wallet.v1.WalletOperation${operation}`, "--from", "-#format=txtpb", "--to", "-#format=json", ], { cwd: root, input, encoding: "utf8" });' ||
      parse?.getText() !== "return JSON.parse(json);" || !ts.isReturnStatement(parse) || !parse.expression) return;
  return parse.expression;
}

/** @param {Tool["ts"]} ts @param {Node | undefined} request */
function fixtureRequest(ts, request) {
  if (!request || !ts.isFunctionDeclaration(request) ||
      request.name?.text !== "getCredential" || request.parameters.length !== 1 || request.parameters[0]?.getText() !== "id" ||
      request.body?.statements.length !== 1) return;
  const render = request.body.statements[0];
  if (!render || !ts.isReturnStatement(render) || !render.expression || !ts.isCallExpression(render.expression) ||
      render.getText() !== 'return convert("Request", `get_credential_record: { credential_id: ${JSON.stringify(id)} }`);') return;
  return render.expression.arguments[1];
}

/** @param {Tool} tool @param {Node | undefined} table */
function fixtureTable(tool, table) {
  const { ts } = tool;
  if (!table || !ts.isReturnStatement(table) ||
      !table.expression || !ts.isNewExpression(table.expression) || table.expression.expression.getText() !== "Map" ||
      tool.checker.getSymbolAtLocation(table.expression.expression) || table.expression.arguments?.length !== 1) return;
  const pairs = table.expression.arguments[0];
  if (!pairs || !ts.isArrayLiteralExpression(pairs) || pairs.elements.length !== 6) return;
  return pairs;
}

/** @param {Sources} sources */
function fixtureSchema(sources) {
  const schema = [...sources.generatorInputs ?? []].find(path => path.endsWith("/wallet_operation.proto"));
  if (!schema || !sources.trackedFiles.has(schema)) return false;
  const definitions = sources.readText(schema).split("\n");
  if (!definitions.includes("package reallyme.wallet.v1;") || !definitions.includes("message WalletOperationRequest {") ||
      !definitions.includes("message WalletOperationResponse {")) return false;
  return true;
}

/** @param {Tool} tool @param {readonly Node[]} body */
function fixtureCases(tool, body) {
  const { ts } = tool;
  const [, , get, remove, field, extra, unknown, mutation, shape, repeated] = body;
  if (get?.getText() !== 'const get = getCredential("credential-golden-1");' ||
      remove?.getText() !== 'const remove = convert("Response", "result: { delete_credential_record: {} }");' ||
      field?.getText() !== 'const withUnknownField = getCredential("credential-1");' ||
      extra?.getText() !== "withUnknownField.getCredentialRecord.unrecognizedField = true;" ||
      !unknown || !ts.isVariableStatement(unknown) ||
      mutation?.getText() !== 'withUnknownEnum.applyWalletLifecycleEvent.event = "WALLET_LIFECYCLE_EVENT_UNKNOWN_TO_THIS_SCHEMA";' ||
      shape?.getText() !== "const wrongShape = { ...get, getCredentialRecord: [] };" ||
      repeated?.getText() !== 'const repeatedOperation = ["one", "two"].map((id) => JSON.stringify(getCredential(id)).slice(1, -1));') return;
  if (!fixtureEvent(ts, unknown)) return;
  return tool.names.find(id => id.text === "JSON" && id.pos >= repeated.pos && id.end <= repeated.end);
}

/** @param {Tool["ts"]} ts @param {import("typescript-compiler-api").VariableStatement} unknown */
function fixtureEvent(ts, unknown) {
  const event = unknown.declarationList.declarations[0]?.initializer;
  if (!event || !ts.isCallExpression(event) || event.expression.getText() !== "convert" ||
      event.arguments[0]?.getText() !== '"Request"' || event.arguments.length !== 2 || !event.arguments[1] ||
      !ts.isNoSubstitutionTemplateLiteral(event.arguments[1])) return false;
  return true;
}

/** @param {Tool} tool @param {Sources} sources @param {import("typescript-compiler-api").ArrayLiteralExpression} pairs */
function fixtureOutputs(tool, sources, pairs) {
  const { ts } = tool;
  const values = new Set(["get", "remove", "withUnknownField", "withUnknownEnum", "wrongShape"]);
  const names = new Set();
  const outputs = [];
  for (const pair of pairs.elements) {
    if (!ts.isArrayLiteralExpression(pair) || pair.elements.length !== 2) return;
    const [name, value] = pair.elements;
    if (!name || !ts.isStringLiteral(name) || !/^[a-z][a-z-]+\.json$/u.test(name.text) || !value ||
        names.has(name.text) || !mirroredFixtures(tool, sources, name.text)) return;
    names.add(name.text);
    if (ts.isCallExpression(value) && value.expression.getText() === "JSON.stringify" &&
        value.arguments.length === 1 && values.delete(value.arguments[0]?.getText() ?? "")) outputs.push(value);
    else if (value.getText() !== '`{${repeatedOperation.join(",")}}`') return;
  }
  if (!values.size) return outputs;
}

/** @param {Tool} tool @param {Sources} sources @param {Set<number>} sites @param {boolean} isolated */
export function conformanceInputs(tool, sources, sites, isolated) {
  if (tool.file.text.length > MAX_SOURCE_BYTES) return;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const parse = methodCall(tool.ts, id.parent, "parse");
    if (parse?.getText() === "JSON.parse(text)") registryRows(tool, parse, sites);
    const quote = methodCall(tool.ts, id.parent, "stringify");
    if (!quote) continue;
    if (archiveCache(tool, quote)) sites.add(id.getStart());
    if (quote.getText() === "JSON.stringify(members)") cargoWorkspace(tool, quote, sites);
  }
  if (isolated && tool.file.text.includes("generateFixtures")) fixtureWriter(tool, sources, sites);
}
