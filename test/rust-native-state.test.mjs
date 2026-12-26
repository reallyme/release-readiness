// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { rustTokens } from "../scripts/rust-native-declarations.mjs";
import { distinctNativeState, privateTransport, stateConsumers } from "../scripts/rust-native-state.mjs";

const serve = "crates/http/src/serve.rs";
const exchange = "crates/mdoc-reader/src/define_completed_exchange.rs";
const message = "crates/proto/proto/reallyme/wallet/v1/wallet_operation.proto";
const reader = "crates/proto/schema/reallyme/mdoc/native/v1/reader.proto";
const outputs = [
  "crates/proto/src/generated/buffa/reallyme.wallet.v1.wallet_operation.rs",
  "crates/proto-codec/src/define_json_roots.rs",
  "crates/mdoc-reader/src/define_delivered_reader_response_view.rs",
];
const request = `
use reallyme_wallet_proto::generated::proto::reallyme::wallet::v1 as pb;
use reallyme_wallet_proto_codec::decode::decode_wallet_operation_request;
use reallyme_wallet_proto_codec::{wallet_proto_from_json, wallet_proto_to_json};
struct ConnectRequest { message: pb::WalletOperationRequest, prefers_json: bool, accepts_brotli: bool, }
fn read() {
    let message = if json { wallet_proto_from_json(json) } else { decode_wallet_operation_request(&body) };
    Ok(ConnectRequest {message, prefers_json, accepts_brotli,})
}`;
const response = `
use mdoc_proximity::{SessionControl,SessionError,UnverifiedEncryptedSessionResponse,UnverifiedSessionResponse,};
pub(crate) enum ReceivedResponse<'a> {
    Plain(UnverifiedSessionResponse<'a>), Draft(UnverifiedEncryptedSessionResponse<'a>),
}
impl ZeroizeOnDrop for ReceivedResponse<'_> {}
fn with_response() {}
include!("define_delivered_reader_response_view.rs");`;

function check(path, body, { inputs = [reader, message], generated = outputs, shared = [] } = {}) {
  const localState = stateConsumers({
    cargo: () => new Map(), generatorInputs: new Set(inputs), generated: new Set(generated),
  }, { reachable: new Set([path]), shared: new Set(shared) });
  const tokens = rustTokens(body);
  const index = tokens.findIndex(t => ["enum", "struct"].includes(t.value));
  return privateTransport({ path, language: "rs", contract: { localState }, tokens }, index, tokens[index + 1].value);
}

test("runtime transport shells require their own generated inputs, outputs and private type", () => {
  for (const [path, body, keyword] of [[serve, request, "struct"], [exchange, response, "pub(crate) enum"]]) {
    assert.equal(check(path, body), true);
    assert.equal(check(path, body, { generated: [] }), false);
    assert.equal(check(path, body, { inputs: [] }), false);
    assert.equal(check(path, body, { shared: [path] }), false);
    assert.equal(check(path + ".copy", body), false);
    assert.equal(check(path, body.replace(keyword, "pub " + keyword.split(" ").at(-1))), false);
    assert.equal(check(path, body.replace(keyword, "#[derive(serde::Serialize)] " + keyword)), false);
  }
  assert.equal(check(serve, request.replace("reallyme_wallet_proto::", "other::")), false);
  assert.equal(check(serve, request.replace("prefers_json: bool", "prefers_json: String")), false);
  assert.equal(check(exchange, response.replace("include!", "other!")), false);
});

test("a private executor step cannot duplicate a release job field even in its last variant", () => {
  const path = "crates/provider/src/task_executor.rs";
  const owner = {
    path: "crates/proto/tools/release/wallet/release/v1/evidence.proto", kind: "message",
    fields: new Map([["name", "string"], ["number", "uint32"], ["status", "string"], ["conclusion", "string"]]),
  };
  const contract = { generatorInputs: new Set([owner.path]) };
  const check = extra => {
    const tokens = rustTokens(`enum Step { ${"Read, " + Array.from({length: 50}, (_, i) => "Read" + i + ", ").join("")} ${extra} }
      struct Turn { step: Step, }
      fn schedule(&mut self, step: Step, result: bool) { match (step, result) { (Step::Read, _) => () } }`);
    return distinctNativeState({ path, tokens, language: "rs", contract }, 0, "Step", [owner]);
  };
  assert.equal(check("Done"), true);
  assert.equal(check("Job { name: String, number: u32, status: String, conclusion: String }"), false);
  assert.equal(check("Done { conclusion: String }"), false);
});
