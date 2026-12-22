// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { aliasExposures, generatedPackageExports, privateLocalImports } from "../scripts/javascript-module-scope.mjs";
import { javascriptRoles, localModuleNames, roleExport } from "../scripts/javascript-roles.mjs";
import { tokenize } from "../scripts/protobuf-lex.mjs";

test("private package conditions require tracked and package-local branches", () => {
  const files = new Set(["examples/cli/platform/node.mjs", "examples/cli/platform/web.mjs"]);
  const safe = { "#platform": { default: "./platform/node.mjs", browser: "./platform/web.mjs" } };
  assert.equal(privateLocalImports(safe, "examples/cli", files), true);
  for (const mapped of [
    { "#platform": "./platform/*.mjs" },
    { "#platform": "../cli/platform/node.mjs" },
    { "#platform": { browser: "./platform/missing.mjs", default: "./platform/node.mjs" } },
    { "#platform": { default: "./platform/node.mjs", browser: "some-external-package" } },
  ]) assert.equal(privateLocalImports(mapped, "examples/cli", files), false);
  assert.equal(privateLocalImports(safe, "", files), false);
  assert.equal(privateLocalImports(safe, "examples/cli", files, file => !file.endsWith("node.mjs")), false);
  files.add("examples/cli/platform/package.json");
  assert.equal(privateLocalImports(safe, "examples/cli", files), false);
});

test("explicit exports close a private tools package only with verified leaf files", () => {
  const files = new Set(["out/contract.ts", "out/contract.js"]);
  const generated = { "./contract": { types: "./out/contract.ts", import: "./out/contract.js" } };
  assert.equal(generatedPackageExports(generated, ".", files), true);
  assert.equal(generatedPackageExports(generated, ".", new Set(["out/contract.js"])), false);
  assert.equal(generatedPackageExports({ "./*": { import: "./out/contract.js" } }, ".", files), false);
});

test("configuration aliases expose only their possible targets and ambiguous targets fail closed", () => {
  const candidates = new Set(["scripts/support.mjs", "apps/docs/helper.mjs", "scripts/fixture/index.mjs"]);
  const find = options => [...aliasExposures("apps/docs/tsconfig.json", JSON.stringify({ compilerOptions: options }), candidates)];
  assert.deepEqual(find({ paths: { "@/*": ["./*"] }, plugins: [{ name: "editor" }] }), ["apps/docs/helper.mjs"]);
  assert.deepEqual(find({ paths: { "@fixture": ["../../scripts/fixture"] } }), ["scripts/fixture/index.mjs"]);
  assert.deepEqual(find({ baseUrl: "../../scripts" }), ["scripts/support.mjs", "scripts/fixture/index.mjs"]);
  assert.deepEqual(find({ paths: { "@fixture/*": ["./*/../fixture"] } }), [...candidates]);
  assert.deepEqual([...aliasExposures("apps/docs/tsconfig.json", '{"extends":"external"}', candidates)], [...candidates]);
});

test("private generator helpers still lose their role when reached by public modules", () => {
  const files = new Map([
    ["package.json", '{"private":true,"exports":{"./contract":{"import":"./gen/contract.js"}}}'],
    ["gen/contract.js", "export const generated = 1;"],
    ["scripts/tool.mjs", 'import value from "./support.mjs"; process.stdout.write(String(value));'],
    ["scripts/support.mjs", "const adapter = { enabled: true }; export default adapter;"],
    ["apps/docs/tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./*"]}}}'],
  ]);
  const roles = generated => javascriptRoles({
    trackedFiles: new Set(files.keys()), generated, commands: new Set(["scripts/tool.mjs"]),
    readText: path => files.get(path) ?? "", decode: text => text,
  })?.roles ?? new Map();
  const verified = new Set(["gen/contract.js"]);
  assert.equal(roles(verified).get("scripts/support.mjs"), "tool");
  assert.equal(roles(new Set()).has("scripts/support.mjs"), false);
  const manifest = files.get("package.json") ?? "";
  files.set("package.json", '{"private":true,"exports":{},"imports":{"#helper":"./scripts/support.mjs"}}');
  assert.equal(roles(verified).has("scripts/support.mjs"), false);
  files.set("package.json", manifest);
  files.set("sdk/src/module.ts", 'export { default } from "../../scripts/support.mjs";');
  assert.equal(roles(verified).has("scripts/support.mjs"), false);
});

test("closed tooling recognizes only local default objects and read-only exports metadata", () => {
  const parse = text => tokenize(text, "mjs", (line, reason) => assert.fail(`${line}: ${reason}`));
  const schema = { operations: new Set(), names: new Map() };
  const allows = text => {
    const tokens = parse(text);
    return roleExport(tokens, tokens.findIndex(token => token.value === "export"), "tool", schema);
  };
  assert.equal(allows("const adapter = { enabled: true }; export default adapter;"), true);
  assert.equal(allows("const adapter = { enabled: true }.enabled; export default adapter;"), false);
  assert.equal(allows("function build() { const adapter = {}; } export default adapter;"), false);
  assert.equal(allows('import adapter from "./service.mjs"; export default adapter;'), false);
  const metadata = parse("const values = descriptor.exports.flatMap(binding => binding.values);");
  const mutation = parse("module.exports.some(callback); descriptor.exports.push(binding);");
  assert.equal(localModuleNames(metadata).size, 1);
  assert.equal(localModuleNames(mutation).size, 0);
});
