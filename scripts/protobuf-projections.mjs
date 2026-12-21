// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";

// JOSE distributes schema projections beside their adapters. Validate the
// complete input set and every destination before trusting any projection.
// Hashes detect drift between builds. Only independent regeneration in the
// protobuf lane establishes that the listed bytes came from the generator.
export const projectionInventory = "gen/projections/jose.json";
const operationSchema = "crates/proto/proto/reallyme/jose/v1/jose.proto";
const projectionHeader = "// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited\n//\n" +
  "// SPDX-License-Identifier: MIT OR Apache-2.0\n\n" +
  "// Derived from the protobuf contract. Change the schema and regenerate.\n";
// Closed generator outputs that do not correspond one-to-one to a view.
// In particular, never admit a new Rust module by directory prefix.
const projectionRoots = [
  /^crates\/(?:ffi|wasm)\/src\/generated_contract\/abi\.rs$/u,
  /^crates\/jose\/src\/generated_contract\/(?:mod|policy_defaults(?:_tests)?)\.rs$/u,
  /^crates\/jose\/src\/(?:jwt\/(?:validate_header|unsigned)|jws\/parse_header|jwe\/validate_header)\.reader\.rs$/u,
  /^crates\/jose\/src\/(?:jwe\/(?:validate_ephemeral_key\.PublicEphemeralJwk|validate_header\.(?:PublicEpkJwk|RawCompactJweProtectedHeader)|encrypt\.SerializableCompactJweProtectedHeader)|jws\/encode_x509_protected_header\.X509ProtectedHeader|jwt\/(?:claims\/deserialize_audience\.AudienceWire|validate_header\.JwtHeader|unsigned\.UnsignedJwtHeader))\.rs$/u,
  /^crates\/jose\/src\/(?:map_failure|jws\/transport\/map_reason|jwk\/(?:usage|member_names|borrow_contract_members))\.rs$/u,
  /^crates\/proto\/src\/generated\/(?:package|contract_values)\.rs$/u,
  /^packages\/ts\/src\/(?:proto|proto\/contract-values|wasmModuleTypes|sdk-models|facade-shapes|contract-verification)\.ts$/u,
  /^packages\/swift\/Sources\/ReallyMeJOSE\/(?:Domain|Contract(?:Values|Algorithms|Verification|Memory)|Clear(?:Jws|Jwe|Jwt|Operation)Memory)\.swift$/u,
  /^packages\/kotlin\/src\/main\/kotlin\/me\/really\/jose\/(?:Domain|Contract(?:Values|Algorithms|Verification))\.kt$/u,
];

function schemaDestinations(schema) {
  const paths = new Set();
  for (const [, name, scope] of schema.matchAll(/^\/\/ Rust selector: (\w+); (public|crate|ffi); \w+; \w+$/gmu)) {
    const module = name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase();
    const base = "crates/" + (scope === "ffi" ? "ffi" : "jose") + "/src/generated_contract/" + module;
    paths.add(base + ".rs");
    paths.add(base + "_tests.rs");
  }
  for (const [, file, name] of schema.matchAll(/^\/\/ Rust view: (jw[ekst](?:\/\w+)+)\.rs#(\w+)$/gmu)) {
    paths.add("crates/jose/src/" + file + "." + name + ".rs");
  }
  for (const [, file] of schema.matchAll(/^ *\/\/ Rust adapter: ((?:jw[ekst]|wire)(?:\/[a-z][a-z_0-9]*)*)\.rs#[a-z]\w*$/gmu)) {
    paths.add("crates/jose/src/" + file + ".adapters.rs");
  }
  return paths;
}

export function verifiedProjections(files, readText, fail) {
  if (!files.has(projectionInventory)) return new Set();
  const invalid = () => {
    fail("invalid or stale schema projection inventory");
    return new Set();
  };
  const raw = readText(projectionInventory);
  if (Buffer.byteLength(raw) > 128 * 1024) return invalid();
  let index;
  try {
    index = JSON.parse(raw);
  } catch {
    return invalid();
  }
  if (index?.version !== 1 || !Array.isArray(index.inputs) || !Array.isArray(index.outputs) ||
      !index.outputs.length || index.outputs.length > 512) return invalid();
  const inputs = [
    "buf.yaml", "buf.gen.yaml", "scripts/read-proto-schema.mjs",
    "packages/ts/src/proto/generated/reallyme/jose/v1/jose_pb.ts",
    ...(files.has("scripts/generate-native-abi.mjs") ? [
      "crates/ffi/include/reallyme_jose.h",
      "packages/kotlin/src/main/kotlin/me/really/jose/ReallyMeJoseNative.kt",
    ] : []),
    ...[...files].filter(path => /^(?:crates\/proto\/proto|contracts)\/.+\.proto$/u.test(path) ||
      /^scripts\/generate-[\w-]+\.mjs$/u.test(path)),
  ].sort();
  if (!inputs.includes(operationSchema) || !inputs.includes("scripts/generate-contract-values.mjs") ||
      !files.has(".github/workflows/protobuf-ci.yml") ||
      !/^ +run: node \.release-readiness\/scripts\/run-consumer-check\.mjs --generated-freshness --policy-only$/mu
        .test(readText(".github/workflows/protobuf-ci.yml"))) return invalid();
  const hash = source => createHash("sha256").update(source).digest("hex");
  if (inputs.some(path => !files.has(path))) return invalid();
  const expected = inputs.map(path => [path, hash(readText(path))]);
  const schema = readText(operationSchema);
  if (Buffer.byteLength(schema) > 8 * 1024 * 1024 || !/^package reallyme\.jose\.v1;$/mu.test(schema)) return invalid();
  const outputs = projectionOutputs(files, readText, schema, index.outputs, hash);
  if (!outputs) return invalid();
  // Exact serialization rejects duplicate keys, reordered rows and extra data.
  if (raw !== JSON.stringify({ version: 1, inputs: expected, outputs }, null, 2) + "\n") return invalid();
  return new Set(outputs.map(([path]) => path));
}

function projectionOutputs(files, readText, schema, entries, hash) {
  const destinations = schemaDestinations(schema);
  const outputs = [];
  let previous = "";
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") return null;
    const [path] = entry;
    if (path <= previous || !files.has(path) ||
        (!destinations.has(path) && !projectionRoots.some(pattern => pattern.test(path)))) return null;
    const source = readText(path);
    if (!source.startsWith(projectionHeader) || Buffer.byteLength(source) > 8 * 1024 * 1024 ||
        /[\0\uFFFD]|\b(?:no_mangle|export_name|wasm_bindgen|link_name|_cdecl|_silgen_name)\b/u.test(source)) return null;
    outputs.push([path, hash(source)]);
    previous = path;
  }
  return outputs;
}
