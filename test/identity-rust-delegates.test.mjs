// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { messageProbe } from "../scripts/rust-identity-delegates.mjs";

test("codec consumers resolve the exact generated message through an immutable owner", () => {
  const declaration = "pubfndecode(bytes:&[u8])->Result<SensitiveEvent,IdentityProtoCodecError>";
  const shape = "pubstructSensitiveEvent{inner:pb::Event,}";
  const probe = messageProbe(declaration, shape);
  assert.ok(probe);
  assert.match(probe, /message::<::reallyme_identity_proto::generated::proto::reallyme::identity::v1::Event>\(value.as_proto\(\)\)/u);
  assert.match(probe, /Result<crate::SensitiveEvent, crate::IdentityProtoCodecError> = crate::decode;/u);
  for (const changed of ["pubinner:pb::Event", "inner:pb::Other", "inner:local::Event", "inner:pb::Event,shadow:u8"]) {
    assert.equal(messageProbe(declaration, shape.replace("inner:pb::Event", changed)), undefined);
  }
  for (const changed of ["&mut[u8]", "String", "&[u8],extra:u8", "&str,extra:&str"]) {
    assert.equal(messageProbe(declaration.replace("&[u8]", changed), shape), undefined);
  }
  assert.equal(messageProbe(declaration.replace("IdentityProtoCodecError", "Other"), shape), undefined);
});

test("encoding consumes a generated message and retains the guarded output", () => {
  const declaration = "pubfnencode(input:&status_pb::List,)->Result<Zeroizing<Vec<u8>>,IdentityProtoCodecError>";
  const probe = messageProbe(declaration, "");
  assert.ok(probe);
  assert.match(probe, /::reallyme_ssi_proto::generated::proto::identity::status::v1::List/u);
  assert.match(probe, /Result<::zeroize::Zeroizing<Vec<u8>>, crate::IdentityProtoCodecError>/u);
  for (const result of ["Vec<u8>", "String", "pb::List", "Zeroizing<Box<List>>"]) {
    assert.equal(messageProbe(declaration.replace("Zeroizing<Vec<u8>>", result), ""), undefined);
  }
  assert.equal(messageProbe(declaration.replace("status_pb", "local"), ""), undefined);
});
