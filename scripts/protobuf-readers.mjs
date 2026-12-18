// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { matcher } from "./protobuf-json.mjs";

// Borrowing, iterating and wiping the caller's storage are native concerns.
// Limit this recognition to the reviewed owner, its exact private layout and
// its typed accessors. No file, method body or record-shape check is skipped.
const cbor = "crates/cbor/src/general/";
const der = "crates/codec/src/der/";
const tlv = "crates/codec/src/tlv/";
const bytes = "&'a [u8]";
const received = "const fn received_bytes(&self) -> " + bytes;
const remaining = "const fn supplied_remainder(&self) -> " + bytes;
const consumed = "const fn consumed_bytes(&self) -> usize";
const declared = "const fn declared_value_length(&self) -> u64";

function cborOwners(file, owner) {
  switch (file) {
    case "cursor.rs":
      owner("Frames", "Cursor<'a>", `input: ${bytes}, offset: usize, consumed: ${bytes},
        remaining: ${bytes}, budget: Budget, lengths: LengthPolicy, failed: bool,`, [
        "fn new(input: &'a [u8], limits: Limits, lengths: LengthPolicy) -> Result<Self, CborError>",
        "fn consumed_bytes(&self) -> &'a [u8]", "fn remaining_bytes(&self) -> &'a [u8]",
      ]);
      break;
    case "encode.rs":
      owner("EncodeRequest", "EncodedCbor", "bytes: Zeroizing<Vec<u8>>,", ["fn as_bytes(&self) -> &[u8]"]);
      break;
    case "float.rs":
      owner("Float", "Float", "bits: FloatBits,", [
        ...[16, 32, 64].map((size) => `const fn binary${size}(bits: u${size}) -> Self`),
        "fn from_f64(value: f64) -> Self", "const fn width(&self) -> FloatWidth", "fn bits(&self) -> u64",
        "fn is_nan(&self) -> bool", "fn is_finite(&self) -> bool", "fn to_f64(&self) -> f64",
      ]);
      break;
    case "read_header.rs":
      owner("Header", "Header<'a>", `encoded: ${bytes}, major: MajorType, width: ArgumentWidth, argument: Option<u64>,`, [
        received, "const fn major_type(&self) -> MajorType", "const fn argument_width(&self) -> ArgumentWidth",
        "fn argument(&self) -> Option<u64>", "fn has_preferred_argument(&self) -> Option<bool>",
        "fn has_preferred_float(&self) -> Result<Option<bool>, CborError>", "const fn is_float(&self) -> bool",
        "fn float(&self) -> Result<Option<Float>, CborError>", "fn simple_value(&self) -> Result<Option<u8>, CborError>",
      ]);
      break;
    case "receipt.rs":
      owner("Frame", "Frame<'a>", `pub(super) encoded: ${bytes}, pub(super) body: ${bytes},
        pub(super) header: Header<'a>, pub(super) limits: Limits, pub(super) lengths: LengthPolicy,`, [
        received, "const fn header(&self) -> &Header<'a>",
        "fn validate(&self, profile: Profile, limits: Limits) -> Result<Item<'a>, CborError>",
        ...Object.entries({
          integer: "Integer", float: "Float", simple_value: "u8", as_bool: "bool", as_bytes: bytes,
          as_text: "&'a str", string_chunks: "StringChunks<'a>", children: "Cursor<'a>", tagged_bytes: "TaggedBytes<'a>",
        }).map(([name, type]) => `fn ${name}(&self) -> Result<${type}, CborError>`),
      ]);
      owner("Frame", "Item<'a>", "frame: Frame<'a>, profile: Profile,", [
        "const fn frame(&self) -> &Frame<'a>", "const fn profile(&self) -> Profile",
        "fn children(&self) -> Result<ItemChildren<'a>, CborError>",
      ]);
      owner("Frames", "ItemChildren<'a>", "frames: Cursor<'a>, profile: Profile,", []);
      owner("TaggedBytes", "TaggedBytes<'a>", `tag: u64, outer: ${bytes}, payload: ${bytes},`, [
        "const fn tag(&self) -> u64", received, "const fn payload_bytes(&self) -> &'a [u8]",
        "fn validate_embedded(&self, profile: Profile, limits: Limits,) -> Result<Item<'a>, CborError>",
      ]);
      owner("Chunks", "StringChunks<'a>", `remaining: ${bytes}, definite: bool, done: bool,`, []);
      break;
  }
}

function tlvOwners(file, owner) {
  if (file === "read_prefix.rs") {
    for (const kind of ["Identifier", "Length"]) {
      const type = "CodecTlv" + kind;
      const accessor = kind === "Length" ? "length_octets" : "identifier_bytes";
      owner(kind, kind + "<'a>", `bytes: ${bytes}, remainder: ${bytes}, receipt: ${type},`, [
        `const fn ${accessor}(&self) -> ${bytes}`, remaining, consumed, ...(kind === "Length" ? [declared] : []),
        `const fn contract(&self) -> &${type}`, `fn into_contract(self) -> ${type}`,
      ]);
    }
  }
  if (file !== "view.rs") return;
  owner("Header", "Header<'a>", `pub(super) identifier: ${bytes}, pub(super) length_octets: ${bytes},
    pub(super) received: ${bytes}, pub(super) remainder: ${bytes}, pub(super) receipt: proto::CodecTlvHeader,`, [
    "const fn identifier_bytes(&self) -> &'a [u8]", "const fn length_octets(&self) -> &'a [u8]",
    received, remaining, declared, consumed, "const fn contract(&self) -> &proto::CodecTlvHeader",
    "fn into_contract(self) -> proto::CodecTlvHeader",
  ]);
  owner("Frame", "Frame<'a>", `pub(super) header: Header<'a>, pub(super) received: ${bytes},
    pub(super) contents: ${bytes}, pub(super) received_span: proto::CodecByteSpan,
    pub(super) contents_span: proto::CodecByteSpan, pub(super) consumed: u64,`, [
    "const fn header(&self) -> &Header<'a>", received, "const fn value_bytes(&self) -> &'a [u8]", consumed,
    "fn into_contract(self) -> proto::CodecTlvFrame",
  ]);
}

function derOwner(owner) {
  owner("ReadRequest", "DerReader<'a>", `input: ${bytes}, inner: SliceReader<'a>, limits: DerLimits,
    container: Container, depth: usize, elements: usize, values: usize, previous: Option<${bytes}>,
    failed: Option<DerErrorReason>,`, [
    ...Object.entries({
      unsigned_integer: bytes, integer: "DerIntegerRef<'a>", boolean: "bool", octet_string: bytes,
      bit_string: "DerBitStringRef<'a>", null: "()", object_identifier: "DerOidRef<'a>", utf8_string: "&'a str",
    }).map(([name, type]) => `fn read_${name}(&mut self) -> Result<${type}, DerError>`),
    ...["sequence", "set_of"].map((name) =>
      `fn read_${name}<T>(&mut self, decode: impl FnOnce(&mut Self) -> Result<T, DerError>,) -> Result<T, DerError>`),
    "fn is_finished(&self) -> bool", "fn finish(&mut self) -> Result<(), DerError>",
  ]);
}

export function readerBindings(path, tokens, contract, lex, bindings) {
  const root = [cbor, der, tlv].find((prefix) => path.startsWith(prefix));
  if (!root || !contract.codec?.messages.size) return;
  const file = path.slice(root.length);
  const prefix = root === der ? "CodecDer" : root === cbor ? "CodecGeneralCbor" : "CodecTlv";
  const { find, body } = matcher(tokens, lex);
  function present(suffix) {
    const name = prefix + suffix;
    return contract.names.has(name.toLowerCase()) && contract.codec.messages.has(name);
  }
  function owner(schema, name, fields, methods) {
    if (!present(schema)) return;
    const type = find(`pub struct ${name} { ${fields} }`);
    if (!type) return;
    bindings.add(type.start);
    const scope = body(find((name.includes("<") ? "impl<'a> " : "impl ") + name + " {"));
    if (!scope) return;
    for (const method of methods) {
      const header = find("pub " + method + " {", scope);
      if (header) bindings.add(header.start);
    }
  }
  if (root === cbor) cborOwners(file, owner);
  if (root === tlv) tlvOwners(file, owner);
  if (root === der && file === "read.rs") derOwner(owner);
  if (root === der && file === "decode.rs" && present("DecodeRequest")) {
    const decode = find("pub fn decode_der<'a, T>(input: &'a [u8], limits: DerLimits," +
      "decode: impl FnOnce(&mut DerReader<'a>) -> Result<T, DerError>,) -> Result<T, DerError> {");
    if (decode) bindings.add(decode.start);
  }
}
