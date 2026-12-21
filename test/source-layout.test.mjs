// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";

function diagnostics(path, source) {
  const files = new Map([["contract.proto", "message Payment { string id = 1; }"], [path, source]]);
  const messages = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: file => files.get(file),
    fail: message => messages.push(message.replace(JSON.stringify(path), "file")),
  });
  return messages;
}

const layouts = ["", "packages/sample/", "apps/sample/", "kits/sample/", "workers/sample/",
  "servers/sample/", "crates/sample/", "src/", "platform/shared/"];
const python = "import json\ndef encode(x):\n    return json.dumps(x)\n";

test("architectural roles receive the same enforcement across lanes and tooling directories", () => {
  const scripts = ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"];
  for (const [extension, source] of [
    ["py", python], ["rs", "pub struct Record;"], ["swift", "public struct Record {}"],
    ["kt", "class Record"], ["cs", "public class Record {}"], ["java", "public class Record {}"],
    ["go", "package sample\nfunc Encode() {}"],
    ...scripts.map(ext => [ext, "export const encode = x => JSON.stringify(x);"]),
  ]) {
    const expected = diagnostics("source." + extension, source);
    assert.ok(expected.length, extension);
    if (extension === "py") assert.equal(expected.length, 3);
    for (const lane of layouts) {
      for (const directory of ["scripts", "tools", "fixtures", "internal", "gen", "adapters"]) {
        const path = lane + directory + "/source." + extension;
        assert.deepEqual(diagnostics(path, source), expected, path);
      }
    }
  }
});

test("a dedicated Python test may check JSON while a renamed or mixed module remains governed", () => {
  const sample = "import json\ndef test_vector():\n    assert json.loads('true') is True\n";
  for (const path of ["packages/sample/scripts/test_vectors.py", "apps/sample/tests/test_vectors.py"]) {
    assert.deepEqual(diagnostics(path, sample), []);
    for (const code of [python, sample + python, sample + "class Record: pass\n",
      sample + "value = json.dumps(1)\n", sample + "def _copy(x): return json.dumps(x)\n"]) {
      assert.ok(diagnostics(path, code).length, path);
    }
  }
  assert.deepEqual(diagnostics("apps/demo/scripts/validate.py", "def _validate(n): return n > 0"), []);
  assert.match(diagnostics("packages/demo/scripts/data.py", "class Value: pass").join(), /handwritten public API/u);
});

test("test-only Rust modules follow Cargo targets, guarded edges and their helpers, including adapters", () => {
  const cargo = '[package]\nname = "demo"\nversion = "1.0.0"\n';
  const child = "pub fn check() { assert_eq!(serde_json::to_string(&1), Ok(String::new())); }";
  function scan(root, manifest = cargo, extra = []) {
    const files = new Map([
      ["contract.proto", "message Transfer {}"], ["Cargo.toml", manifest],
      ["src/lib.rs", root], ["src/adapters/tests.rs", "mod nested;"],
      ["src/adapters/tests/nested.rs", child], ["tests/api.rs", child], ...extra,
    ]);
    const messages = [];
    assertProtobufSources({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      fail: message => messages.push(message),
    });
    return messages;
  }
  const guarded = '#[cfg(test)] #[path = "adapters/tests.rs"] mod cases;';
  assert.deepEqual(scan(guarded), []);
  assert.deepEqual(scan("#[cfg(test)] mod adapters { mod tests; }"), []);
  for (const source of [
    guarded.replace("cfg(test)", 'cfg(any(test, feature = "live"))'),
    guarded.replace("#[cfg(test)]", ""), guarded + ' include!("adapters/tests/nested.rs");',
    guarded + ' #[path = "adapters/tests/nested.rs"] pub mod prod;',
    guarded + ' #[cfg_attr(feature = "live", path = "adapters/tests/nested.rs")] mod prod;',
    guarded + " mod adapters { mod tests { mod nested; } }",
    guarded + ' include!(concat!("adapters/tests/", "nested.rs"));',
    "// " + guarded,
  ]) assert.match(scan(source).join(), /nested\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo + 'autotests = false\n').join(), /api\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo + '[[bin]]\nname="prod"\npath="tests/api.rs"').join(), /api\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo, [["src/orphan_tests.rs", child]]).join(), /orphan_tests\.rs.*handwritten JSON/u);
});
