// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  detectRustUncheckedIndexing, detectUnboundedRustAllocations, detectUnguardedFfiBoundaries,
  verifyCargoPanicSafetyConfig, verifyPanicSafetyPolicy,
} from "../scripts/panic-safety.mjs";
import {
  verifyPerformanceBaseline, verifyResourceBounds, verifySensitiveMemoryHandling,
} from "../scripts/resource-guarantees.mjs";

test("Rust fallible reserve must dominate resize of the same local and exact length", () => {
  const check = source => detectUnboundedRustAllocations("lib.rs", source + "\nb.resize(n, 0);");
  assert.deepEqual(check("b\n.try_reserve_exact(n)\n.map_err(|_| Fault::Allocation)?;"), []);
  const measured = "b.try_reserve_exact(data.len()).map_err(|_| Fault::Allocation)?; b.resize(data.len(), 0);";
  assert.deepEqual(detectUnboundedRustAllocations("lib.rs", measured), []);
  assert.equal(detectUnboundedRustAllocations("lib.rs", measured.replace("data.len()", "other.len()")).length, 1);
  for (const prefix of [
    "b.try_reserve(n_plus_one)?;", "b.try_reserve(n);", "ab.try_reserve_exact(n)?;",
    "if ok { b.try_reserve(n)?; }", "b.try_reserve(n)?; n = new_len;",
    "let _ = b.try_reserve(n);", "b.try_reserve(n)?; b = Vec::new();",
  ]) assert.equal(check(prefix).length, 1, prefix);
  assert.equal(detectUnboundedRustAllocations("lib.rs", "b.resize(1, 0); b.resize(n, 0);").length, 1);
});

test("slice types, indexing expressions, and Rust FFI guard calls remain distinguishable", () => {
  const rust = "fn f<'a>(d: &'a mut [u8]) { vec[*n]; d\\n[i]; }".replace("\\n", "\n");
  assert.deepEqual(detectRustUncheckedIndexing("lib.rs", rust).map(d => d.symbol), ["vec", "d"]);
  const ffi = body => detectUnguardedFfiBoundaries("ffi.rs", `pub unsafe extern "C" fn execute() { ${body} }`);
  assert.equal(ffi("ffi_guard(|| work())").length, 0);
  assert.equal(ffi("let catch_unwind_ignored = false; work()").length, 1);
  assert.equal(ffi("work(); with_ffi_guard(|| 0)").length, 1);
  assert.equal(detectRustUncheckedIndexing("lib.rs", "get_bytes()?[n]").length, 1);
  for (const guarded of [
    "ffi_guard(|| { call(a, b) }).code()",
    "return std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || work())).unwrap_or(-1);",
    "match catch_unwind(|| work()) { Ok(value) => value, Err(_) => -1 }",
    "let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| { work(); }));",
    "std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work())).unwrap_or(false)",
    "std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work())).unwrap_or(std::ptr::null_mut())",
  ]) assert.deepEqual(ffi(guarded), []);
  for (const unguarded of [
    "ffi_guard(|| 0); work()", "ffi_guard(|| 0, work())", "ffi_guard(|| 0).unwrap()",
    "catch_unwind(|| work()).unwrap_or(fallback())", "ffi_guard(|| { work(); }",
    "match catch_unwind(|| work()) { Ok(x) => x, Err(_) => panic!() }",
    "catch_unwind(AssertUnwindSafe(|| 0).run())",
    "let _ = catch_unwind(|| { work(); }); extra();",
  ]) assert.equal(ffi(unguarded).length, 1, unguarded);
});

test("panic settings come from parsed Cargo tables including per-package overrides", () => {
  const check = cargoTomlText => verifyCargoPanicSafetyConfig({ cargoTomlText });
  const valid = `[workspace.lints.clippy]
unwrap_used = { level = 'deny', priority = 1 }
expect_used = "forbid"
"panic" = "deny"
indexing_slicing.level = 'deny'
[profile.release]
overflow-checks = true`;
  assert.equal(check(valid).ok, true);
  const literal = 'description = """\n' + valid + '\n"""\n';
  assert.equal(check(literal).diagnostics.length, 5);
  assert.equal(check(valid.replace("level =", "ignored_level =")).diagnostics.length, 1);
  assert.equal(check(valid + "\noverflow-checks = true").ok, false);
  const overridden = check(valid + '\n[profile.release.package."*"]\noverflow-checks = false');
  assert.deepEqual(overridden.diagnostics.map(d => d.rule), ["SAFETY-003"]);
});

test("unrelated Cargo sections and inactive fuzz text cannot satisfy panic evidence", () => {
  const text = '[package.metadata]\nunwrap_used = "deny"\n[profile.release]\n  [other]\noverflow-checks = true';
  const result = verifyCargoPanicSafetyConfig({ cargoTomlText: text });
  assert.equal(result.diagnostics.length, 5);
  const missing = verifyPanicSafetyPolicy({
    trackedFiles: new Set(["fuzz.rs"]),
    readText: () => "// fuzz_target!(|data| {});",
    fuzzTargets: [{ path: "fuzz.rs" }],
  });
  assert.deepEqual(missing.diagnostics.map(d => d.rule), ["SAFETY-001", "EVIDENCE-002"]);
});

test("resource ceilings need measurable finite values and type-specific wipe evidence", () => {
  const trackedFiles = new Set(["lib.rs"]);
  for (const expr of ["unknown()", "0", "1 << 60", "16 * 1024"]) {
    assert.equal(verifyResourceBounds({
      trackedFiles, readText: () => `const MAX: usize = ${expr};`,
      bounds: [{ path: "lib.rs", constant: "MAX", maxAllowedValue: 8192 }],
    }).ok, false);
  }
  assert.equal(verifySensitiveMemoryHandling({
    trackedFiles, sensitiveTypes: [{ name: "Key", path: "lib.rs" }],
    readText: () => "struct Key([u8; 32]); struct Other(Zeroizing<Vec<u8>>);",
  }).ok, false);
});

test("missing or invalid performance data cannot satisfy an allocation budget", () => {
  const baseline = { schema: 1, operations: { parse: { baselineNs: 30, maxRegressionPct: 0, maxAllocations: 0 } } };
  const check = parse => verifyPerformanceBaseline({ baseline, measured: { parse } }).ok;
  assert.equal(check({ measuredNs: 30, allocations: 0 }), true);
  assert.equal(verifyPerformanceBaseline({ baseline }).ok, false);
  for (const invalid of [-1, NaN, Infinity, null, undefined]) {
    assert.equal(check({ measuredNs: 1, allocations: invalid }), false);
    assert.equal(check({ measuredNs: invalid, allocations: 0 }), false);
  }
});

test("sensitive Rust storage requires an owner or cleanup covering the actual fields", () => {
  const check = source => verifySensitiveMemoryHandling({
    trackedFiles: new Set(["lib.rs"]), sensitiveTypes: [{ name: "Key", path: "lib.rs" }],
    readText: () => source,
  }).ok;
  const marker = "impl ZeroizeOnDrop for Key {}";
  const plain = "struct Key([u8; 32]);";
  const drop = "impl Drop for Key { fn drop(&mut self) { self.zeroize(); } }";
  for (const source of [
    "struct Key(Zeroizing<[u8; 32]>);",
    "#[cfg(test)] mod tests {} pub mod model { #[repr(transparent)] pub struct Key(Zeroizing<Vec<u8>>); }",
    "struct Key { value: secrecy::SecretBox<Vec<u8>> }",
    "#[derive(ZeroizeOnDrop)] " + plain,
    plain + drop + "impl Zeroize for Key { fn zeroize(&mut self) { self.0.zeroize(); } }",
    plain + "impl Drop for Key { fn drop(&mut self) { self.0.zeroize(); } }",
  ]) assert.equal(check(source), true, source);
  for (const source of [
    "#[cfg(test)] #[derive(ZeroizeOnDrop)] " + plain,
    "mod nested { #[cfg_attr(test, cfg(any()))] struct Key(Zeroizing<Vec<u8>>); }",
    "macro_rules! unused { () => { struct Key(Zeroizing<Vec<u8>>); } }",
    plain + "#[cfg(test)] impl Drop for Key { fn drop(&mut self) { self.0.zeroize(); } }",
    plain + drop + "#[cfg(any())] impl Zeroize for Key { fn zeroize(&mut self) { self.0.zeroize(); } }",
    "struct Key { data: Option<Vec<u8>> } #[cfg(test)] fn wipe(v: &mut Key) { zeroize_option(&mut v.data); }",
    plain + marker,
    plain + marker + drop,
    plain + "impl Drop for Key { fn drop(&mut self) { return; self.0.zeroize(); } }",
    "struct Key { first: Zeroizing<Vec<u8>>, second: Vec<u8> }",
    "struct Key(ManuallyDrop<Zeroizing<Vec<u8>>>);",
    "#[derive(ZeroizeOnDrop)] struct Key { #[zeroize(skip)] raw: Vec<u8> }",
    "struct Key { data: Option<Vec<u8>> } fn wipe(v: &mut Key) { return; zeroize_option(&mut v.data); }",
  ]) assert.equal(check(source), false, source);
});

test("resource ceilings require a unique complete expression and a finite policy limit", () => {
  const check = (source, maxAllowedValue = 100, path = "limits.rs") => verifyResourceBounds({
    trackedFiles: new Set([path]), readText: () => source, bounds: [{ path, constant: "MAX", maxAllowedValue }],
  }).ok;
  assert.ok(check("const MAX: usize = 0x10usize *\n 4;"));
  assert.ok(check("const MAX: usize = 1_u32 << 6;"));
  assert.ok(check("export const MAX: number = 100;", 100, "limits.ts"));
  assert.ok(check("export const MAX = 10\nexport const OTHER = 200", 100, "limits.ts"));
  assert.ok(check("let MAX = 10\nlet OTHER = 200", 100, "limits.swift"));
  assert.ok(check("const val MAX = 10\nconst val OTHER = 200", 100, "Limits.kt"));
  assert.equal(check("const MAX = 1\n + 200", 100, "limits.ts"), false);
  assert.equal(check("const MAX = 1 << 31", 2 ** 32, "limits.ts"), false);
  for (const source of [
    "const MAX: usize = 1\n + 200;", "const MAX: usize = _1;", "let MAX = 1;",
    "const MAX: usize = 1; mod inner { const MAX: usize = 200; }",
    "const MAX: usize = 0xFFFF_FFFF_FFFF_FFFF;", "const MAX: usize = 1 << 63;",
  ]) assert.equal(check(source), false, source);
  assert.equal(check("const MAX: usize = 1;", null), false);
  assert.equal(check('const note = "const MAX = 1;";', 100, "limits.ts"), false);
});

test("wiping evidence belongs to the declared storage and covers complete buffers", () => {
  const check = (path, source) => verifySensitiveMemoryHandling({
    trackedFiles: new Set([path]), readText: () => source, sensitiveTypes: [{ path, name: "Key" }],
  }).ok;
  assert.ok(check("key.rs", "#[derive(Clone)] struct Other; struct Key(Zeroizing<Vec<u8>>);"));
  assert.ok(check("key.ts", "class Key { value: Uint8Array; clear() { this.value.fill(0); } }"));
  assert.ok(check("key.ts", "type Key = Uint8Array; function erase(key: Key) { key.fill(0); }"));
  assert.ok(check("Key.kt", "class Key(val value: ByteArray) { fun erase() { value.fill(0) } }"));
  assert.ok(check("Key.swift", "class Key { var value: Data; deinit { clearOwned(&self.value) } }"));
  assert.ok(check("Key.swift", "class Key { var value: Data; deinit { clearBytes(buffer: &self.value) } }"));
  assert.equal(check("Key.swift", "class Key { var value: Data; deinit { clearBytes(buffer: &other.value) } }"), false);
  for (const call of [
    "other.fill(0)", "return; this.value.fill(0)", "this.value.fill(0, 0, 1)", "if (enabled) this.value.fill(0)",
    "this.value?.fill(0)", "const note = 'this.value.fill(0)'", "this.value.fill(1)",
  ]) assert.equal(check("key.ts", `class Key { value: Uint8Array; clear() { ${call}; } }`), false, call);
  assert.equal(check("key.ts", "class Key { a: Uint8Array; b: Uint8Array; clear() { this.a.fill(0); } }"), false);
  const pair = "interface Key { a: Uint8Array; b: Uint8Array; }";
  assert.ok(check("key.ts", pair + "function wipe(key: Key) { key.a.fill(0); key.b.fill(0); }"));
  assert.equal(check("key.ts", pair + "function wipe(key: Key) { key.a.fill(0); }"), false);
  assert.equal(check("key.ts", "class Key { constructor(private a: Uint8Array) {} wipe() { this.b.fill(0); } }"), false);
  assert.equal(check("key.ts", "class Key {} class Other { clear() { this.bytes.fill(0); } }"), false);
  assert.equal(check("Key.swift", "class Key {} class Other { deinit { clearOwned(&self.value) } }"), false);
  assert.equal(check("Key.kt", "class Key {} class Other { fun erase() { value.fill(0) } }"), false);
});
