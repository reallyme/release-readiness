// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { exposedModules } from "../scripts/javascript-roles.mjs";

test("only a single compiler-resolved immutable builtin import excludes local edges", () => {
  const helper = "tests/helper.mjs";
  const roles = new Set([helper]);
  const source = 'async function load() { try { const fs: string = "node:fs/promises"; const mod: unknown = await import(fs); return mod; } catch { return; } }';
  function exposed(body, caller = "src/main.ts") {
    return exposedModules({
      trackedFiles: new Set([caller, helper]), generated: new Set(), commands: new Set(),
      readText: name => name === caller ? body : "", decode: text => text,
    }, roles, new Map()).has(helper);
  }
  assert.equal(exposed(source), false);
  assert.equal(exposed(source, "src/service.vue"), true);
  for (const unsafe of [
    source.replace("const fs", "let fs"),
    source.replace("const mod", "with (external) { const mod").replace("return mod;", "return mod; }"),
    source.replace("const mod", "{ const mod").replace("return mod;", "return mod; }"),
    source.replace("await import(fs)", "import(fs)"),
    source + 'import "../tests/helper.mjs";',
    source.replace("import(fs)", "import(process.env.MODULE)"),
    source.replace("import(fs)", "import(fs, {})"),
    source.replace("import(fs)", "import(fs + suffix)"),
    source.replace("node:fs/promises", "../tests/helper.mjs"),
    source.replace("const mod", "const alias = fs; const mod"),
    source.replace("const mod", "fs = other; const mod"),
    source.replace("const mod", "const fs = other; const mod"),
    source.replace("const mod", "{ const fs = other; await import(fs); } const mod"),
    source + "require(dynamic);", source + "await import(dynamic);",
    source + 'await import("../tests/helper.mjs");',
  ]) assert.equal(exposed(unsafe), true, unsafe);
});
