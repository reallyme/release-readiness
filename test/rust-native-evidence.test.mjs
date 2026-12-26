// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";
import { declarationIndex, matchingSite, projectionImport } from "../scripts/rust-native-declarations.mjs";

test("borrowed fetch metadata remains local without exempting private request contracts", () => {
  const handler = `use worker::{event, Env, Request, Response, Result};
    struct LocalRequest { site: Option<String>, host: Option<String> }
    #[event(fetch)]
    async fn receive(input: Request, env: Env, _: worker::Context) -> Result<Response> {
        let facts = LocalRequest {
            site: input.headers().get("Origin").ok().flatten(),
            host: input.url().ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase)),
        };
        let result = forward(input, env).await?;
        finish(result, &facts)
    }
    fn finish(response: Response, ctx: &LocalRequest) -> Result<Response> {
        apply_policy(response, ctx.site.as_deref(), ctx.host.as_deref())
    }`;
  function inspect(body, declaration = "message Other {}") {
    const files = new Map([["schema.proto", 'syntax = "proto3"; ' + declaration], ["adapter.rs", body]]);
    const errors = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: error => errors.push(error),
    }, new Set());
    return errors.join("\n");
  }
  assert.equal(inspect(handler), "");
  assert.equal(inspect(handler.replaceAll("LocalRequest", "SavedRequest").replaceAll("facts", "snapshot")), "");
  assert.match(inspect(handler, "message LocalRequest {}"), /contract type/u);
  assert.match(inspect(handler, "message Stored { string site = 1; string host = 2; }"), /contract field set/u);
  for (const changed of [
    handler.replace("struct Local", "pub struct Local"),
    handler.replace("struct Local", "#[derive(Serialize)] struct Local"),
    handler.replace("site: Option", "pub site: Option"),
    handler.replace("use worker", "use imitation"),
    handler.replace("event(fetch)", "event(scheduled)"),
    handler.replace("let facts", "#[cfg(feature = \"preview\")] let facts"),
    handler.replace("let facts", "let finish = other; let facts"),
    handler + " mod worker {}",
    handler.replace("let facts", "let input = other(); let facts"),
    handler.replace("input.headers()", "body.headers()"),
    handler.replace("input.headers().get", "input.body().get"),
    handler.replace("let result", "store(&facts); let result"),
    handler.replace("finish(result, &facts)", "other(result, &facts)"),
    handler.replace("finish(result, &facts)", "Ok(result)"),
    handler.replace("apply_policy", "forward_to_store(ctx); apply_policy"),
    handler.replace("fn finish", "pub fn finish"),
    handler + " type Record = LocalRequest;",
    handler + " impl Serialize for LocalRequest {}",
  ]) assert.match(inspect(changed), /contract type/u, changed);
  assert.match(inspect(handler + " fn persist() { serde_json::to_string(&value); }"), /codec/u);
});

const path = "gen/store.native-api.json";
const schema = "schema/service.proto";
const root = "src/lib.rs";
const source = "src/runtime.rs";
const handle = {
  source, guard: "", declaration: "pub struct Store<T> {}",
  probe: "use crate::runtime::Store; fn verify<T>(_: &Store<T>) {}",
};
const read = {
  source, guard: "",
  declaration: "impl<T: Sync> Store<T> { pub async fn read<'a>(&'a self) -> &'a T {} }",
  probe: "use crate::runtime::Store; fn verify<'a, T: Sync>(s: &'a Store<T>) -> impl Future<Output = &'a T> { Store::read(s) }",
};
const implementation = "/// Dépôt\npub struct Store<T> { inner: T }\n" +
  "impl<T: Sync> Store<T> { pub async fn read<'a>(&'a self) -> &'a T { &self.inner } }";
const cargo = '[package]\nname="storage"\nversion="0.1.0"\nedition="2024"\n[features]\nfast=[]\n';

function run({ items = [handle, read], body = implementation, lib = "pub mod runtime;", manifest = false,
  generated = true, text, extra = [], proto = 'syntax="proto3"; message Record {}' } = {}) {
  const files = new Map([
    [root, lib], [source, body], [schema, proto],
    [path, text ?? JSON.stringify({ version: 1, root, schema, items })],
    ...(manifest ? [["Cargo.toml", cargo]] : []), ...extra,
  ]);
  const messages = [];
  analyzeProtobufBindings({
    trackedFiles: new Set(files.keys()), readText: file => files.get(file), fail: message => messages.push(message),
  }, new Set(generated ? [path] : []));
  return messages;
}

test("schema-owned generic async methods retain private state and handwritten behavior", () => {
  assert.deepEqual(run(), []);
  assert.deepEqual(run({ manifest: true }), []);
  assert.deepEqual(run({ body: implementation.replace("inner", "field").replace("self.inner", "self.field") }), []);
  assert.match(run({ generated: false }).join("\n"), /handwritten public API/u);
});

test("a compiler-bound handle may share a name with an independent file-option selector", () => {
  const catalog = `syntax = "proto3";
    import "google/protobuf/descriptor.proto";
    enum Holder { HOLDER_UNSPECIFIED = 0; HOLDER_LOCATION = 1; HOLDER_CHANNEL = 2; }
    extend google.protobuf.FileOptions { repeated Holder selected = 52200; }
    option (selected) = HOLDER_LOCATION;`;
  const state = "account: Account, subject: Subject,";
  function inspect({ proto = catalog, fields = state, verified = true, extra = "", sameRoot = false } = {}) {
    const files = new Map([
      ["catalog.proto", proto], [schema, 'syntax = "proto3"; message Grant {}'],
      [root, "struct Account; struct Subject; struct Channel; pub struct Holder { " + fields + " } " + extra],
    ]);
    const generated = new Set();
    function inventory(file, source, schema, name) {
      const declaration = "pub struct " + name + " {}";
      const probe = "fn verify(value: " + name + ") -> " + name + " { value }";
      files.set(file, JSON.stringify({ version: 1, root: source, schema, items: [{ source, guard: "", declaration, probe }] }));
      generated.add(file);
    }
    const other = sameRoot ? root : "catalog/src/lib.rs";
    files.set(other, (files.get(other) ?? "") + " pub struct Location { id: u32 }");
    inventory(path, root, schema, "Holder");
    inventory("gen/catalog.native-api.json", other, "catalog.proto", "Location");
    if (!verified) generated.delete("gen/catalog.native-api.json");
    const messages = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: file => files.get(file), fail: message => messages.push(message),
    }, generated);
    return messages.join("\n");
  }
  assert.equal(inspect(), "");
  for (const change of [
    { verified: false }, { sameRoot: true },
    { proto: catalog.replace("FileOptions", "MessageOptions") },
    { proto: catalog.replace("= HOLDER_LOCATION;", "= HOLDER_CHANNEL;") },
    { proto: catalog + " option (selected) = HOLDER_LOCATION;" },
    { proto: catalog.replace("enum Holder", "message Outer { enum Holder").replace("2; }","2; } }")
      .replace("repeated Holder", "repeated Outer.Holder") },
    { proto: catalog.replace("option (selected) = HOLDER_LOCATION;", "") },
    { proto: 'syntax="proto3"; message Holder {}' },
    { fields: "channel: Account, subject: Subject" },
    { fields: "account: Account, subject: Channel" },
    { fields: "account: Account, subject: u32" },
    { fields: "account: Account" },
    { fields: "pub account: Account, subject: Subject" },
  ]) assert.match(inspect(change), /duplicate or handwritten contract type/u, JSON.stringify(change));
  assert.match(inspect({ proto: catalog + " message Other { string account = 1; string subject = 2; }" }),
    /duplicate contract field set/u);
  assert.match(inspect({ extra: "pub fn encode_json() {}" }), /handwritten JSON codec/u);
});

test("grouped Rust imports preserve the consumer boundary and require a real call", () => {
  const imports = "use crate::runtime::{Store}; use ::std::{fmt::{Debug, Display}};";
  const probe = read.probe.replace("use crate::runtime::Store;", imports);
  const check = candidate => run({ items: [handle, { ...read, probe: candidate }] });
  assert.deepEqual(check(probe), []);
  for (const invalid of [
    probe.replace("}};", "}}"), probe.replace("}};", "};"), probe.replace("crate::", "other::"),
    probe.replace("}};", "}}; fn unused() {}"), probe.replace("Store::read(s)", "other(s)"),
    probe.replace("Debug, Display", "NotInModule"),
  ]) assert.match(check(invalid).join("\n"), /native (?:declaration|API)/u);
});

test("a compiler-bound opaque service handle resolves only the suffix ambiguity", () => {
  const item = {
    ...handle, declaration: "pub struct StoreService<T> {}",
    probe: "use crate::runtime::StoreService; fn verify<T>(_: &StoreService<T>) {}",
  };
  const body = "pub struct StoreService<T> { inner: T }";
  const options = { items: [item], body };
  assert.deepEqual(run(options), []);
  assert.match(run({ ...options, generated: false }).join(), /Service suffix/u);
  assert.match(run({ ...options, body: body.replace("inner", "pub inner") }).join(), /Service suffix/u);
  assert.match(run({ ...options, items: [{ ...item, probe: "fn verify() {}" }] }).join(), /Service suffix/u);
  const broken = { ...item, probe: item.probe.replace("verify<T>", "verify") };
  assert.match(run({ ...options, items: [broken] }).join(), /Service suffix/u);
  assert.match(run({ ...options, proto: "service StoreService {}" }).join(), /duplicate or handwritten contract/u);
  assert.match(run({ ...options, body: body + " pub fn other() {}" }).join(), /handwritten public API/u);
  assert.match(run({ ...options, body: body + " pub struct OtherService { key: u8 }" }).join(), /Service suffix/u);
  assert.match(run({
    ...options, body: body.replace("inner: T", "inner: T, count: u32"),
    proto: "message Record { string inner = 1; uint32 count = 2; }",
  }).join(), /duplicate contract field set/u);
});

test("compiler profiles must agree on availability through modules, impls and local guards", () => {
  const guard = '#[cfg(feature = "fast")]';
  const guarded = { ...read, guard, declaration: guard + read.declaration };
  const body = implementation.replace("impl", guard + " impl");
  assert.deepEqual(run({ body, items: [handle, guarded], manifest: true }), []);
  assert.match(run({ body, manifest: true }).join("\n"), /native declaration/u);
  assert.match(run({ body, items: [handle, { ...guarded, guard: "" }] }).join("\n"), /native API/u);
  assert.match(run({ lib: guard + " pub mod runtime;", items: [handle, read] }).join("\n"), /native API/u);
  assert.deepEqual(run({ lib: guard + " pub mod runtime;", items: [{ ...handle, guard }, { ...read, guard }] }), []);
});

test("a regenerated skeleton cannot authorize a missing, inactive, ambiguous or differently scoped implementation", () => {
  for (const options of [
    { body: "" }, { lib: "mod other {}", extra: [["src/other.rs", implementation]] },
    { items: [handle, handle, read] }, { items: [handle, { ...read, source: "elsewhere.rs" }] },
    { body: implementation + implementation }, { body: implementation.replace("inner: T", "pub inner: T") },
    { body: implementation.replace("T: Sync", "T: Sync + Send") },
    { body: implementation.replace("async fn", "unsafe fn") },
    { items: [handle, { ...read, probe: "fn verify() {}" }] },
    { items: [handle, { ...read, probe: "fn verify() { /* Store::read() */ }" }] },
    { items: [handle, { ...read, probe: read.probe.replace("Output = &'a T", "Output = u32") }] },
    { items: [handle, { ...read, probe: read.probe.replace("crate::runtime", "crate::other") }] },
    { items: [handle, { ...read, guard: "#[cfg(any())]" }] },
    { items: [handle, { ...read, declaration: read.declaration.replace("{}", "{ 0 }") }] },
  ]) assert.ok(run(options).length > 0, JSON.stringify(options));
});

test("native checks preserve independent duplicate, serialization and unrelated API checks", () => {
  const body = implementation + "\npub fn encode_json() {}";
  assert.match(run({ body }).join("\n"), /handwritten JSON codec/u);
  assert.match(run({ body }).join("\n"), /handwritten public API/u);
  assert.match(run({ proto: 'syntax="proto3"; message Store { string inner = 1; }' }).join("\n"), /duplicate or handwritten contract type/u);
});

test("signature matching includes the entire owning impl, callback and higher-ranked lifetimes", () => {
  const skeleton = "impl<T> Store<T> where T: Sync { pub async unsafe fn open<'s, F>(&'s self, f: F) -> &'s T " +
    "where F: for<'v> FnMut(&'v T) + Send, {} }";
  const index = declarationIndex(skeleton.replace("{}", "{ &self.inner }"));
  assert.ok(matchingSite(index, skeleton));
  for (const [from, to] of [
    ["Store", "Other"], ["T: Sync", "T: Send"], ["unsafe", ""], ["async", ""], ["pub", "pub(crate)"],
    ["'s self", "'s mut self"], ["'v T", "'s T"], ["for<'v>", "for<'b>"], ["FnMut", "FnOnce"],
    ["f: F", "callback: F"], ["-> &'s T", "-> &'static T"], ["+ Send", "+ Sync"],
    ["impl", '#[cfg(feature = "enabled")] impl'], ["pub", '#[cfg(feature = "enabled")] pub'],
  ]) assert.equal(matchingSite(index, skeleton.replace(from, to)), undefined, from);
});

test("unsupported or ambiguous native inventories cannot authorize a declaration", () => {
  const valid = JSON.stringify({ version: 1, root, schema, items: [read, handle] });
  for (const text of ["{}", "{", valid.replace('"version":', '"version":1,"version":'),
    valid.replace(schema, "missing.proto"), valid.replace(root, "../src/lib.rs"), valid.replace("version", "typo")]) {
    assert.match(run({ text }).join("\n"), /invalid native API inventory/u);
  }
});

test("a same-named compiler-resolved decoy cannot supply proof, even through a re-export", () => {
  const options = {
    extra: [["src/other.rs", implementation]], lib: "pub mod runtime; mod other; use other::Store as Decoy;",
    items: [handle, { ...read, probe: read.probe.replace("crate::runtime::Store", "crate::Decoy as Store") }],
  };
  assert.match(run(options).join("\n"), /lacks matching compiler evidence/u);
  assert.deepEqual(run({ ...options, lib: "pub mod runtime; mod other; use runtime::Store as Decoy;" }), []);
});

test("private module probes bind opaque tuple handles without publishing storage", () => {
  const tuple = {
    source, scope: "module", guard: "", declaration: "pub struct Key<T>() where T: Sync;",
    probe: "use self::Key; fn verify<T: Sync>(_: Key<T>) {}",
  };
  const body = "pub struct Key<T>(pub(super) T) where T: Sync;";
  const lib = "mod runtime; pub use runtime::Key;";
  assert.deepEqual(run({ body, lib, items: [tuple] }), []);
  for (const mutation of [body.replace("pub(super)", "pub"), body.replace("Sync", "Send"),
    body.replace("pub(super) T", "pub (T,)"), body.replace("Key<T>", "Key<'a,T>")]) {
    assert.ok(run({ body: mutation, lib, items: [tuple] }).length);
  }
  assert.ok(run({ body, lib: '#[cfg(feature="fast")] ' + lib.replace("pub use", '#[cfg(feature="fast")] pub use'),
    items: [tuple] }).length);
});

test("associated type bounds and the availability of default trait methods belong to the contract", () => {
  const declaration = "pub trait Access: Sync { type View<'a>: Send where Self: 'a; " +
    "fn view(&self) -> Self::View<'_>; fn close(&self) {} }";
  const probe = "use crate::runtime::Access; fn verify<A: Access>(a: &A) -> A::View<'_> { a.close(); a.view() }";
  const item = { source, guard: "", declaration, probe };
  assert.match(run({ items: [{ ...item, probe: probe.replace("a.close();", "") }], body: declaration }).join("\n"),
    /native declaration/u);
  assert.deepEqual(run({ items: [item], body: declaration.replace("{}", "{ let _closed = true; }") }), []);
  assert.deepEqual(run({ items: [item], body: declaration.replace("view(&self)", "view(&self,)") }), []);
  for (const body of [declaration.replace("Send", "Sync"), declaration.replace("{}", ";"),
    declaration.replace("Sync", "Send"), declaration.replace("fn close", "fn reset")]) {
    assert.match(run({ items: [item], body }).join("\n"), /native declaration/u);
  }
});

test("unsafe consumer calls require exact qualifiers, arguments and bounds", () => {
  const item = {
    source, guard: "", declaration: "#[allow(unsafe_code)] pub unsafe fn attach<T: Copy>(input: T) -> T {}",
    probe: "use crate::runtime::attach; fn verify<T: Copy>(input: T) -> T { unsafe { attach::<T>(input) } }",
  };
  const body = item.declaration.replace("{}", "{ input }");
  const lib = "#![deny(unsafe_code)] pub mod runtime;";
  assert.deepEqual(run({ items: [item], body, lib }), []);
  assert.match(run({ items: [item], body: body.replace("unsafe fn", "fn"), lib }).join("\n"), /native declaration/u);
  const incorrect = { ...item, probe: item.probe.replace("attach::<T>", "attach::<u8>") };
  assert.ok(run({ items: [incorrect], body, lib }).length);
});

test("a conditional dead-code lint preserves an exact handle in both feature builds", () => {
  const lint = '#[cfg_attr(not(feature = "fast"), allow(dead_code))] ';
  const body = lint + implementation;
  const typed = { ...handle, declaration: lint + handle.declaration };
  assert.deepEqual(run({ items: [typed, read], body, manifest: true }), []);
  const index = declarationIndex(body);
  assert.ok(matchingSite(index, typed.declaration));
  assert.equal(matchingSite(index, handle.declaration), undefined);
  assert.equal(matchingSite(index, typed.declaration.replace("fast", "slow")), undefined);
  assert.equal(matchingSite(declarationIndex(body.replace("inner: T", "pub inner: T")), typed.declaration), undefined);
  for (const altered of [
    lint.replace("dead_code", "warnings"), lint.replace("dead_code", "dead_code, unused"),
    lint.replace("allow(dead_code)", "derive(Serialize)"),
    lint.replace("allow(dead_code)", "allow(dead_code), cfg(test)"),
    lint.replace("allow(dead_code)", "allow(dead_code), derive(Deserialize)"),
    lint.replace('feature = "fast"', "test"), lint.replace('"fast"', '""'),
  ]) {
    const changed = declarationIndex(altered + implementation);
    assert.equal(matchingSite(changed, altered + handle.declaration), undefined, altered);
  }
});

test("native API checks cannot authorize a handwritten serializer or wire type", () => {
  const codec = {
    source, guard: "", declaration: "pub fn encode_json() {}",
    probe: "use crate::runtime::encode_json; fn verify() { encode_json() }",
  };
  assert.match(run({ items: [codec], body: codec.declaration }).join("\n"), /handwritten JSON codec/u);
  const model = "#[derive(Serialize)] pub struct User { internal: u8 }";
  assert.equal(matchingSite(declarationIndex(model), "#[derive(Serialize)] pub struct User {}"), undefined);
});

test("marker offsets remain stable for private declarations after multiple checks in the same file", () => {
  const body = implementation + "\nmod helpers { pub fn hidden() {} }";
  assert.deepEqual(run({ body }), []);
  assert.match(run({ body: body.replace("mod helpers", "pub mod helpers") }).join("\n"), /handwritten public API/u);
});

test("compiler-only attributes stay out of dependent crates under deny(warnings)", () => {
  const files = new Map([
    ["Cargo.toml", '[workspace]\nmembers=["dep","app"]\nresolver="3"'],
    ["dep/Cargo.toml", cargo.replace("storage", "dep")],
    ["app/Cargo.toml", cargo.replace("storage", "app") + '[dependencies]\ndep={path="../dep"}'],
    ["dep/src/lib.rs", "#![deny(warnings)] pub fn answer() -> u8 { 42 }"],
    ["app/src/lib.rs", "#![deny(warnings)] pub fn read() -> u8 { dep::answer() }"],
    [schema, 'syntax="proto3"; message Test {}'],
  ]);
  const generated = new Set();
  for (const [pkg, name] of [["dep", "answer"], ["app", "read"]]) {
    const file = pkg + ".native-api.json";
    const source = pkg + "/src/lib.rs";
    const declaration = "pub fn " + name + "() -> u8 {}";
    const probe = "fn verify() -> u8 { crate::" + name + "() }";
    generated.add(file);
    files.set(file, JSON.stringify({ version: 1, root: source, schema, items: [{ source, declaration, guard: "", probe }] }));
  }
  const messages = [];
  analyzeProtobufBindings({
    trackedFiles: new Set(files.keys()), readText: file => files.get(file), fail: message => messages.push(message),
  }, generated);
  assert.deepEqual(messages, []);
});

test("formatting a function argument list cannot change tuple arity", () => {
  const signature = "pub fn consume<T: Fn(u8) -> u8>(f: T, input: (u8,)) {}";
  const index = declarationIndex(signature.replace("))", "),)"));
  assert.ok(matchingSite(index, signature));
  assert.equal(matchingSite(index, signature.replace("(u8,)", "(u8)")), undefined);
});

test("an opaque future requires the direct projection import and verified dependency", () => {
  const declaration = "pin_project! { pub struct Work<F> {} }";
  const importLine = "use pin_project_lite::pin_project;";
  const body = importLine + declaration.replace("{}", "{ #[pin] inner: F }");
  const probe = "use self::Work; fn verify<F>(_: Work<F>) {}";
  const item = { source, declaration, guard: "", scope: "module", probe };
  assert.ok(matchingSite(declarationIndex(body), declaration));
  assert.ok(projectionImport(body));
  assert.equal(projectionImport(body.replace("pin_project_lite", "other")), false);
  assert.equal(projectionImport(body + "macro_rules! pin_project { () => {} }"), false);
  assert.equal(projectionImport("mod hidden { " + importLine + " }"), false);
  assert.match(run({ items: [item], body }).join("\n"), /native declaration/u);
});

test("compiler evidence resolves opaque policy names without authorizing duplicate models", () => {
  const item = {
    ...handle, declaration: "pub struct AccessPolicy<T> {}",
    probe: "use crate::runtime::AccessPolicy; fn verify<T>(_: &AccessPolicy<T>) {}",
  };
  const body = "pub struct AccessPolicy<T> { document: T, limit: usize }";
  const options = { items: [item], body };
  const duplicate = /duplicate or handwritten contract/u;
  assert.deepEqual(run(options), []);
  assert.match(run({ ...options, generated: false }).join(), duplicate);
  assert.match(run({ ...options, body: body.replace("document", "pub document") }).join(), duplicate);
  assert.match(run({ ...options, items: [{ ...item, probe: "fn verify() {}" }] }).join(), duplicate);
  assert.match(run({ ...options, proto: "message AccessPolicy {}" }).join(), duplicate);
  assert.match(run({ ...options, proto: "message Record { string document = 1; uint32 limit = 2; }" }).join(),
    /duplicate contract field set/u);
  assert.match(run({ ...options, body: body + " pub fn other() {}" }).join(), /handwritten public API/u);
  assert.match(run({ ...options, body: body + " pub struct OtherPolicy { value: u32 }" }).join(), duplicate);
  assert.match(run({ ...options, body: body + " fn parse(s: &str) { serde_json::from_str(s); }" }).join(), /codec/u);
});

test("a unit declaration requires the exact generated constructor and a compiled use", () => {
  const body = "#[derive(Clone, Copy)] pub struct Clock;";
  const probe = "use crate::runtime::Clock; fn verify() -> Clock { Clock }";
  const item = { source, guard: "", declaration: body, probe };
  assert.deepEqual(run({ body, items: [item] }), []);
  assert.ok(run({ body, items: [item], generated: false }).length);
  for (const replacement of ["Clock(u8);", "Clock { state: u8 }", "Clock();", "Clock {}"]) {
    assert.ok(run({ body: body.replace("Clock;", replacement), items: [item] }).length);
  }
  for (const altered of [
    probe.replace("{ Clock }", "{ loop {} }"), probe.replace("() -> Clock", "(value: Clock) -> Clock"),
    probe.replace("{ Clock }", "{ Clock() }"), probe.replace("{ Clock }", "{ Default::default() }"),
  ]) assert.ok(run({ body, items: [{ ...item, probe: altered }] }).length);
  const wire = "#[derive(serde::Serialize)] pub struct Clock;";
  assert.equal(matchingSite(declarationIndex(wire), wire), undefined);
});

test("a consumer checks the width behind a private array length constant", () => {
  const body = "const WIDTH: usize = 32; pub fn take(input: [u8; WIDTH]) { let _ = input; }";
  const item = {
    source, guard: "", declaration: "pub fn take(input: [u8; WIDTH]) {}",
    probe: "use crate::runtime::take; fn verify(input: [u8; 32]) { take(input) }",
  };
  assert.deepEqual(run({ body, items: [item] }), []);
  assert.ok(run({ body: body.replace("32", "31"), items: [item] }).length);
  assert.ok(run({ body, items: [{ ...item, probe: item.probe.replace("32", "33") }] }).length);
});
