// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import test from "node:test";
import { createTrackedFixture, runTrackedFixtureScript, verificationPolicy } from "./core-fixtures.mjs";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDiagnosticCollector } from "../scripts/diagnostics.mjs";
import assert from "node:assert/strict";
import { cargoManifestReader } from "../scripts/cargo-manifests.mjs";
import { rustSourceGraph } from "../scripts/rust-targets.mjs";
import { tokenize } from "../scripts/protobuf-lex.mjs";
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
    if (extension === "py") {
      assert.equal(expected.length, 2);
      assert.match(expected.join(), /handwritten JSON/u);
      assert.match(expected.join(), /handwritten public API/u);
    }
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
  const harness = 'include!(concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/api.rs"));';
  assert.deepEqual(scan(guarded, cargo, [["tests/harness.rs", harness]]), []);
  assert.deepEqual(scan(guarded + harness), []);
  const mixed = guarded + harness.replace("/fixtures/api.rs", "/src/adapters/tests/nested.rs");
  assert.match(scan(mixed).join(), /nested\.rs.*handwritten JSON/u);
  // A single malformed input blocks verification without attributing
  // unrelated diagnostics to confirmed test targets.
  const errors = scan(guarded, cargo, [["other/src/lib.rs", "mod invalid; /*"]]);
  assert.ok(errors.length);
  assert.ok(errors.every(error => error.includes("other/src/lib.rs")), errors.join("\n"));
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
  assert.deepEqual(scan(guarded, cargo + 'autotests = false\n[[test]]\nname = "api"\n'), []);
  assert.deepEqual(scan(guarded + '\ninclude!(concat!(env!("OUT_DIR"), "/generated.rs"));'), []);
  const testInclude = '#[cfg(test)] mod tools { include!(env!("HARNESS")); }';
  assert.deepEqual(scan(guarded + testInclude), []);
  for (const input of [
    "wrapper!{" + testInclude + "}", "wrapper!{" + guarded + "}",
    guarded + ' #[path="adapters/tests/\\x6eested.rs"] pub mod other;',
    guarded + ' #[cfg_attr(unix, path="adapters/tests/\\x6eested.rs")] mod other;',
  ]) assert.match(scan(input).join(), /nested\.rs.*handwritten JSON/u);
  assert.match(scan(guarded + '\ninclude!(concat!(env!("OUT_DIR"), "/../tests/api.rs"));').join(), /api\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo + '[[bin]]\nname="prod"\npath="tests/api.rs"').join(), /api\.rs.*handwritten JSON/u);
  assert.match(scan(guarded, cargo, [["src/orphan_tests.rs", child]]).join(), /orphan_tests\.rs.*handwritten JSON/u);
});

test("unresolved Rust inclusions block candidate tests without declaring their production use proven", () => {
  const dynamic = '#[macro_export]\nmacro_rules! load { ($name:literal) => {\n' +
    '    include!(concat!(env!("OUT_DIR"), "/", $name));\n}; }';
  function scan(root) {
    const files = new Map([
      ["contract.proto", "message Transfer {}"],
      ["Cargo.toml", '[package]\nname = "sample"\nversion = "1.0.0"\n'],
      ["src/lib.rs", root],
      ["tests/route.rs", 'mod support; fn check() { json!({}); }\n#[wasm_bindgen] extern "C" { fn stream(); }'],
      ["tests/support.rs", 'struct Transfer;\nfn sample() { serde_json::to_string(&1); }'],
      ["src/runtime.rs", 'fn run() { serde_json::to_string(&1); }'],
    ]);
    const collector = createDiagnosticCollector();
    const failures = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: file => files.get(file),
      fail: message => failures.push(message), collector });
    const findings = collector.all();
    assert.equal(failures.length, findings.length);
    assert.ok(findings.every(d => d.severity === "error"));
    assert.ok(findings.some(d => d.file === "src/runtime.rs" && d.rootCause === "handwritten-wire-codec"));
    return findings;
  }
  const findings = scan(dynamic);
  const uncertain = findings.filter(d => d.rootCause === "unverified-test-reachability");
  assert.deepEqual(uncertain.map(item => item.rule).sort(), ["CONTRACT-002", "CONTRACT-003", "CONTRACT-003"]);
  for (const item of uncertain) {
    assert.equal(item.classification, "insufficient-verification-evidence");
    assert.equal(item.authoritativeSource, "src/lib.rs");
    assert.match(item.message, /"src\/lib\.rs":3/u);
  }
  assert.ok(findings.some(d => d.rule === "CONTRACT-001" && d.classification === "policy-violation"));
  for (const literal of ['include!("../tests/route.rs");', '#[path="../tests/route.rs"] mod active;']) {
    for (const source of [literal + dynamic, dynamic + literal]) {
      assert.ok(scan(source).every(d => d.classification === "policy-violation"));
    }
  }
  assert.deepEqual(scan('include!(concat!(env!("OUT_DIR"), "/model.rs"));').map(d => d.file), ["src/runtime.rs"]);
});

test("dedicated tests use language-specific visibility and runner markers without broad exemptions", () => {
  for (const [path, source] of [
    ["apps/web/e2e/login.spec.ts", 'test.describe("login", () => { const state = { open: true, public: false }; window.open(); JSON.stringify(state); });'],
    ["apps/web/tests/modal.test.ts", 'export {}; it.each([1, 2])("opens", () => { dialog.open(); JSON.parse("{}"); });'],
    ["apps/ios/AppTests/StoreTests.swift", 'import Testing\n@Suite struct StoreTests { @Test func opens() { store.open(); #expect(true); _ = JSONEncoder() } }'],
    ["apps/ios/AppUITests/Helpers.swift", 'func check() { db.open(); XCTAssertTrue(true); _ = JSONDecoder() }'],
    ["apps/android/src/test/java/me/really/AppTest.java", 'public class AppTest { @Test public void opens() { db.open(); new JSONObject("{}"); } }'],
    ["apps/android/src/test/kotlin/ComparisonTest.kt", 'class ComparisonTest { @Test fun run() { val actual = Json.parseToJsonElement(input); assertEquals(expected, actual) } }'],
    ["apps/android/src/androidTest/kotlin/me/really/FlowTest.kt", 'open class BaseTest { @ParameterizedTest fun opens() { db.open(); Json.parseToJsonElement("{}") } }'],
    ["sdk/dotnet/ClientTests/ClientTests.cs", 'public class ClientTests { [Fact] public void Opens() { db.open(); JsonSerializer.Deserialize<object>("{}"); } }'],
  ]) {
    assert.deepEqual(diagnostics(path, source), [], path);
  }
  for (const [path, source] of [
    ["apps/web/tests/leak.test.ts", 'export const leak = () => JSON.stringify({}); test("x", () => {});'],
    ["apps/ios/AppTests/LeakTests.swift", 'public struct Payment { func check() { XCTAssertTrue(true) } }'],
    ["apps/ios/AppTests/OpenLeakTests.swift", 'open class Leak: XCTestCase { func testX() {} }'],
    ["apps/ios/Sources/ReallyMe/fake_test.swift", 'struct Payment { func check() { XCTAssertTrue(true) } }'],
    ["apps/android/src/main/java/me/really/AppTest.java", 'public class AppTest { @Test public void run() {} }'],
    ["apps/android/src/main/java/me/really/fake_test.java", 'class Payment { @Test void run() {} }'],
    ["apps/android/src/main/kotlin/me/really/fake_test.kt", 'class Payment { @Test fun run() {} }'],
    ["apps/android/scripts/fake_test.java", 'public class FakeTest { @Test public void run() {} }'],
    ["apps/android/src/test/java/me/really/NoMarker.java", 'public class NoMarker { public void run() { new JSONObject("{}"); } }'],
    ["apps/android/src/test/kotlin/me/really/ActualLeak.kt", 'actual fun leak() { Json.parseToJsonElement(input) } @Test fun x() {}'],
    ["apps/android/src/test/kotlin/me/really/NativeLeak.kt", 'external fun leak() { @Test fun x() {} }'],
    ["sdk/dotnet/src/fake.test.cs", 'public class Fake { [Fact] public void Run() {} }'],
    ["sdk/dotnet/ClientTests/AbiLeakTests.cs", 'public class AbiLeakTests { [Fact] [DllImport("x")] public static extern void Leak(); }'],
  ]) {
    assert.ok(diagnostics(path, source).length > 0, path);
  }
});

test("unittest scopes keep module helpers and mixed classes governed across layouts", () => {
  const sample = `import unittest
import json
class RoundTrip(unittest.TestCase):
    def setUp(self):
        self.value = 'true'
    def test_wire(self):
        self.assertTrue(json.loads(self.value))
if __name__ == "__main__":
    unittest.main()
`;
  for (const path of ["packages/sample/scripts/test_vectors.py", "apps/sample/scripts/test_vectors.py"]) {
    assert.deepEqual(diagnostics(path, sample), []);
    const helper = sample.replace("    def setUp", '    def load(self, value="true"): return json.loads(value)\n    def setUp')
      .replace("json.loads(self.value)", "self.load(self.value)");
    assert.deepEqual(diagnostics(path, helper), []);
    const nested = sample.replace("        self.assertTrue(json.loads(self.value))",
      "        def read(): return json.loads(self.value)\n        self.assertTrue(read())");
    assert.deepEqual(diagnostics(path, nested), []);
    const staticHelper = helper.replace("    def load(self, ", "    @staticmethod\n    def load(");
    assert.deepEqual(diagnostics(path, staticHelper), []);
    assert.ok(diagnostics(path, staticHelper.replace("@staticmethod", "@callback")).length);
    for (const source of [
      helper.replace('value="true"', "value=json.loads(input)"),
      sample.replace("class RoundTrip", "unittest.TestCase = fake\nclass RoundTrip"),
      sample.replace("if __name__", "        return json.dumps(self.value)\nif __name__"),
      sample + python, sample + "value = json.dumps(1)\n",
      sample.replace("import unittest", "import fake as unittest"),
      sample.replace("class RoundTrip", "unittest = fake\nclass RoundTrip"),
      sample.replace("    def setUp", "    def encode(self, x): return json.dumps(x)\n    def setUp"),
      sample.replace("test_wire", "encode"), sample.replace("self.assertTrue", "return_value"),
    ]) assert.ok(diagnostics(path, source).length, path);
  }
  const previous = process.env.PATH;
  try {
    process.env.PATH = "";
    assert.ok(diagnostics("test_vectors.py", sample).length);
  } finally {
    process.env.PATH = previous;
  }
});

test("a private Swift test executable requires an exclusive Cargo test compiler input", () => {
  const target = "crate/tests/mobile/Flow.swift";
  const program = '@main private struct Flow { static func main() { _ = JSONDecoder() } }';
  const compiler = 'Command::new("/usr/bin/xcrun").args(["swiftc", "-parse-as-library"])' +
    '.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/mobile/Flow.swift")).spawn();';
  function scan(command, source = program, others = []) {
    const files = new Map([
      ["service.proto", "message Contract {}"],
      ["crate/Cargo.toml", '[package]\nname="sample"\nversion="1.0.0"'],
      ["crate/tests/mobile.rs", "fn run() { " + command + " }"],
      [target, source], ...others,
    ]);
    const issues = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      fail: message => issues.push(message) });
    return issues.filter(message => message.includes(target));
  }
  assert.deepEqual(scan(compiler), []);
  for (const command of ["", "// " + compiler, compiler.replace("swiftc", "echo"), compiler.replace(".spawn()", ""),
    compiler.replace("Flow.swift", "Other.swift"), compiler.replace("CARGO_MANIFEST_DIR", "OUT_DIR")]) {
    assert.ok(scan(command).length, command);
  }
  assert.ok(scan(compiler, program + "\npublic struct Contract {}").length);
  assert.ok(scan(compiler, program, [["crate/src/main.rs", compiler]]).length);
  assert.ok(scan(compiler, program, [["crate/Package.swift", ""]]).length);
});

test("incomplete Rust visibility produces one blocker per library with every declaration retained", () => {
  const files = new Map([["contract.proto", "message Transfer {}"]]);
  for (const name of ["one", "two"]) {
    files.set(name + "/Cargo.toml", '[package]\nname="' + name + '"\nversion="1.0.0"\nedition="2021"\n');
    files.set(name + "/src/lib.rs", "mod a; mod b;");
    files.set(name + "/src/a.rs", "use absent::Pool;\n" +
      Array.from({ length: 12 }, (_, i) => "pub fn open_" + i + "(_: Pool) {}").join("\n"));
    files.set(name + "/src/b.rs", "pub fn left() {} pub fn right() {}");
  }
  const messages = [];
  const collector = createDiagnosticCollector();
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: m => messages.push(m),
  });
  assert.equal(messages.length, 2);
  assert.match(messages[0], /one\/src\/lib\.rs.*insufficient compiler evidence.*14 declarations across 2 files/u);
  const json = collector.toJsonReport();
  assert.equal(json.summary.errors, 2);
  assert.deepEqual(json.rootCauses.map(item => item.locations.length), [14, 14]);
  for (const report of json.diagnostics) {
    assert.equal(report.rule, "EVIDENCE-004");
    assert.equal(report.relatedFindings, 14);
    const file = report.file.replace("lib.rs", "b.rs");
    assert.deepEqual(report.relatedLocations.slice(-2), [{ file, line: 1, column: 1 }, { file, line: 1, column: 18 }]);
  }
  for (const result of collector.toSarifReport().runs[0].results) {
    assert.equal(result.relatedLocations.length, 14);
    assert.equal(result.relatedLocations.at(-1).physicalLocation.region.startColumn, 18);
  }
});

test("a private build cannot hide a feature-gated re-export from a compiled consumer", t => {
  const root = mkdtempSync(join(tmpdir(), "feature-visibility-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Map([
    ["contract.proto", "message Transfer {}"],
    ["Cargo.toml", '[package]\nname="stage"\nversion="0.1.0"\nedition="2021"\n[features]\nexpose=[]'],
    ["src/lib.rs", 'mod item;\n#[cfg(feature="expose")]\npub use item::endpoint;'],
    ["src/item.rs", "pub fn endpoint() -> u32 { 42 }"],
    ["src/main.rs", "fn main() { assert_eq!(stage::endpoint(), 42); }"],
  ]);
  mkdirSync(join(root, "src"));
  for (const [path, contents] of files) writeFileSync(join(root, path), contents);
  const cargo = (...args) => execFileSync("cargo", ["build", "--offline", "--message-format=json", ...args], {
    cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, CARGO_TARGET_DIR: join(root, "target"),
      RUSTFLAGS: "--force-warn unreachable-pub" },
  });
  const hidden = cargo("--lib");
  const exposed = cargo("--features", "expose");
  assert.match(hidden, /unreachable_pub/u);
  execFileSync(join(root, "target", "debug", "stage"), { timeout: 10_000 });
  const input = join(root, "diagnostics.json");
  const previous = process.env.RELEASE_READINESS_RUST_VISIBILITY_JSON;
  t.after(() => {
    if (previous === undefined) delete process.env.RELEASE_READINESS_RUST_VISIBILITY_JSON;
    else process.env.RELEASE_READINESS_RUST_VISIBILITY_JSON = previous;
  });
  process.env.RELEASE_READINESS_RUST_VISIBILITY_JSON = input;
  for (const cargoDiagnostics of [hidden, hidden + exposed, hidden + '{"reason":"build-finished","success":false}\n']) {
    writeFileSync(input, cargoDiagnostics);
    const messages = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: p => files.get(p),
      cargoDiagnostics, fail: m => messages.push(m) });
    assert.ok(messages.some(m => m.includes("src/item.rs") && m.includes("handwritten public API")));
  }
});

test("unpublished Rust libraries retain public boundary checks and allow private implementation helpers", () => {
  const schema = 'syntax = "proto3";\nmessage Transfer { string account_id = 1; uint64 amount = 2; }\nservice Ledger { rpc SendFunds(Transfer) returns (Transfer); }';
  const scan = (entries) => {
    const files = new Map([["contract.proto", schema], ...entries]);
    const errors = [];
    assertProtobufSources({
      trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => errors.push(m),
    });
    return errors;
  };
  const internalManifest = '[package]\nname = "store-runtime"\nversion = "0.1.0"\nedition = "2024"\npublish = false\n';
  assert.deepEqual(scan([
    ["crates/store/Cargo.toml", internalManifest],
    ["crates/store/src/lib.rs", "mod pool;\npub(crate) fn connect_pool() {}\n"],
    ["crates/store/src/pool.rs", "pub struct ConnectionPool { limit: usize }\npub trait PoolGuard { fn release(&self); }\n"],
  ]), []);

  const exported = scan([
    ["Cargo.toml", '[workspace]\nmembers=["inner","outer"]\nresolver="2"'],
    ["inner/Cargo.toml", internalManifest],
    ["inner/src/lib.rs", "pub fn connect_pool() {}"],
    ["outer/Cargo.toml", '[package]\nname="outer"\nversion="1.0.0"\nedition="2021"\n[dependencies]\nstore-runtime={path="../inner"}'],
    ["outer/src/lib.rs", "pub use store_runtime::connect_pool;"],
  ]);
  assert.ok(exported.some(m => m.includes("inner/src/lib.rs") && m.includes("handwritten public API")));
  for (const [bad, pattern] of [
    ["pub trait KeyProvider { fn fetch(&self) -> u32; }", /handwritten public API/u],
    ["pub struct Settings { pub timeout: u32 }", /handwritten public API/u],
    ["pub struct TransferRequest { id: u64 }", /contract type/u],
    ["pub struct Transfer { id: u64 }", /contract type/u],
    ["pub struct Mirror { account_id: String, amount: u64 }", /field set/u],
    ["pub fn send_funds() {}", /parallel protobuf operation/u],
    ["pub fn encode(v: &u64) { let _ = serde_json::to_string(v); }", /handwritten JSON/u],
  ]) {
    const issues = scan([
      ["crates/store/Cargo.toml", internalManifest],
      ["crates/store/src/lib.rs", bad],
    ]);
    assert.match(issues.join("\n"), pattern, bad);
  }

  // Publishable crates, cdylib/staticlib, FFI/WASM paths, and ABI exports remain strictly governed.
  for (const [label, entries] of [
    ["publishable", [
      ["crates/store/Cargo.toml", '[package]\nname = "store"\nversion = "0.1.0"\nedition = "2024"\n'],
      ["crates/store/src/lib.rs", "pub fn connect_pool() {}"],
    ]],
    ["cdylib", [
      ["crates/store/Cargo.toml", internalManifest + '[lib]\ncrate-type = ["cdylib"]\n'],
      ["crates/store/src/lib.rs", "pub fn connect_pool() {}"],
    ]],
    ["ffi-path", [
      ["crates/ffi/Cargo.toml", internalManifest],
      ["crates/ffi/src/lib.rs", "pub fn connect_pool() {}"],
    ]],
    ["extern-c", [
      ["crates/store/Cargo.toml", internalManifest],
      ["crates/store/src/lib.rs", '#[no_mangle] pub extern "C" fn bridge() {}\npub fn connect_pool() {}'],
    ]],
  ]) {
    assert.ok(scan(entries).some(m => /handwritten public API/u.test(m)), label);
  }
});

function libraryFindings(root, implementation, extra = []) {
  const files = new Map([
    ["schema.proto", "message Transfer { string account_id = 1; uint64 amount = 2; }"],
    ["Cargo.toml", '[package]\nname="store"\nversion="0.1.0"\nedition="2024"\n[features]\nship=[]\ntrace=[]'],
    ["src/lib.rs", root],
    ["src/engine.rs", implementation],
    ...extra,
  ]);
  const messages = [];
  assertProtobufSources({
    trackedFiles: new Set(files.keys()), readText: path => files.get(path), fail: m => messages.push(m),
  });
  return messages.join("\n");
}

test("inactive Rust items are distinct from exports in every feature combination", () => {
  const policy = "/* π */ pub struct RetryPolicy { pub attempts: u32 }";
  const ship = '#[cfg(feature = "ship")] ';
  const local = '#[cfg(not(feature = "ship"))] ';
  for (const condition of [ship, local]) {
    assert.equal(libraryFindings(condition + "mod engine;", policy), "");
    assert.equal(libraryFindings("mod engine;", condition + policy), "");
    assert.equal(libraryFindings("mod engine;", "pub struct Engine; impl Engine { " +
      condition + "pub fn attempt(&self) {} }"), "");
    const expose = condition + '#[cfg(feature="trace")] pub use engine::RetryPolicy;';
    for (const [root, item] of [["mod engine; " + expose, condition + policy],
      [condition + "mod engine; " + expose, policy]]) {
      const report = libraryFindings(root, item);
      assert.match(report, /engine\.rs.*handwritten public API/u);
      assert.doesNotMatch(report, /insufficient compiler evidence/u);
    }
    assert.match(libraryFindings("mod engine;", condition + "pub struct Transfer;"), /contract type/u);
    assert.match(libraryFindings("mod engine;", condition +
      "pub struct Copy { account_id: String, amount: u64 }"), /field set/u);
  }
  const mixed = ship + "pub fn gated() {} pub fn permanent() {}";
  assert.match(libraryFindings("mod engine; " + local + "pub use engine::permanent;", mixed),
    /engine\.rs.*handwritten public API/u);
  // Rewriting a visibility inside macro input can select a different arm.
  // Neither a missing item nor a private expansion certifies that other arm.
  for (const macro of [
    "macro_rules! api { (pub) => {pub fn run() {}}; ($v:vis) => {} } api!(pub);",
    "macro_rules! api { ($v:vis) => {$v fn run() {}}; } api!(pub);",
  ]) {
    assert.match(libraryFindings("mod engine; " + ship + "pub use engine::run;", macro),
      /insufficient compiler evidence/u);
  }
  // An inactive first configuration must not hide a broken second build.
  assert.match(libraryFindings(ship + "mod engine;", "pub fn check(_: Unknown) {}"),
    /insufficient compiler evidence/u);
});

test("unresolved Rust paths block privacy proofs without inventing shared inclusions", () => {
  const dynamic = ['other/src/lib.rs', 'macro_rules! inputs { () => {\ninclude!(env!("SOURCE")); }; }'];
  const root = "mod engine;";
  const candidate = "pub struct Engine;";
  const reason = /unresolved Rust module or inclusion at "other\/src\/lib\.rs":2/u;
  const uncertain = libraryFindings(root, candidate, [dynamic]);
  assert.match(uncertain, reason);
  assert.doesNotMatch(uncertain, /shared across multiple/u);
  const both = libraryFindings(root + ' #[path="engine.rs"] pub mod api;', candidate, [dynamic]);
  assert.match(both, reason);
  assert.match(both, /shared across multiple/u);
  assert.equal(libraryFindings(root, candidate), "");
});

test("test-only Rust modules cannot change the visibility of production code", () => {
  const policy = "pub struct RetryPolicy { pub attempts: u32 }";
  const support = '#[cfg(unix)] pub fn setup() { let _ = include_str!("../../fixture.txt"); }';
  const helper = [["src/checks.rs", support]];
  const test = "mod engine; #[cfg(test)] mod checks";
  assert.equal(libraryFindings(test + ";", policy, helper), "");
  assert.equal(libraryFindings(test + " { " + support + " }", policy), "");
  assert.equal(libraryFindings("mod engine;", policy + " #[cfg(test)] mod cases { pub struct Stub; }"), "");
  for (const root of [
    'mod engine; #[cfg(any(test, feature = "ship"))] mod checks;',
    test + '; #[path="checks.rs"] pub mod runtime;',
  ]) assert.match(libraryFindings(root, policy, helper), /insufficient compiler evidence/u);
  assert.match(libraryFindings(test + " { pub struct Transfer; }", policy), /contract type/u);
  assert.match(libraryFindings(test + " { fn parse() { serde_json::from_slice(bytes); } }", policy),
    /handwritten JSON/u);
  assert.match(libraryFindings(test + " { pub fn stub() {} } pub fn endpoint() {}", policy),
    /handwritten public API/u);
  const wrapper = "macro_rules! api { (#[$m:meta] mod $name:ident $body:tt) => { pub mod $name $body }; }";
  const invocation = "api!(#[cfg(test)] mod service { pub fn endpoint() {} });";
  assert.match(libraryFindings("mod engine; " + wrapper + invocation, policy), /handwritten public API/u);
});

test("abstract associated types leave trait ownership and concrete models governed", () => {
  const abstract = "trait Transport { type Request; type Response; }";
  assert.equal(libraryFindings(abstract, ""), "");
  assert.match(libraryFindings("pub " + abstract, ""), /handwritten public API/u);
  assert.match(libraryFindings(abstract + " struct Request;", ""), /contract type/u);
  assert.match(libraryFindings(abstract + " type Response = String;", ""), /contract type/u);
  assert.match(libraryFindings("trait T { type Request = String; }", ""), /contract type/u);
  assert.match(libraryFindings("extern \"C\" { type Request; }", ""), /contract type/u);
});

test("conflicting Rust and schema representations still require ownership evidence", () => {
  const messages = [
    ["contact.proto", "package contacts;\nmessage Entry { string key = 1; string value = 2; }"],
    ["metadata.proto", "package index;\nmessage Pair { string key = 1; string value = 2; }"],
    ["state.proto", "enum State { STATE_UNSPECIFIED = 0; STATE_READY = 1; }"],
  ];
  function scan(source, schemas = messages) {
    const files = new Map([...schemas, ["engine.rs", source]]);
    const collector = createDiagnosticCollector();
    const failures = [];
    assertProtobufSources({
      trackedFiles: new Set(files.keys()), readText: p => files.get(p), collector, fail: m => failures.push(m),
    });
    assert.ok(failures.length);
    const matches = collector.all().filter(d => d.rule === "CONTRACT-001");
    assert.ok(matches.length);
    assert.ok(matches.every(d => d.severity === "error"));
    return matches;
  }
  const native = "struct Row { key: Vec<u8>, value: Encoded }";
  for (const visibility of ["", "pub(crate) ", "pub "]) {
    const [record] = scan(visibility + native);
    assert.equal(record.classification, "insufficient-verification-evidence");
    assert.match(record.message, /contact\.proto:2, metadata\.proto:2/u);
    assert.equal(record.authoritativeSource, null);
    assert.deepEqual(scan(visibility + native, [...messages].reverse()), [record]);
    const [token] = scan(visibility + "struct Entry(Vec<u8>);");
    assert.equal(token.authoritativeSource, "contact.proto");
    assert.equal(token.classification, "insufficient-verification-evidence");
    const [copy] = scan(visibility + "struct Copy { value: String, key: String }");
    assert.equal(copy.classification, "policy-violation");
    const [exact] = scan(visibility + "struct Entry { key: Vec<u8>, value: String }");
    assert.equal(exact.classification, "policy-violation");
  }
  assert.equal(scan("enum State { Cache, Remote }")[0].authoritativeSource, "state.proto");
  assert.equal(scan("enum State { Ready }")[0].classification, "policy-violation");
  assert.equal(scan("struct Entry { foreign: bool }")[0].authoritativeSource, "contact.proto");
  assert.equal(scan("struct Entry { value: String }")[0].classification, "policy-violation");
  const variant = [["data.proto", "message Mode { oneof value { string name = 1; int32 id = 2; } }"]];
  assert.equal(scan("enum Mode { Name(String), Id(i32) }", variant)[0].classification, "policy-violation");
  const matching = [...messages, ["other.proto", "message Bytes { bytes key = 1; bytes value = 2; }"]];
  assert.equal(scan(native, matching)[0].classification, "policy-violation");
  const service = [...messages, ["rpc.proto", "service LedgerService {}"]];
  const adapter = "struct RuntimeService { context: Context } impl LedgerService for RuntimeService {}";
  const [role] = scan(adapter, service);
  assert.equal(role.classification, "insufficient-verification-evidence");
  assert.equal(role.rootCause, "unverified-service-role");
  assert.match(role.message, /generated trait binding/u);
  assert.equal(scan("struct LedgerService { ctx: Context }", service)[0].classification, "policy-violation");
  assert.equal(scan("trait RemoteService {}", service)[0].classification, "policy-violation");
  assert.ok(scan("struct RuntimeService { key: String, value: String }", service).some(
    d => d.classification === "policy-violation" && d.message.includes("field set")));
  assert.match(diagnostics("engine.rs", "pub " + adapter).join(), /handwritten public API/u);

  const settings = "struct QueueOptions { jobs: usize, retry: bool }";
  for (const visibility of ["", "pub(super) ", "pub(crate) "]) {
    const [unresolved] = scan(visibility + settings);
    assert.equal(unresolved.classification, "insufficient-verification-evidence");
    assert.equal(unresolved.rootCause, "unverified-options-role");
    assert.match(unresolved.message, /Options suffix alone/u);
    const named = [["settings.proto", "message QueueOptions { bool retry = 1; }"]];
    assert.equal(scan(visibility + settings, named)[0].classification, "policy-violation");
    const copy = scan(visibility + "struct LocalOptions { key: String, value: String }");
    assert.equal(copy.length, 1);
    assert.equal(copy[0].classification, "policy-violation");
    assert.match(copy[0].message, /field set/u);
  }
  assert.equal(scan("pub " + settings)[0].classification, "policy-violation");
  assert.match(diagnostics("engine.rs", "#[derive(Serialize)] " + settings).join(), /handwritten JSON/u);
});

test("only an isolated symbolic proof witness can disambiguate incompatible protobuf fields", () => {
  const guard = "#[cfg(kani)] mod witness;";
  const proof = [
    "pub(crate) struct Inputs { first: u8, second: u8 }",
    "impl Inputs {",
    "  fn symbolic() -> Self { let [first, second] = kani::any(); Self { first, second } }",
    "  fn check(&self) { assert!(self.first <= self.second); }",
    "}",
  ].join("\n");
  function scan(root = guard, body = proof, extra = []) {
    const files = new Map([
      ["schema.proto", "message Pair { bytes first = 1; bytes second = 2; }"],
      ["src/lib.rs", root], ["src/witness.rs", body], ...extra,
    ]);
    const errors = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      fail: reason => errors.push(reason) });
    return errors.join("\n");
  }
  assert.equal(scan(), "");
  for (const root of [
    "mod witness;", "#[cfg(any(kani, unix))] mod witness;", "wrap!{" + guard + "}",
    guard + ' #[path = "witness.rs"] mod other;', guard + ' include!(env!("MODULE"));',
  ]) assert.match(scan(root), /duplicate contract field set/u, root);
  assert.match(scan(guard, proof, [["other/src/lib.rs", 'include!("../../src/witness.rs");']]), /duplicate contract field set/u);
  for (const body of [
    proof.replaceAll("Inputs", "Pair"), proof.replaceAll("u8", "Vec<u8>"),
    proof.replace("kani::any", "read"), proof.replace("assert!", "consume!"),
    proof.replace("impl Inputs", "impl Unrelated"), proof.replace("pub(crate)", "pub"),
  ]) assert.match(scan(guard, body), /duplicate contract field set/u);
  assert.match(scan(guard, proof + "\nfn store() { serde_json::to_string(&1); }"), /handwritten JSON/u);
});

test("bounded generated Rust indexing preserves late modules, attributes and dynamic inclusions", () => {
  const root = "src/lib.rs";
  const body = "const _: () = ();\n".repeat(72_000);
  function inspect(source, verified = true) {
    const files = new Map([[root, source], ["src/check.rs", ""], ["src/real.rs", ""]]);
    const trackedFiles = new Set(files.keys());
    const readText = path => files.get(path);
    return rustSourceGraph({
      trackedFiles, readText, cargo: cargoManifestReader(trackedFiles, readText),
      generated: verified ? new Set([root]) : new Set(),
    }, (_path, message) => assert.fail(message));
  }
  const module = '#[cfg(test)] #[path = "check.rs"] mod helper;';
  const graph = inspect(body + module + 'include!("real.rs");');
  assert.ok(graph.tests.has("src/check.rs"));
  assert.ok(graph.inclusions.get("src/real.rs").some(edge => edge.parent === root && !edge.test));
  assert.ok(!inspect(module + body + 'include!("check.rs");').tests.has("src/check.rs"));
  assert.equal(inspect(body + "include!(unknown!());").unverified.file, root);
  assert.throws(() => inspect(body + module, false), /token limit/u);
  assert.throws(() => inspect("mod nested {" + body + "}"), /token limit/u);
  assert.throws(() => inspect(body + 'include!("'), /unterminated/u);
});

test("only fixed input slices in exclusively symbolic Rust proofs are fixtures", () => {
  const guard = "#[cfg(kani)] mod witness;";
  const proof = [
    "#[kani::proof] #[kani::unwind(40)] fn malformed() {",
    '  const PREFIX: &[u8] = br#"{"hash":{"message":""#;',
    "  let value: u8 = kani::any();",
    "  let mut request = [value; PREFIX.len()];",
    "  request.copy_from_slice(PREFIX);",
    "  assert!(reject(&request));",
    "}",
  ].join("\n");
  function scan(body, root = guard, extra = []) {
    const files = new Map([["schema.proto", "message Request {}"], ["src/lib.rs", root],
      ["src/witness.rs", body], ...extra]);
    const errors = [];
    assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      fail: reason => errors.push(reason) });
    return errors.join("\n");
  }
  assert.equal(scan(proof), "");
  assert.equal(scan(proof.replace("#[kani::unwind(40)]", "")), "");
  for (const invalid of [
    proof.replace("fn malformed", "pub fn malformed"), proof.replace("assert!", "consume!"),
    proof.replace("kani::any", "read"), proof.replace("kani::proof", "test"),
    proof.replace("copy_from_slice", "write"), proof.replace("assert!", "send(PREFIX); assert!"),
    proof.replace("assert!", "serde_json::to_vec(&request); assert!"), "wrap!{" + proof + "}",
    proof + '\nconst OTHER: &[u8] = br#"{"field":1}"#;',
  ]) assert.match(scan(invalid), /handwritten JSON/u, invalid);
  assert.match(scan(proof, "mod witness;"), /handwritten JSON/u);
  assert.match(scan(proof, guard, [["other/src/lib.rs", 'include!("../../src/witness.rs");']]), /handwritten JSON/u);
});

test("Kotlin byte encoders and Kotlin JSON serializers receive distinct checks", () => {
  const encode = "Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)";
  const imported = "import java.util.Base64\n";
  const scan = body => diagnostics("src/Encoding.kt", body).join();
  assert.equal(scan(imported + encode), "");
  assert.equal(scan(imported + "private fun method(): java.lang.reflect.Method = ref\n" + encode), "");
  assert.match(scan(imported + "private fun method(java: Injected) = java.util." + encode), /handwritten JSON/u);
  assert.equal(scan("java.util." + encode), "");
  assert.equal(scan(imported + "Base64.getEncoder().encodeToString(bytes)"), "");
  for (const invalid of [
    encode, "import protocol.Base64\n" + encode, imported + "val Base64 = codec\n" + encode,
    "val java = injected\njava.util." + encode, imported + "other." + encode, "other.java.util." + encode,
    imported + encode.replace("getUrlEncoder", "getJsonEncoder"), imported + encode + "\nJson.encodeToString(data)",
    imported + encode.replace("bytes", "serializer.encodeToString(data)"),
  ]) assert.match(scan(invalid), /handwritten JSON/u, invalid);
});

function kotlinFindings(path, source, extras) {
  const files = new Map([["api.proto", "message Payment { string owner_id = 1; uint32 amount = 2; }"],
    [path, source], ...extras]);
  const collector = createDiagnosticCollector();
  assertProtobufSources({ trackedFiles: new Set(files.keys()), readText: key => files.get(key),
    collector, fail: () => {} });
  return collector.all().filter(d => d.file === path).map(d => d.rule);
}

test("Kotlin class literals neither declare an API nor change the scope of the next declaration", () => {
  const source = 'internal val marker = Thing::class.java\n';
  assert.deepEqual(diagnostics("src/main/kotlin/Name.kt", source), []);
  assert.ok(diagnostics("src/main/kotlin/Name.kt", source + "class Visible").length);
});

test("Kotlin protected helpers require actual test subclasses and no production callers", () => {
  const root = "lib/src/test/kotlin/";
  const base = "package demo\nabstract class Helpers { protected val samples = 1\nprotected fun item() = samples }";
  const suite = "package demo\nimport kotlin.test.Test\nclass Suite : Helpers() { @Test fun example() { check(item() == 1) } }";
  const scan = (source = base, consumer = suite, extra = []) => kotlinFindings(root + "Helpers.kt", source,
    [[root + "Suite.kt", consumer], ...extra]);
  assert.deepEqual(scan(), []);
  for (const invalid of [suite.replace("@Test", ""), suite.replace("kotlin.test", "custom"),
    suite.replace("demo", "other"), suite.replace("Helpers()", "Other()")]) {
    assert.ok(scan(base, invalid).includes("CONTRACT-002"), invalid);
  }
  for (const extra of [["lib/src/main/java/Other.java", "class App extends Helpers {}"],
    ["lib/src/main/kotlin/Other.kt", "class App : Helpers() {}"],
    ["lib/build.gradle.kts", 'sourceSets.main.kotlin.srcDir("src/test/kotlin")']]) {
    assert.ok(scan(base, suite, [extra]).includes("CONTRACT-002"));
  }
  assert.ok(scan(base + "\nfun library() = 1").includes("CONTRACT-002"));
  assert.ok(scan(base.replace("protected fun", "public fun")).includes("CONTRACT-002"));
  assert.ok(scan(base.replace("protected fun", "protected external fun")).includes("CONTRACT-002"));
  assert.ok(scan(base.replace("= samples", "= JSONObject(text)")).includes("CONTRACT-003"));
  assert.ok(scan(base.replace("protected val samples = 1",
    "protected data class Payment(val ownerId: String, val amount: Int)")).includes("CONTRACT-001"));
});

test("Android instrumentation requires a registered component and a direct bundled asset read", () => {
  const path = "app/src/runtimeTest/kotlin/Suite.kt";
  const manifest = '<manifest xmlns:android="http://schemas.android.com/apk/res/android"> <application /> ' +
    '<instrumentation android:name=".Suite" android:targetPackage="demo" /> </manifest>';
  const build = 'plugins { id("com.android.application") }\nandroid { namespace = "demo"\n' +
    'defaultConfig { applicationId = "demo" }\nsourceSets.named("main") { kotlin.directories.add("src/runtimeTest/kotlin") } }';
  const source = `package demo
import android.app.Instrumentation
import org.json.JSONObject
class Suite : Instrumentation() {
  override fun onCreate(arguments: Bundle) { start() }
  override fun onStart() {
    val text = targetContext.assets.open("vectors.json").bufferedReader().use { it.readText() }
    val cases = JSONObject(text).getJSONArray("cases")
    finish(Activity.RESULT_OK, Bundle())
  }
}`;
  const root = createTrackedFixture();
  mkdirSync(join(root, path, ".."), { recursive: true });
  mkdirSync(join(root, "app/src/main"), { recursive: true });
  writeFileSync(join(root, path), source.replace("finish(", "check(true)\n    finish("));
  writeFileSync(join(root, "app/build.gradle.kts"), build);
  const policy = { roots: ["app"], configuration: { files: [{ path: "app/build.gradle.kts", required: ["namespace"] }] },
    verification: verificationPolicy(["format", "static-analysis", "compile", "test"]) };
  const run = xml => {
    writeFileSync(join(root, "app/src/main/AndroidManifest.xml"), xml);
    execFileSync("git", ["add", "app"], { cwd: root });
    return runTrackedFixtureScript(root, `context.assertKotlinSourcePolicy(${JSON.stringify(policy)});`);
  };
  const valid = run(manifest);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(run(manifest.replace(".Suite", ".Other")).stderr, /terminating Kotlin operation/u);
  const scan = (file = source, gradle = build, xml = manifest) => kotlinFindings(path, file,
    [["app/build.gradle.kts", gradle], ["app/src/main/AndroidManifest.xml", xml]]);
  assert.deepEqual(scan(), []);
  for (const result of [scan(source, build, manifest.replace(".Suite", ".Other")),
    scan(source, build.replace("com.android.application", "com.android.library")),
    scan(source, build.replace("runtimeTest", "other")), scan(source.replace("onStart", "run"))]) {
    assert.ok(result.includes("CONTRACT-002"));
    assert.ok(result.includes("CONTRACT-003"));
  }
  assert.ok(scan(source.replace("JSONObject(text)", "JSONObject(input)")).includes("CONTRACT-003"));
  assert.ok(scan(source.replace("targetContext.assets", "request.assets")).includes("CONTRACT-003"));
  assert.ok(scan(source + "\nclass Api").includes("CONTRACT-002"));
  assert.ok(scan(source + "\nfun encode() = JSONObject(input)").includes("CONTRACT-003"));
});

test("Kotlin raw strings keep content quotes and expose all subsequent declarations", () => {
  for (const count of [3, 4, 5, 6, 7, 1024]) {
    const source = 'private val text = """test' + '"'.repeat(count) + '\nclass Visible\nprivate val next = "end"';
    const tokens = tokenize(source, "kt", (line, message) => assert.fail(String(line) + message));
    assert.equal(tokens[4].literal, "test" + '"'.repeat(count - 3));
    assert.equal(tokens[5].value, "class");
    assert.equal(tokens[5].line, 2);
    assert.equal(tokens.at(-1).literal, "end");
    assert.match(diagnostics("src/main/kotlin/Source.kt", source).join(), /handwritten public API/u);
  }
  const pair = 'private val text = listOf(""""k":"$a"""",\n """"k":"$b"""")';
  assert.equal(diagnostics("src/main/kotlin/Source.kt", pair).filter(s => s.includes("handwritten JSON")).length, 2);
  assert.match(diagnostics("src/main/kotlin/Source.kt", 'private val text = """a""').join(), /unterminated literal/u);
});

test("only a negative test assertion may consume a protected fixture mutation", () => {
  const path = "lib/src/test/kotlin/";
  const source = [
    "package demo", "abstract class Cases {",
    "    protected fun mutate(text: String, value: String): String {",
    '        return text.replace(""""id":"$previous"""",',
    '            """"id":"${change(value)}"""",)',
    "    }", "}",
  ].join("\n");
  const suite = `package demo
import kotlin.test.Test
import kotlin.test.assertFailsWith
class Suite : Cases() {
    @Test fun reject() {
        assertFailsWith<InvalidInput> { Service.parse(mutate(vector.text, value)) }
    }
}`;
  const scan = (base, consumer) => kotlinFindings(path + "Cases.kt", base, [[path + "Suite.kt", consumer]]);
  assert.deepEqual(scan(source, suite), []);
  for (const consumer of [
    suite.replace("kotlin.test.assertFailsWith", "other.assertFailsWith"),
    suite.replace("assertFailsWith<InvalidInput>", "run"), suite.replace("Service.parse", "val saved = Service.parse"),
    suite.replace("mutate(vector.text, value)", "vector.text"), suite.replace("    @Test", "    fun copy() = mutate(a,b)\n    @Test"),
    suite.replace("    @Test", "    fun assertFailsWith() {}\n    @Test"),
  ]) assert.ok(scan(source, consumer).includes("CONTRACT-003"), consumer);
  for (const base of [
    source.replace("text.replace", "payload.replace"), source.replace('"id"', '"key"'),
    source.replace("return text.replace", "return builder(text.replace"),
    source.replace("return text.replace", "val parsed = JSONObject(text)\n        return text.replace"),
    source.replace("protected fun", "public fun"),
  ]) assert.ok(scan(base, suite).includes("CONTRACT-003"), base);
});
