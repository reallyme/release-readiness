// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { boundedDecodeIndex } from "../scripts/sdk-go-decoders.mjs";

const example = `package identity
import (
  pb "github.com/reallyme/identity/packages/go/gen/example"
  "google.golang.org/protobuf/proto"
)
func read(wire []byte) bool {
  result := new(pb.Response)
  if err := (proto.UnmarshalOptions{RecursionLimit: 12}).Unmarshal(wire, result); err != nil {
    return false
  }
  return true
}`;

function site(source, owner = "read", delta = 0) {
  const position = Buffer.byteLength(source.slice(0, source.indexOf(".Unmarshal(wire") + 1));
  return boundedDecodeIndex(source, ["read.go", owner, position + delta, 12, "result", "!=",
    "gen/example/example.pb.go", "Response"]);
}

test("Go decoding requires a fresh generated destination at the observed byte position", () => {
  assert.equal(typeof site(example), "number");
  assert.equal(typeof site("// π\n" + example), "number");
  assert.equal(site(example, "other"), undefined);
  assert.equal(site(example, "read", 1), undefined);
  for (const [before, after] of [
    ["google.golang.org/protobuf/proto", "other/proto"], ['"google.golang.org', 'shadow "google.golang.org'],
    ['pb "github.com', '// pb "github.com'], ['pb "github.com', 'newpb "github.com'],
    ["gen/example", "gen/wrong"], ["pb.Response", "pb.Private"], ["new(pb.Response)", "existing"],
    ["proto.UnmarshalOptions", "custom.UnmarshalOptions"], ["Limit: 12", "Limit: 0"],
    ["wire, result", "wire, copy"], ["err != nil", "err == nil"], ["!= nil", "!= nil && false"],
    ["if err :=", "result.Reset()\n  if err :="], ["wire, result", "data, result"],
    ...["Merge", "DiscardUnknown", "AllowPartial"].map(option => ["{RecursionLimit", "{" + option + ": true, RecursionLimit"]),
  ]) {
    assert.equal(site(example.replace(before, after)), undefined, after);
  }
});
