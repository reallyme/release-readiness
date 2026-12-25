// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeProtobufBindings } from "../scripts/protobuf-source.mjs";
import { matrixBudgetMs } from "../scripts/rust-visibility.mjs";
import { wasmConfigurations } from "../scripts/rust-configuration.mjs";
import { approvedLock, featureBuilds, pinnedCheckout } from "../scripts/rust-cargo-visibility.mjs";
import { check } from "./source-fixtures.mjs";

const pkg = name => '[package]\nname="' + name + '"\nversion="0.1.0"\nedition="2021"\n';
function verify(tail, extra = []) {
  check([
    ["Cargo.toml", pkg("host") + '[dependencies]\nhelper={path="dep"}\n[features]\nexport=[]\n'],
    ["dep/Cargo.toml", pkg("helper")],
    ["dep/src/lib.rs", "pub use std::u8::MAX;"],
    ["src/lib.rs", "mod private; " + tail],
    ["src/private.rs", "pub fn help() -> u8 { helper::MAX }"],
    ...extra,
  ]);
}

test("offline Cargo dependencies preserve effective visibility across feature builds", () => {
  verify("");
  verify("", [["src/lib.rs", '#[cfg(feature="export")] mod private;']]);
  for (const tail of ["pub use private::help;", '#[cfg(feature="export")] pub use private::help;']) {
    assert.throws(() => verify(tail), /private.rs.*handwritten public API/u);
  }
});

test("missing dependencies, executable builds and compiler configuration cannot confer privacy", () => {
  assert.throws(() => verify("", [["dep/src/lib.rs", '#[path="absent.rs"] mod hidden;']]),
    /missing from the tracked snapshot|unresolved Rust module/u);
  for (const file of [
    ["dep/src/lib.rs", ""],
    ["dep/Cargo.toml", pkg("helper") + "[lib]\nproc-macro=true"],
    ["dep/build.rs", "fn main() {}"],
    [".cargo/config.toml", '[build]\nrustflags=["--cfg","hidden"]'],
  ]) assert.throws(() => verify("", [file]), /insufficient compiler evidence/u);
});

test("workspace members resolve renamed dependencies without trusting an earlier build", () => {
  const files = [
    ["Cargo.toml", '[workspace]\nmembers=["lib","dep"]\nresolver="2"\n[workspace.dependencies]\nrenamed={package="helper",path="dep"}'],
    ["lib/Cargo.toml", pkg("service") + "[dependencies]\nrenamed.workspace=true"],
    ["lib/src/lib.rs", "mod internal { pub fn value() -> u8 { renamed::MAX } }"],
    ["dep/Cargo.toml", pkg("helper")],
    ["dep/src/lib.rs", "pub use std::u8::MAX;"],
  ];
  check(files);
  assert.throws(() => check([...files, ["dep/src/lib.rs", ""]]), /insufficient compiler evidence/u);
  assert.throws(() => check([...files, ["Cargo.lock", "version = 4\n"]]), /insufficient compiler evidence/u);
});

const subscriber = pkg("host") + '[dependencies]\ntracing-subscriber={version="0.3",features=["json"]}';
const setup = (call, imports = "use tracing_subscriber::{Registry, fmt};", manifest = subscriber) =>
  check([["Cargo.toml", manifest], ["src/lib.rs", imports + "\nfn setup() { " + call + " }"]]);

test("tracing format selection is not a handwritten serializer", () => {
  setup("let _ = fmt::layer().json().with_target(true);");
  setup("tracing_subscriber::fmt().json().init();", "");
  setup("tracing_subscriber::fmt::layer().json();", "");
  check([
    ["Cargo.toml", '[workspace]\nmembers=["member"]\n[workspace.dependencies]\ntracing-subscriber={version="0.3",features=["json"]}'],
    ["member/Cargo.toml", pkg("member") + "[dependencies]\ntracing-subscriber.workspace=true"],
    ["member/src/lib.rs", "use tracing_subscriber::fmt; fn log() { fmt::layer().json(); }"],
  ]);
});

test("unresolved receivers, lookalikes and adjacent JSON operations stay blocking", () => {
  const layer = "fmt::layer().json().with_target(true);";
  for (const args of [
    [layer, "use tracing_subscriber::fmt;", subscriber + '\ntracing_subscriber={package="other",version="1"}'],
    [layer, ""], [layer, "use another::fmt;"],
    [layer, "use tracing_subscriber::fmt; mod fmt {}"],
    [layer, "#[cfg(test)] use tracing_subscriber::fmt;"],
    [layer, "use tracing_subscriber::fmt; use another::*;"],
    [layer, "use tracing_subscriber::fmt;", subscriber.replace('version="0.3"', 'path="fake"')],
    [layer, "use tracing_subscriber::fmt;", subscriber + '\n[patch.crates-io]\ntracing-subscriber={path="fake"}'],
    ["tracing_subscriber::fmt().json();", "mod tracing_subscriber {}"],
    ["foreign::fmt::layer().json();"], ["response.json();"], ["fmt::layer().json(value);"],
    [layer + "response.json().send();"], ["fmt::layer().json().json();"],
    ["fmt::layer().json().with_writer(serde_json::to_writer);"],
  ]) assert.throws(() => setup(...args), /JSON/u, args.join(" "));
});

const state = `use std::sync::{Arc, Mutex};
struct Reservation { deadline: Instant, slot: Mutex<Option<Permit>> }
fn reserve(deadline: Instant) -> Reservation {
    Reservation { deadline, slot: Mutex::new(None) }
}`;
const store = "message Reservation { uint64 generation = 1; bytes claimant = 2; int64 expires_at = 3; }";
const inspect = (source, schema = store) => check([["storage.proto", schema], ["src/lib.rs", source]]);

test("native synchronization state is distinct from an unrelated storage message", () => {
  inspect(state);
  for (const changed of [
    state.replace("struct", "pub struct"), state.replace("deadline:", "generation:"),
    state.replace("struct", "#[derive(Serialize)] struct"), state.replace("slot:", "pub slot:"),
    state.replace("std::sync", "other"), state.replace("Mutex::new(None)", "slot"),
    state.replace("struct", "type Mutex = String; struct"),
    state.replaceAll("Reservation", "ReservationRequest"),
  ]) assert.throws(() => inspect(changed), /contract type|public API|JSON/u);
  assert.throws(() => inspect(state, store + " message Slot { string deadline = 1; bytes slot = 2; }"), /field set/u);
  assert.throws(() => inspect("struct Reservation { generation:u64, claimant:Vec<u8>, expires_at:i64 }"), /field set/u);
  assert.throws(() => inspect("struct Reservation { cache: String }"), /contract type/u);
});

test("a nested standalone package resolves compiler spans and custom library paths against the snapshot", () => {
  const custom = [
    ["nested/Cargo.toml", pkg("nested") + '[lib]\npath="engine/root.rs"\n[dependencies]\nhelper={path="../dep"}'],
    ["dep/Cargo.toml", pkg("helper")],
    ["dep/src/lib.rs", "pub use std::u8::MAX;"],
    ["nested/engine/root.rs", "mod inner;"],
    ["nested/engine/inner.rs", "pub fn limit() -> u8 { helper::MAX }"],
  ];
  check(custom);
  assert.throws(() => check([...custom, ["nested/engine/root.rs", "mod inner; pub use inner::limit;"]]),
    /inner.rs.*handwritten public API/u);
});

test("standalone success cannot bypass Cargo dependencies, feature declarations or build code", () => {
  for (const invalid of [
    ["dep/build.rs", "fn main() {}"],
    ["Cargo.toml", pkg("host") + '[dependencies]\nmissing={path="absent"}'],
    ["src/lib.rs", 'mod private; #[cfg(feature="unknown")] pub use private::help;'],
  ]) {
    assert.throws(() => verify("", [["src/private.rs", "pub fn help() {}"], invalid]), /insufficient compiler evidence/u);
  }
});

test("uncovered feature combinations and target conditions identify the blocking input", () => {
  const names = Array.from({ length: 10 }, (_, n) => "f" + n);
  assert.equal(featureBuilds(names.slice(0, 6))?.length, 64);
  assert.equal(featureBuilds(names), null);
  assert.throws(() => check([["Cargo.toml", pkg("host") + "[features]\n" + names.map(n => n + "=[]").join("\n")],
    ["src/lib.rs", "mod private { pub fn hidden() {} }"]]), /feature configurations exceed/u);
  assert.throws(() => verify('#[cfg(target_os="linux")] pub use private::help;'),
    /unverified conditional compilation target.*src\/lib.rs/u);
});

test("an exclusively test-owned parent path cannot invalidate production module visibility", () => {
  const scan = guard => check([
    ["Cargo.toml", pkg("host") + "[features]\nextra=[]"],
    ["src/lib.rs", "mod internal;"],
    ["src/internal.rs", 'pub fn run() {}\n' + guard + '\n#[path="../tests/unit/check.rs"] mod checks;'],
    ["tests/unit/check.rs", "#[test] fn verifies() { super::run(); }"],
  ]);
  scan("#[cfg(test)]");
  assert.throws(() => scan('#[cfg(any(test, feature="extra"))]'), /insufficient compiler evidence/u);
});

test("Cargo feature implications retain every distinct build beyond five declared features", () => {
  const names = ["a", "b", "c", "d", "e", "f"];
  const rows = names.map((n, i) => n + "=" + (i ? '["' + names[i - 1] + '"]' : "[]"));
  const scan = tail => check([
    ["Cargo.toml", pkg("matrix") + "[features]\n" + rows.join("\n")],
    ["src/lib.rs", names.map(n => '#[cfg(feature="' + n + '")] mod m' + n + ' { pub fn value() {} }').join("\n") + tail],
  ]);
  scan("");
  assert.throws(() => scan('\n#[cfg(feature="f")] pub use ma::value;'), /handwritten public API/u);
});

test("batched visibility probes separate active exports from more than 32 conditional sites", () => {
  const body = Array.from({ length: 40 }, (_, i) => '    pub fn item' + i + '() {}').join("\n");
  const scan = tail => check([["src/lib.rs", 'mod private {\n// μ\n' + body +
    '\n#[cfg(feature="a")] pub fn extra() {}\n}\n' + tail]]);
  scan("");
  const visible = Array.from({ length: 40 }, (_, i) => "item" + i).join(",");
  assert.throws(() => scan('#[cfg(feature="b")] pub use private::{' + visible + '};'), /handwritten public API/u);
  check([["src/lib.rs", '#[cfg(feature="a")] mod private {\n' + body + '\n}']]);
});

test("only a tracked in-tree JSONC input can satisfy a Cargo include_str", () => {
  const scan = (path, files) => check([
    ["Cargo.toml", pkg("document")], ["src/lib.rs", "mod app;"],
    ["src/app.rs", 'pub fn load() -> &\'static str { include_str!("' + path + '") }'], ...files,
  ]);
  const inputs = [["config/local.jsonc", "// local\n{}"]];
  scan("../config/local.jsonc", inputs);
  assert.throws(() => scan("../config/local.jsonc", []), /insufficient compiler evidence/u);
  assert.throws(() => scan("../../outside.jsonc", inputs), /insufficient compiler evidence/u);
});

test("a public layer exposes its service and completion type through associated types", () => {
  const scan = exports => {
    const files = new Map([
      ["schema.proto", "message Entry {}"],
      ["src/lib.rs", "mod api; pub use api::{Layer, Serve}; mod hidden; " + exports],
      ["src/api.rs", "pub trait Layer { type Service: Serve; } pub trait Serve { type Future: std::future::Future; }"],
      ["src/hidden.rs", `pub struct Adapter;
pub struct Wrapped;
pub struct Pending(std::future::Ready<()>);
impl crate::Layer for Adapter { type Service = Wrapped; }
impl crate::Serve for Wrapped { type Future = Pending; }
impl std::future::Future for Pending {
    type Output = ();
    fn poll(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<()> {
        std::pin::Pin::new(&mut self.get_mut().0).poll(cx)
    }
}`],
    ]);
    const messages = [];
    analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: path => files.get(path),
      fail: message => messages.push(message) }, new Set(["src/api.rs"]));
    return messages;
  };
  assert.deepEqual(scan(""), []);
  for (const guard of ["", '#[cfg(feature="http")] ']) {
    const messages = scan(guard + "pub use hidden::Adapter;");
    assert.equal(messages.length, 3);
    for (const line of [1, 2, 3]) {
      assert.ok(messages.some(message => message.includes('"src/hidden.rs":' + line + " ") &&
        message.includes("handwritten public API")), messages.join("\n"));
    }
  }
  assert.match(scan("pub use api::{Layer as Middleware, Serve as Handler};").join(), /lib.rs.*handwritten public API/u);
});

const tower = `use tower::{Layer, Service};
impl<S> Layer<S> for GateLayer {
    type Service = GateService<S>;
    fn layer(&self, inner: S) -> Self::Service { GateService { inner } }
}
struct GateService<S> { inner: S }
impl<S> Service<Request<Body>> for GateService<S> where S: Service<Request<Body>> {
    type Response = S::Response;
    type Future = S::Future;
    type Error = S::Error;
    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> { self.inner.poll_ready(cx) }
    fn call(&mut self, request: Request<Body>) -> Self::Future { self.inner.call(request) }
}`;
const middleware = (body, dependency = 'tower="0.5"', schema = "message Entry {}") =>
  check([["schema.proto", schema], ["Cargo.toml", pkg("host") + "[dependencies]\n" + dependency], ["src/lib.rs", body]]);

test("a Tower middleware role applies only to the associated layer output with the matching service impl", () => {
  middleware(tower);
  for (const body of [
    tower.replace("type Service = Gate", "type Service = Other"),
    tower.replace("for GateService", "for OtherService"),
    tower.replace("use tower", "use local"),
    tower.replace("inner: S }", "pub inner: S }"),
    tower.replace("fn call", "fn transform"),
    "trait Service {} " + tower, "#[cfg(test)] " + tower,
    tower.replace("struct Gate", "#[derive(Serialize)] struct Gate"),
  ]) assert.throws(() => middleware(body), /contract type|JSON/u);
  assert.throws(() => middleware(tower, 'tower={path="other"}'), /contract type/u);
  assert.throws(() => middleware(tower, undefined, "service GateService {}"), /contract type/u);
  assert.throws(() => middleware(tower + " fn encode() { serde_json::to_vec(&1); }"), /JSON/u);
  assert.throws(() => middleware(tower.replace("struct Gate", "pub struct Gate")), /public API/u);
});

test("a Tonic health delegate needs the framework trait and calls, and a descriptor carries only a static name", () => {
  const adapter = `use tonic_health::pb::health_server::Health;
struct RuntimeService { inner: Arc<HealthService>, }
impl Health for RuntimeService {
  async fn check(&self, request: R) { self.inner.check(request).await }
  async fn watch(&self, request: R) { self.inner.watch(request).await }
}`;
  middleware(adapter, 'tonic-health="0.14"');
  assert.throws(() => middleware(adapter, 'tonic-health={path="fake"}'), /contract type/u);
  assert.throws(() => middleware(adapter.replace(".watch(", ".other("), 'tonic-health="0.14"'), /contract type/u);
  const descriptor = `struct NamedService { service_name: &'static str, }
impl NamedService {
  pub const fn new(service_name: &'static str) -> Self { Self { service_name } }
  pub const fn service_name(self) -> &'static str { self.service_name }
}`;
  assert.throws(() => middleware(descriptor), /public API/u);
  assert.throws(() => middleware(descriptor.replace("service_name:", "pub service_name:")), /contract type/u);
});

test("a private unit service marker is local to a guarded assertion-bearing test", () => {
  const marker = `#[cfg(test)] mod tests {
    struct GateService;
    #[test] fn registers() { let gate = Arc::new(GateService); assert!(register(gate)); }
  }`;
  middleware(marker);
  assert.throws(() => middleware(marker, undefined, "service GateService {}"), /contract type/u);
  for (const body of [
    marker.replace("#[cfg(test)]", ""), marker.replace("test)]", 'any(test, feature="other"))]'),
    marker.replace("struct", "pub struct"), marker.replace("Service;", "Service(u8);"),
    marker.replace("new(GateService)", "new(Other)"), marker.replace("assert!", "run!"),
    "wrap! { " + marker + " }",
  ]) assert.throws(() => middleware(body), /contract type/u);
});

test("a Connect trait requires an independently verified output from the imported dependency", () => {
  const adapter = "use contract::generated::connect::ledger::v1::PaymentService; " +
    "struct PaymentAdapterService(Context); impl PaymentService for PaymentAdapterService {}";
  const target = "contract/src/generated/connect/ledger.v1.__connect.rs";
  const scan = (source, file, trait) => {
    const files = new Map([
      ["api.proto", "service PaymentService {}"],
      ["Cargo.toml", pkg("host") + '[dependencies]\ncontract={path="contract"}'],
      ["src/lib.rs", source], ["contract/Cargo.toml", pkg("contract")],
      [file, "pub trait " + trait + " {}"],
    ]);
    const failures = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path), fail: error => failures.push(error),
    }, new Set([file]));
    return failures;
  };
  assert.deepEqual(scan(adapter, target, "PaymentService"), []);
  for (const args of [
    [adapter, target, "OtherService"],
    [adapter, "elsewhere/src/ledger.v1.__connect.rs", "PaymentService"],
    [adapter.replace("contract::", "unknown::"), target, "PaymentService"],
    ["trait PaymentService {} " + adapter, target, "PaymentService"],
  ]) assert.match(scan(...args).join(), /contract type/u);
});

test("trait bounds with associated type equality do not end the implementation header", () => {
  const bound = "impl<S> Service<Request> for Gate<S> where S: Service<Request, Response = Reply, Error = Never> ";
  const adapter = bound + "{ type Response = Reply; type Error = Never; }";
  middleware(adapter);
  for (const source of [
    adapter + "type Response = Reply;",
    bound + "{ fn call() { type Response = Reply; } }",
    "fn call() -> impl Adapter { type Response = Reply; build() }",
    "trait Handler { type Response = Reply; }",
  ]) assert.throws(() => middleware(source), /contract type/u);
});

test("a registry MIME subtype comparison grants no authority to a codec or substitute dependency", () => {
  const checkMedia = (body, dependency = 'mime = { version = "0.3", optional = true }') =>
    middleware("fn check() { " + body + " }", dependency);
  const comparison = "if media.subtype() != mime::JSON { return; }";
  checkMedia(comparison);
  for (const other of ["", 'mime = {path="other"}', 'mime = {package="codec", version="1"}']) {
    assert.throws(() => checkMedia(comparison, other), /JSON/u);
  }
  for (const body of [
    "use codec as mime; " + comparison, "mod mime {} " + comparison,
    "if media.subtype() != mime::JSON() {}", "emit!(" + comparison + ");",
    comparison + " serde_json::to_string(&payload);",
  ]) assert.throws(() => checkMedia(body), /JSON/u);
});

test("Cargo stages tracked SQL, TSV and exact binary protobuf bytes only as embedded data", () => {
  const scan = (file, literal, macro) => {
    const files = new Map([
      ["api.proto", "message Entry {}"], ["Cargo.toml", pkg("resources")],
      ["src/lib.rs", "mod internal;"],
      ["src/internal.rs", 'pub fn run() { let _ = ' + macro + '!("' + literal + '"); }'],
      [file, Buffer.from([255, 0, 128])],
    ]);
    if (file.endsWith(".sql")) files.set(file, "SELECT 1;");
    if (file.endsWith(".tsv")) files.set(file, "region\tpolicy\n");
    const errors = [];
    analyzeProtobufBindings({
      trackedFiles: new Set(files.keys()), readText: path => files.get(path).toString(),
      readBytes: path => Buffer.from(files.get(path)), fail: message => errors.push(message),
    }, new Set());
    return errors.join("\n");
  };
  assert.equal(scan("config/test.binpb", "../config/test.binpb", "include_bytes"), "");
  assert.equal(scan("requirements/profile.tsv", "../requirements/profile.tsv", "include_str"), "");
  assert.equal(scan("migrations/create.sql", "../migrations/create.sql", "include_str"), "");
  for (const [file, literal, macro] of [
    ["profile.tsv", "../../profile.tsv", "include_str"], ["profile.tsv", "../profile.tsv", "include"],
    ["data.pb", "../data.pb", "include_str"], ["data.pb", "../other.pb", "include_bytes"],
    ["data.pb", "../../outside.pb", "include_bytes"], ["data.sql", "../data.sql", "include"],
  ]) assert.match(scan(file, literal, macro), /insufficient compiler evidence/u);
});

test("the sibling snapshot uses only pinned Git objects and rejects build scripts, stale pins and escapes", t => {
  const root = mkdtempSync(join(tmpdir(), "sibling-"));
  const key = "RELEASE_READINESS_CI_CARGO_SIBLINGS";
  const original = process.env[key];
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(root, "core/src"), { recursive: true });
  writeFileSync(join(root, "Cargo.toml"), '[workspace]\nmembers=["core"]\nresolver="2"\n');
  writeFileSync(join(root, "core/Cargo.toml"), pkg("helper"));
  writeFileSync(join(root, "core/src/lib.rs"), "pub const VALUE:u8 = 1;");
  git("add", "-f", ".");
  const tree = git("write-tree");
  writeFileSync(join(root, "core/src/lib.rs"), "compile_error!(\"unstaged\");");
  writeFileSync(join(root, "core/build.rs"), "fn main() {}");
  const select = (commit, paths = ["Cargo.toml", "core"]) => {
    process.env[key] = JSON.stringify({ consumer: "host", repositories: { sibling: { root, commit, paths } } });
  };
  const scan = (extra = "") => check([
    ["Cargo.toml", pkg("host") + '[dependencies]\nhelper={path="../sibling/core"}'],
    ["src/lib.rs", "mod inner; " + extra], ["src/inner.rs", "pub fn value() -> u8 { helper::VALUE }"],
  ]);
  delete process.env[key];
  assert.throws(() => scan(), /insufficient compiler evidence/u);
  select(tree);
  scan();
  assert.throws(() => scan("pub use inner::value;"), /public API/u);
  for (const input of [["0".repeat(40)], [tree, ["../elsewhere"]], [tree, ["Cargo.toml"]]]) {
    select(...input);
    assert.throws(() => scan(), /insufficient compiler evidence/u);
  }
  git("add", "-f", "core/build.rs");
  select(git("write-tree"));
  assert.throws(() => scan(), /trusted build evidence/u);
});

test("a cross-crate literal include requires an independently verified generated artifact", () => {
  const output = "contract/generated/bindings.rs";
  const scan = (generated, tail, standalone = false) => {
    const files = new Map([
      ["Cargo.toml", pkg("app")], ["api.proto", "message Entry {}"],
      ["src/lib.rs", "mod inner;" + tail], ["src/inner.rs", 'include!(\n "../contract/generated/bindings.rs"\n); pub fn helper() {}'],
      [output, "fn binding() {}"],
    ]);
    if (standalone) files.delete("Cargo.toml");
    const messages = [];
    analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: p => files.get(p),
      fail: message => messages.push(message) }, new Set(generated ? [output] : []));
    return messages.join();
  };
  assert.match(scan(false, ""), /insufficient compiler evidence/u);
  assert.equal(scan(true, ""), "");
  assert.match(scan(true, "pub use inner::helper;"), /public API/u);
  assert.match(scan(true, "", true), /No tracked Cargo target owns this root/u);
  assert.doesNotMatch(scan(false, ""), /No tracked Cargo target/u);
});

test("trusted Cargo locks are specific to one workspace and one digest", () => {
  const first = "1".repeat(64);
  const second = "2".repeat(64);
  const pins = { "Cargo.lock": first, "tools/Cargo.lock": second };
  const env = { RELEASE_READINESS_CI_CARGO_LOCKS: JSON.stringify(pins) };
  const legacy = { RELEASE_READINESS_CI_CARGO_LOCK_SHA256: first };
  assert(approvedLock("Cargo.lock", first, legacy));
  assert(approvedLock("Cargo.lock", first, env));
  assert(approvedLock("tools/Cargo.lock", second, env));
  assert(!approvedLock("tools/Cargo.lock", first, env));
  assert(!approvedLock("unknown/Cargo.lock", first, env));
  assert(!approvedLock("Cargo.lock", first, { ...env, ...legacy }));
  for (const value of ["{", "null", "[]", "true"]) {
    assert(!approvedLock("Cargo.lock", first, { RELEASE_READINESS_CI_CARGO_LOCKS: value }));
  }
});

test("branch names, revision drift, and paths outside the trusted Git cache cannot authorize dependencies", () => {
  const rev = "a".repeat(40);
  for (const suffix of ["?branch=main#" + rev, "?rev=main#" + rev, "?rev=" + rev + "#" + "b".repeat(40),
    "?rev=" + rev + "#" + rev]) {
    assert.equal(pinnedCheckout("git+https://github.com/example/helper" + suffix,
      join(tmpdir(), "aaaaaaa", "Cargo.toml"), new Map()), false);
  }
});

test("private Wasm host imports never authorize exported Rust implementations", () => {
  const member = "#[wasm_bindgen(catch, js_name = fetch)] fn fetch(input: &Request) -> Result<Promise, JsValue>;";
  const block = body => '#[wasm_bindgen] extern "C" { ' + body + ' }';
  const scan = code => check([["src/bridge.rs", code]]);
  scan(block(member));
  scan(block(member + " #[wasm_bindgen(js_name = clearTimeout)] fn clear(id: &JsValue);"));
  for (const source of [block(member.replace("fn fetch", "pub fn fetch")), block(member.replace(";", " {}")),
    block(member + " #[no_mangle] fn other();"), block(member) + " #[wasm_bindgen] fn export() {}",
    block(member) + " pub fn adjacent() {}"]) {
    assert.throws(() => scan(source), /handwritten public API/u);
  }
});

test("only compiler-active feature attributes belong to the host crate", () => {
  const quoted = 'macro_rules! data { ($($t:tt)*) => { stringify!($($t)*) } }\n' +
    'const SOURCE: &str = data! { #[cfg(feature="consumer")] fn generated() {} };';
  verify(quoted);
  assert.throws(() => verify(quoted + ' #[allow(unexpected_cfgs)] #[cfg(feature="other")] pub use private::help;'),
    /configuration missing/u);
  assert.throws(() => verify(quoted + ' pub use private::help;'), /handwritten public API/u);
  assert.throws(() => verify('fn broken() { let x: u8 = false; }'), /E0308/u);
});

test("only reviewed generator source owns quote tokens, never adjacent exports", () => {
  const generator = "use quote::quote; fn emit() { let _ = quote! { pub struct #model {} }; }";
  function scan(source, verified = true, quote = '"1"') {
    const path = "tools/src/emit.rs";
    const map = new Map([["schema.proto", "message Entry {}"], [path, source],
      ["tools/Cargo.toml", pkg("generator") + '[dependencies]\nquote=' + quote]]);
    const findings = [];
    analyzeProtobufBindings({ trackedFiles: new Set(map.keys()), readText: p => map.get(p), fail: m => findings.push(m) },
      new Set(), { generatorInputs: new Set(verified ? [path] : []) });
    return findings;
  }
  assert.deepEqual(scan(generator), []);
  const nested = "#[cfg(test)] mod tests { use super::*; }";
  assert.deepEqual(scan(generator + nested), []);
  assert.deepEqual(scan(nested + generator), []);
  assert(scan(generator + nested.replace("#[cfg(test)]", "")).length);
  assert(scan(generator + nested.replace("test", "unix")).length);
  assert(scan("use super::*; " + generator + nested).length);
  assert(scan(generator + nested, false).length);
  assert(scan(generator + nested.replace("use super::*;", "#[macro_export] macro_rules! quote {}")).length);
  assert(scan(generator + nested.replace(";", "; fn extra() { serde_json::to_string(&data); }")).length);
  assert(scan(generator + nested.replace(";", "; fn extra() { quote!(pub fn f() {}) }")).length);
  for (const invocation of ["quote!(pub)", "quote![pub]", "quote! { pub }",
    "quote!(pub fn view(x: [u8; 2]) { wrap([x]); })"]) {
    const visibility = generator.replace("quote! { pub struct #model {} }", invocation);
    assert.deepEqual(scan(visibility), []);
    assert(scan(visibility, false).length);
    assert(scan(visibility, true, '{path="local"}').length);
    assert(scan(visibility.replace("quote!", "other::quote!")).length);
    assert(scan("macro_rules! quote {} " + visibility).length);
    assert.equal(scan(visibility + " pub fn extra() {}").length, 1);
    assert.equal(scan(visibility + " pub use x::y as z;").length, 1);
    assert(scan(visibility + " fn extra() { serde_json::to_string(&data); }").length);
  }
  for (const malformed of ["quote!(pub]", "quote! { pub fn f([)] {} }", "quote![pub"]) {
    assert(scan(generator.replace("quote! { pub struct #model {} }", malformed)).length);
  }
  const alias = generator.replace("pub struct #model {}", "pub use generated::#module::v1 as #module;");
  assert.deepEqual(scan(alias), []);
  assert(scan(alias, false).length);
  assert(scan(alias, true, '{path="local"}').length);
  assert(scan(alias.replace("quote! {", "custom::quote! {")).length);
  assert(scan("macro_rules! quote {} " + alias).length);
  assert(scan(alias.replace(" }; }", "")).length);
  assert.equal(scan(alias + " pub use generated::v1 as public_api;").length, 1);
  assert.equal(scan("pub use generated::{v1 as public_api}; " + alias).length, 1);
  assert(scan(generator, false).length);
  assert(scan(generator, true, '{path="local"}').length);
  for (const source of [generator + " pub fn extra() {}", generator + " mod quote {}",
    generator + " fn extra() { serde_json::to_string(&data); }",
    generator.replace("quote! {", "custom::quote! {"), "macro_rules! quote {} " + generator]) {
    assert(scan(source).length);
  }
});

test("runtime policy decisions and channel signals retain independent ownership and codec checks", () => {
  const policy = "enum RoutePolicy { Deny, Rule(Rule) } fn allowed(value: RoutePolicy) -> bool {" +
    "match value { RoutePolicy::Deny => false, RoutePolicy::Rule(_) => true } }";
  const event = policy.replaceAll("RoutePolicy", "TaskEvent");
  const sender = "fn send(sender: mpsc::Sender<TaskEvent>) { sender.try_send(TaskEvent::Deny); }";
  const scan = (body, proto = "message Other {}") => check([["src/state.rs", body], ["extra.proto", proto]]);
  scan(policy);
  scan(event + sender);
  for (const source of ["pub " + policy, "#[derive(Serialize)] " + policy, event,
    policy.split(" fn ")[0], policy + " fn send() { serde_json::to_vec(&data); }"]) {
    assert.throws(() => scan(source), /protobuf-first/u);
  }
  assert.throws(() => scan(policy, "message RoutePolicy {}"), /contract type/u);
  assert.throws(() => scan(policy, "enum Access { ACCESS_DENY = 0; ACCESS_RULE = 1; }"), /contract type/u);
});

test("local OS expressions and private concrete fields do not select crate exports", () => {
  verify(`
    pub(crate) struct Signals { #[cfg(unix)] stream: u8, #[cfg(windows)] event: u8, }
    impl Signals {
        pub(crate) fn read(&self) -> u8 {
            #[cfg(unix)] { self.stream }
            #[cfg(windows)] { self.event }
            #[cfg(not(any(unix, windows)))] { 0 }
        }
    }
  `);
  verify("fn local(x: Option<bool>) -> bool { match x { #[cfg(unix)] Option::Some(_) => true, _ => false } }");
});

test("conditional exports, macros and nested items still require target evidence", () => {
  for (const tail of [
    "#[cfg(windows)] pub use private::help;",
    "struct Choice { #[cfg(windows)] pub active: u8, }",
    "fn run() { #[cfg(windows)] { include!(\"bridge.rs\"); } }",
    "fn run() { #[cfg(windows)] { impl Choice { pub fn export() {} } } }",
    "fn run() { #[cfg(windows)] { emit!(); } }",
    "fn run() { #[cfg(windows)] #[custom] { } }",
    "macro_rules! m { () => { fn run() { #[cfg(windows)] { } } } }",
  ]) assert.throws(() => verify(tail), /insufficient compiler evidence/u);
});

test("a detached proof does not create a second production route or exempt its input", () => {
  const proof = '#![cfg(kani)] #[path="../src/private.rs"] mod helper; #[kani::proof] fn check() { assert!(true); }';
  const harness = source => [["proof/verification.rs", source]];
  verify("", harness(proof));
  assert.throws(() => verify("pub use private::help;", harness(proof)), /private.rs.*handwritten public API/u);
  for (const source of [proof.replace("kani)]", "any(kani, unix))]"), proof.split("#[kani")[0]]) {
    assert.throws(() => verify("", harness(source)), /shared across multiple/u);
  }
});

test("Wasm-only re-exports cannot inherit privacy from a native Cargo build", () => {
  const guarded = '#[cfg(all(feature="export", target_arch="wasm32"))] ';
  const bare = '#[cfg(all(target_arch="wasm32", target_os="unknown"))] ';
  const libdir = execFileSync("rustc", ["--print", "target-libdir", "--target=wasm32-unknown-unknown"], { encoding: "utf8" }).trim();
  if (!existsSync(libdir)) {
    assert.throws(() => verify(guarded + "pub use private::help;"), /insufficient compiler evidence.*wasm32-unknown-unknown/u);
    return;
  }
  verify(bare + "fn read() -> u8 { private::help() }");
  for (const cfg of [guarded, bare]) {
    assert.throws(() => verify(cfg + "pub use private::help;"), /private.rs.*handwritten public API/u);
  }
});

test("Wasm coverage defaults to every host feature set and rejects unusable profiles", () => {
  const all = [[], ["worker"], ["native"], ["native", "worker"]];
  const key = "kit/Cargo.toml";
  const reviewed = JSON.stringify({ [key]: "native" });
  assert.deepEqual(wasmConfigurations(all, key, undefined), all);
  assert.deepEqual(wasmConfigurations(all, "other/Cargo.toml", reviewed), all);
  assert.deepEqual(wasmConfigurations(all, key, reviewed), [[], ["worker"]]);
  for (const raw of ["{", "null", "[]", '{"kit/Cargo.toml":"unknown"}', '{"kit/Cargo.toml":[]}']) {
    assert.equal(wasmConfigurations(all, key, raw), undefined);
  }
});

test("verified SDK declarations preserve independent runtime imports without shadowing them", () => {
  const support = "src/generated/runtime.rs";
  const include = 'include!("../generated/runtime.rs");\n';
  const output = [
    "#[derive(Clone, Copy, Debug, Eq, PartialEq, thiserror::Error)]",
    'pub enum StatusReason { #[error("closed")] Closed }',
    "type SetupSignature = fn() -> StatusReason;",
    "const _: SetupSignature = self::setup;",
  ].join("\n");
  const scan = (source, generated, proven = true) => {
    const files = new Map([
      ["Cargo.toml", subscriber + '\ntower="0.5"'], ["schema.proto", store],
      ["src/layers/guard.rs", source], [support, generated],
    ]);
    const messages = [];
    analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: p => files.get(p),
      fail: m => messages.push(m) }, new Set(proven ? [support] : []));
    return messages.join();
  };
  const tracing = "use tracing_subscriber::fmt; fn init() { fmt::layer().json(); }";
  for (const source of [tracing, state, tower]) {
    assert.equal(scan(include + source, output), "");
    assert.match(scan(include + source, output, false), /contract type|JSON/u);
    assert.match(scan(include + include + source, output), /contract type|JSON/u);
    for (const unsafe of ["use local::*;", "macro_rules! bind { () => {} }", "mod tower {}",
      "type Mutex = Other;", "trait Service {}", "#[derive(Other)] struct Local;", "fn fmt() {}"]) {
      assert.match(scan(include + source, output + unsafe), /contract type|JSON/u);
    }
  }
  assert.match(scan(include + tracing + "fn load() { response.json(); }", output), /JSON/u);
  assert.match(scan(include + tower.replace("struct Gate", "pub struct Gate"), output), /public API/u);
  assert.match(scan(include + state.replace("slot:", "generation:"), output), /contract type/u);
});

test("large feature matrices retain their per-profile time allowance within an absolute ceiling", () => {
  assert.equal(matrixBudgetMs(1), 308_000);
  assert.equal(matrixBudgetMs(362), 3_196_000);
  assert.equal(matrixBudgetMs(512), 3_600_000);
  assert.equal(matrixBudgetMs(1024), 3_600_000);
});

test("a reviewed serializer template needs its entire regenerated item and never covers executable statements", () => {
  const writer = "pub(super) trait Vector: sealed::Member + ::buffa::Message + ::serde::Serialize {" +
    "fn encode(&self) -> ::zeroize::Zeroizing<Vec<u8>> {" +
    "let mut buffer = ::zeroize::Zeroizing::new(Vec::new());" +
    "::serde_json::to_writer_pretty(&mut *buffer, self); buffer } }";
  const quote = "use quote::quote; fn emit() { let _ = quote! { " + writer + " }; }";
  function scan({ source = quote, output = writer, pinned = true, regenerated = true, dependency = '"1"' } = {}) {
    const path = "tools/src/emit.rs";
    const target = "gen/fixture.rs";
    const files = new Map([["schema.proto", "message Entry {}"], [path, source], [target, output],
      ["tools/Cargo.toml", pkg("generator") + "[dependencies]\nquote=" + dependency]]);
    const findings = [];
    analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => findings.push(m) },
      new Set(regenerated ? [target] : []), { generatorInputs: new Set(pinned ? [path] : []) });
    return findings.filter(m => m.includes(path) && m.includes("handwritten JSON"));
  }
  assert.deepEqual(scan(), []);
  assert.deepEqual(scan({ output: writer.replace("&self)", "&self,)") }), []);
  for (const options of [
    { pinned: false }, { regenerated: false }, { dependency: '{path="local"}' },
    { output: writer.replace("buffer }", "other }") }, { output: writer.replace("Vector", "Other") },
    { source: quote.replace("quote! {", "custom::quote! {") }, { source: "macro_rules! quote {} " + quote },
    { source: quote.replace(", self);", ", #value);") },
    { source: quote.replace("sealed::Member", "public::Open"), output: writer.replace("sealed::Member", "public::Open") },
    { source: quote.replace("to_writer_pretty", "from_reader"), output: writer.replace("to_writer_pretty", "from_reader") },
  ]) assert.ok(scan(options).length > 0, JSON.stringify(options));
  assert.equal(scan({ source: quote + " fn extra() { ::serde_json::to_writer_pretty(&mut *buffer, self); }" }).length, 1);
});

test("quoted contract structs require a matching, unambiguous reproduced record", () => {
  const record = "pub struct Failure { pub reason: Reason, pub index: u32, }";
  const template = record.replace(": Reason", ": #reason");
  const emitter = 'use quote::quote; fn emit() { output("failure.rs", &[SCHEMA], quote! { ' + template + ' }); }';
  function scan(source, generated = [record], approved = true) {
    const path = "tools/src/emit.rs";
    const files = new Map([["schema.proto", "message Failure { string reason = 1; uint32 index = 2; }"],
      ["tools/Cargo.toml", pkg("generator") + '[dependencies]\nquote="1"'], [path, source]]);
    const outputs = new Set();
    for (const [index, item] of generated.entries()) {
      const output = "generated/" + index + "/failure.rs";
      files.set(output, item);
      outputs.add(output);
    }
    const found = [];
    analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => found.push(m) },
      outputs, { generatorInputs: new Set(approved ? [path] : []) });
    return found.filter(m => m.includes(path));
  }
  assert.deepEqual(scan(emitter), []);
  assert.deepEqual(scan(emitter.replace(template, record)), []);
  for (const output of [[], [record, record], [record.replace("Failure", "Request")],
    [record.replace("index", "step")], [record.replace("u32", "u64")]]) {
    assert.match(scan(emitter, output).join(" "), /duplicate/u);
  }
  assert.match(scan(emitter, [record], false).join(" "), /duplicate/u);
  for (const text of [emitter.replace("failure.rs", "other.rs"), emitter.replace("quote!", "other::quote!"),
    emitter + record, emitter + record.replace("pub struct Failure", "struct Local")]) {
    assert.match(scan(text).join(" "), /duplicate/u);
  }
});

test("a verified compiler may serialize only the closed native proof returned to its plugin", () => {
  const source = String.raw`use serde::Serialize;
    use buffa_codegen::generated::compiler::{CodeGeneratorRequest, code_generator_response::File};
    const SOURCE: &str = "api.proto";
    #[derive(Serialize)]
    struct Inventory { items: Vec<Consumer>, root: &'static str, schema: String, version: u8, }
    #[derive(Serialize)]
    struct Consumer { declaration: String, guard: &'static str, probe: String, source: String, }
    fn emit(request: &CodeGeneratorRequest) -> Result<File, GeneratorError> {
        let items = project(request)?;
        let proof = Inventory {
            items, root: "src/lib.rs", schema: format!("contract/proto/{SOURCE}"), version: 1,
        };
        let mut content = serde_json::to_string_pretty(&proof).map_err(|_| INVALID)?;
        content.push('\n');
        Ok(File { name: Some("api.native-api.json".into()), content: Some(content), ..Default::default() })
    }`;
  const proof = JSON.stringify({ version: 1, root: "src/lib.rs", schema: "contract/proto/api.proto",
    items: [{ declaration: "pub struct Entry {}", guard: "", probe: "fn verify(value: Entry) {}", source: "src/lib.rs" }] });
  const path = "tools/src/emit.rs", output = "gen/api.native-api.json";
  const manifest = pkg("generator") + '[dependencies]\nserde="1"\nserde_json="1"\n';
  function scan({ code = source, approved = true, generated = [output], receipt = proof, cargo = manifest } = {}) {
    const files = new Map([["contract/proto/api.proto", "message Entry {}"], ["tools/Cargo.toml", cargo],
      [path, code], ["src/lib.rs", "pub struct Entry {}"], ...generated.map(p => [p, receipt])]);
    const found = [];
    analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => found.push(m) },
      new Set(generated), { generatorInputs: new Set(approved ? [path] : []) });
    return found.filter(m => m.includes(path));
  }
  assert.deepEqual(scan(), []);
  for (const change of [
    { approved: false }, { generated: [] }, { generated: [output, "other/api.native-api.json"] },
    { receipt: proof.replace("api.proto", "alternate.proto") }, { receipt: proof.replace("src/lib.rs", "src/main.rs") },
    { receipt: proof.replace('"version":1', '"version":2') }, { receipt: "{}" },
    { cargo: manifest.replace('serde_json="1"', 'serde_json={path="local"}') },
    ...[["use serde", "use local"], ["serde_json::", "local::serde_json::"], ["struct Consumer", "pub struct Consumer"],
      ["guard: &'static str", "guard: Vec<u8>"], ["&proof", "&payload"], ["version: 1", "version: 2"],
      ["CodeGeneratorRequest)", "Payload)"], ["content.push", "send(&content); content.push"],
      ["Some(content)", "Some(payload)"], ["api.native-api.json", "response.json"],
      ["let proof", "let stolen = serde_json::to_string(&payload); let proof"],
    ].map(([a, b]) => ({ code: source.replace(a, b) })),
  ]) assert.match(scan(change).join(" "), /JSON/u, JSON.stringify(change));
  const other = "tools/src/output.rs", target = "gen/other.native-api.json";
  const extraReceipt = proof.replace("api.proto", "other.proto").replace("src/lib.rs", "other/src/lib.rs");
  const sibling = `pub(super) const SOURCE: &str = "other.proto";
    pub(crate) fn emit(request: &CodeGeneratorRequest) -> Result<[File; 2], GeneratorError> {
      let items = project(request)?;
      Ok([limits(request)?, inventory(Surface::Other, items)?])
    }`;
  const shared = source.replace("let proof =", `inventory(Surface::Api, items)
    }
    #[path = "output.rs"] pub(super) mod output;
    enum Surface { Api, Other, }
    fn inventory(surface: Surface, items: Vec<Consumer>) -> Result<File, GeneratorError> {
      let (name, root, source) = match surface {
        Surface::Api => ("api.native-api.json", "src/lib.rs", SOURCE),
        Surface::Other => ("other.native-api.json", "other/src/lib.rs", output::SOURCE,),
      };
      let proof =`).replace('root: "src/lib.rs"', "root").replace("{SOURCE}", "{source}")
    .replace('Some("api.native-api.json".into())', "Some(name.into())");
  function multi(code = shared, module = sibling, verified = true, otherProof = extraReceipt) {
    const files = new Map([["contract/proto/api.proto", "message Entry {}"], ["tools/Cargo.toml", manifest],
      [path, code], [other, module], [output, proof], [target, otherProof], ["contract/proto/other.proto", "message Data {}"]]);
    const results = [];
    analyzeProtobufBindings({ trackedFiles: new Set(files.keys()), readText: p => files.get(p), fail: m => results.push(m) },
      new Set([output, target]), { generatorInputs: new Set(verified ? [path, other] : [path]) });
    return results.filter(m => m.includes(path));
  }
  assert.deepEqual(multi(), []);
  for (const invalid of [
    multi(shared, sibling, false), multi(shared, sibling, true, proof), multi(shared, sibling, true, "{}"),
    multi(shared, sibling.replace("other.proto", "wrong.proto")), multi(shared, sibling.replace("Other", "Api")),
    multi(shared, `quote! { ${sibling} }`), multi(shared, sibling + " fn send() { inventory(Surface::Other, items); }"),
    multi(shared, sibling.replace("inventory(", "unused(")), multi(shared, sibling.replace("fn emit", "fn helper")),
    ...[["output.rs", "../output.rs"], ["other.native-api.json", "api.native-api.json"],
      ["output::SOURCE", "SOURCE"], ["Surface::Other =>", "_ =>"], ["other/src/lib.rs", "src/lib.rs"],
      ["Api, Other,", "Api, Other, New,"], ["let proof =", "send(items); let proof ="],
      ["proof).map_err", "input).map_err"], ["name.into()", "path.into()"], ["items, root,", "items, root: other,"],
    ].map(([a, b]) => multi(shared.replace(a, b))),
  ]) assert.match(invalid.join(" "), /JSON/u);
});
