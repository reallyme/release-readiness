// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { boundConstant } from "./javascript-fixtures.mjs";
import { methodCall } from "./javascript-source-slots.mjs";
import { importedFunction } from "./typescript-compiler.mjs";

/** @typedef {import("typescript-compiler-api").Node} Node
 * @typedef {import("typescript-compiler-api").CallExpression} Call
 * @typedef {NonNullable<ReturnType<typeof import("./typescript-compiler.mjs").parseTool>>} Tool
 * @typedef {Readonly<{trackedFiles: ReadonlySet<string>, readText: (path:string) => string,
 *   generatorInputs?: ReadonlySet<string>, generated?: ReadonlySet<string>}>} Sources
 */

// The module graph cannot see commands in a generator shell. Restrict this
// edge to authenticated inputs, never an arbitrary invocation in source text.
/** @param {Sources} sources @param {ReadonlySet<string>} inputs @param {string} path @param {string[]} lines */
function descriptorPipe(sources, inputs, path, lines) {
  for (const [i, line] of lines.entries()) {
    const direct = line.match(/^buf build --as-file-descriptor-set --exclude-source-info --path ([\w/-]+\.proto) --output '-#format=json' \| node "\$\{repository_root\}\/(scripts\/[\w-]+\.mjs)" > ([\w/-]+\.rs)$/u);
    if (direct && direct[2] === path && inputs.has(direct[1] ?? "") && sources.generated?.has(direct[3] ?? "")) return true;
    if (line !== 'node ' + path + ' < "$directory/schema.json" |' ||
        lines[i - 1] !== 'buf build --as-file-descriptor-set --exclude-source-info --path "$schema" -o "$directory/schema.json"' ||
        lines[i + 1] !== 'rustfmt --edition 2021 --emit stdout > "$directory/profile.rs"') continue;
    const assignments = lines.filter(s => s.startsWith("schema="));
    if (assignments.length === 1 && inputs.has(assignments[0]?.slice(7) ?? "") &&
        lines.includes("directory=$(mktemp -d)") && lines.some(s => s.startsWith("profile=") &&
          sources.generated?.has(s.slice(8)))) return true;
  }
  return false;
}

/** @param {Sources} sources @param {string} path @param {boolean} [stdin] */
export function generatorCommand(sources, path, stdin = false) {
  const inputs = sources.generatorInputs;
  if (!inputs?.has(path) || !/^scripts\/[\w-]+\.mjs$/u.test(path)) return false;
  for (const file of inputs) {
    if (!file.endsWith(".sh") || !sources.trackedFiles.has(file)) continue;
    const script = sources.readText(file).replaceAll("\\\n", " ").replace(/[ \t]+/gu, " ");
    const lines = script.split("\n").map(line => line.trim());
    if (!lines.includes("set -euo pipefail") || script.includes("<<")) continue;
    const launches = lines.filter(line => line.includes(path));
    if (launches.length !== 1 && !(launches.length === 2 &&
        launches[1] === 'node ' + path + ' --transport < "$directory/schema.json" |')) continue;
    if (!stdin && lines.includes("node " + path)) return true;
    if (descriptorPipe(sources, inputs, path, lines)) return true;
  }
  return false;
}

/** @param {Tool} tool @param {Node} expr */
function fixedString(tool, expr) {
  const { ts } = tool;
  const value = boundConstant(tool, expr)?.initializer ?? expr;
  if (ts.isStringLiteral(value)) return value.text;
  if (!ts.isBinaryExpression(value) || value.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
      !ts.isStringLiteral(value.left)) return;
  const right = boundConstant(tool, value.right)?.initializer ?? value.right;
  if (ts.isStringLiteral(right)) return value.left.text + right.text;
}

// The --config value is tool configuration only if the entire value is
// literal, its fields are closed and no other reference can mutate it.
/** @param {Tool} tool @param {Node} expr */
function configLiteral(tool, expr) {
  const { ts } = tool;
  if (!ts.isCallExpression(expr) || expr.expression.getText() !== "JSON.stringify" ||
      expr.questionDotToken || expr.arguments.length !== 1) return;
  const arg = expr.arguments[0];
  if (!arg || !ts.isIdentifier(arg)) return;
  const binding = boundConstant(tool, arg);
  const config = binding?.initializer;
  if (!binding || !config || !ts.isObjectLiteralExpression(config) || config.properties.length !== 2 ||
      !tool.references(arg)?.every(use => use === binding.name || use === arg)) return;
  if (moduleConfig(ts, config)) return expr;
}

/** @param {Tool["ts"]} ts @param {import("typescript-compiler-api").ObjectLiteralExpression} config */
function moduleConfig(ts, config) {
  const [version, modules] = config.properties;
  if (!version || !ts.isPropertyAssignment(version) || version.name.getText() !== "version" ||
      version.initializer.getText() !== '"v2"' || !modules || !ts.isPropertyAssignment(modules) ||
      modules.name.getText() !== "modules" || !ts.isArrayLiteralExpression(modules.initializer)) return;
  const list = modules.initializer.elements;
  return list.length > 0 && list.every(item => ts.isObjectLiteralExpression(item) && item.properties.length === 1 &&
      /^path:\s*"crates\/proto\/[\w/-]+"$/u.test(item.properties[0]?.getText() ?? ""));
}

/** @param {Tool} tool @param {Node} spread @param {boolean} array */
function spreadSource(tool, spread, array) {
  const { ts } = tool;
  if (!ts.isIdentifier(spread)) return;
  const owner = boundConstant(tool, spread);
  if (!owner || !tool.references(spread)?.every(ref => {
    if (ref === owner.name) return true;
    const use = ref.parent;
    if (array && ts.isSpreadElement(use) && ts.isArrayLiteralExpression(use.parent)) return true;
    if (!array && ts.isSpreadAssignment(use)) return true;
    return !array && ts.isCallExpression(use) && use.arguments[2] === ref &&
      use.arguments[0]?.getText() === '"buf"' && importedFunction(tool, use.expression, "node:child_process", "execFileSync");
  })) return;
  return owner.initializer;
}

/** @param {Tool} tool @param {Node} node */
function options(tool, node) {
  const { ts } = tool;
  if (!ts.isObjectLiteralExpression(node)) return false;
  const entries = [];
  for (const item of node.properties) {
    if (!ts.isSpreadAssignment(item)) { entries.push(item); continue; }
    const spread = spreadSource(tool, item.expression, false);
    if (!spread || !ts.isObjectLiteralExpression(spread)) return false;
    entries.push(...spread.properties);
  }
  return entries.every(item => {
    if (ts.isShorthandPropertyAssignment(item)) return item.getText() === "input";
    if (!ts.isPropertyAssignment(item)) return false;
    const text = item.initializer.getText();
    switch (item.name.getText()) {
      case "cwd": return /^(?:root|packagePath|root \+ "crates\/proto\/[\w/-]+"|new URL\("\.\.\/crates\/proto\/[\w/-]+", import\.meta\.url\))$/u.test(text);
      case "maxBuffer": return /^\d[\d_]*(?: \* 1024){0,2}$/u.test(text);
      case "encoding": return text === '"utf8"';
      default: return false;
    }
  });
}

/** @param {Tool} tool @param {Call} exec */
function descriptorBuild(tool, exec) {
  const { ts } = tool;
  const [binary, flags, opts] = exec.arguments;
  if (exec.questionDotToken || exec.arguments.length !== 3 ||
      !importedFunction(tool, exec.expression, "node:child_process", "execFileSync") ||
      binary?.getText() !== '"buf"' || !flags || !ts.isArrayLiteralExpression(flags) || !opts || !options(tool, opts)) return;
  const args = [];
  for (const item of flags.elements) {
    if (!ts.isSpreadElement(item)) { args.push(item); continue; }
    const spread = spreadSource(tool, item.expression, true);
    if (!spread || !ts.isArrayLiteralExpression(spread)) return;
    args.push(...spread.elements);
  }
  if (args.shift()?.getText() !== '"build"' || args.pop()?.getText() !== '"-#format=json"' ||
      !['"-o"', '"--output"'].includes(args.pop()?.getText() ?? "")) return;
  return descriptorFlags(tool, args);
}

/** @param {Tool} tool @param {readonly Node[]} args */
function descriptorFlags(tool, args) {
  let descriptor = false, config;
  for (let i = 0; i < args.length; i++) {
    const item = args[i];
    if (!item) return;
    const arg = fixedString(tool, item);
    if (arg === "--as-file-descriptor-set" && !descriptor) descriptor = true;
    else if (arg === "--exclude-source-info") continue;
    else if (arg === "--config" && !config) {
      const value = args[++i];
      config = value && configLiteral(tool, value);
      if (!config) return;
    } else if (arg === "--path") {
      const value = args[++i];
      if (!value || !/^[\w/-]+(?:\.proto)?$/u.test(fixedString(tool, value) ?? "")) return;
    } else if (i !== 0 || !arg || !/^(?:\.|-#format=binpb|crates\/proto\/[\w/-]+)$/u.test(arg)) return;
  }
  if (descriptor) return { config };
}

// Release tooling consumes a file produced by Buf. Match the runtime check
// against the independently regenerated bytes, never a digest supplied by
// the consumer alone. The bytes must reach parse without an intervening use.
/** @param {Tool} tool @param {Sources} sources @param {Call} read @param {Node} ref */
function checkedImage(tool, sources, read, ref) {
  const { ts } = tool;
  if (!importedFunction(tool, read.expression, "node:fs", "readFileSync") || read.arguments.length !== 1 ||
      !ts.isIdentifier(ref) || ref.text !== "bytes" || !ts.isVariableDeclaration(read.parent)) return false;
  const bindingName = read.parent.name;
  const statement = read.parent.parent.parent;
  if (!ts.isVariableStatement(statement) || statement.parent !== tool.file) return false;
  const next = tool.file.statements[tool.file.statements.indexOf(statement) + 1];
  if (!next || !ts.isIfStatement(next) || next.elseStatement ||
      next.expression.getText() !== 'bytes.length > 16_384 || createHash("sha256").update(bytes).digest("hex") !== digest' ||
      !/^(?:\{\s*)?throw new TypeError\("[^"]+"\);(?:\s*\})?$/u.test(next.thenStatement.getText())) return false;
  const guard = tool.names.filter(id => id.pos >= next.pos && id.end <= next.end);
  const hash = guard.find(id => id.text === "createHash");
  const digest = guard.find(id => id.text === "digest" && ts.isBinaryExpression(id.parent));
  const output = [...sources.generated ?? []].filter(path => path.endsWith(".descriptor.json"));
  const binding = digest && boundConstant(tool, digest)?.initializer;
  return !!hash && importedFunction(tool, hash, "node:crypto", "createHash") && !!binding &&
    !!tool.references(ref)?.every(id => id === ref || id === bindingName || guard.includes(id)) &&
    output.some(path => sources.trackedFiles.has(path) &&
      binding.getText() === '"' + createHash("sha256").update(sources.readText(path)).digest("hex") + '"');
}

/** @param {Tool} tool @param {Sources} sources @param {string} path @param {Call} exec @param {Call} parse */
function descriptorStdin(tool, sources, path, exec, parse) {
  const { ts } = tool;
  const target = ts.isVariableDeclaration(parse.parent) && ts.isIdentifier(parse.parent.name) ? parse.parent.name : parse;
  return exec.getText() === 'readFileSync(0, "utf8")' &&
    importedFunction(tool, exec.expression, "node:fs", "readFileSync") && generatorCommand(sources, path, true) &&
    tool.names.some(n => n.text === "file" && ts.isPropertyAccessExpression(n.parent) &&
      n.parent.expression.getText() === target.getText());
}

/** @param {Tool} tool @param {Node} input */
function utf8Buffer({ ts }, input) {
  return ts.isCallExpression(input) && ts.isPropertyAccessExpression(input.expression) &&
      methodCall(ts, input.expression, "toString") === input && input.arguments.length === 1 &&
      input.arguments[0]?.getText() === '"utf8"' && input.expression.expression;
}

/** @param {Tool} tool @param {Sources} sources @param {string} path @param {Set<number>} sites */
export function descriptorSites(tool, sources, path, sites) {
  const { ts } = tool;
  if (!sources.generatorInputs?.has(path) || !sources.generated?.size ||
      ![...sources.generatorInputs].some(f => f.endsWith(".proto") && sources.trackedFiles.has(f))) return;
  for (const id of tool.names) {
    if (id.text !== "JSON") continue;
    const parse = methodCall(ts, id.parent, "parse");
    const input = parse?.arguments[0];
    if (!parse || parse.arguments.length !== 1 || !input) continue;
    let value = input;
    const buffer = utf8Buffer(tool, input);
    if (buffer) value = buffer;
    const exec = boundConstant(tool, value)?.initializer ?? value;
    if (!ts.isCallExpression(exec)) continue;
    if (buffer && checkedImage(tool, sources, exec, buffer)) { sites.add(id.getStart()); continue; }
    if (ts.isIdentifier(value) && !tool.references(value)?.every(ref => ref === value ||
        ref === boundConstant(tool, value)?.name || buffer && ts.isCallExpression(ref.parent) &&
        ref.parent.getText() === 'createHash("sha256").update(descriptor)' &&
        tool.names.some(n => n.text === "createHash" && n.pos >= ref.parent.pos && n.end < ref.pos &&
          importedFunction(tool, n, "node:crypto", "createHash")))) continue;
    if (descriptorStdin(tool, sources, path, exec, parse)) { sites.add(id.getStart()); continue; }
    const build = descriptorBuild(tool, exec);
    if (!build) continue;
    sites.add(id.getStart());
    if (build.config) sites.add(build.config.getStart());
  }
}
