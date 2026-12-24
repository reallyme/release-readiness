// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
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
