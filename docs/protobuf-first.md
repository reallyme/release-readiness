# Protobuf-first release checks

## Protobuf-first architecture — mandatory

**Contract generation is mandatory.** Protocol Buffers are the single source
of truth for externally observable data models, APIs, and wire formats.
Define the contract in `.proto` first, then generate the corresponding code
for every supported language. This includes idiomatic SDK APIs, SDK-specific
domain types, and public error codes.

See [Engineering Philosophy](https://github.com/reallyme/.github/blob/HEAD/ENGINEERING_PHILOSOPHY.md)
and [Architecture Standards](https://github.com/reallyme/.github/blob/e06ea96b209f3e2037f3414024508b78832d0986/ARCHITECTURE.md).

### What the schema must define and generators must produce

- Public contract APIs, operations, services, and wire method signatures.
- Requests, responses, results, options, and policies.
- Data models, enums, constants, identifiers, and error codes.
- Events, persisted records, and inter-service messages.
- JSON representations, field names, serializers, and deserializers.
- Cross-language interfaces, SDK models, and FFI contracts.
- Provider interfaces and capability contracts.

### Permitted handwritten code

- Business logic, algorithms, semantic validation, and security checks.
- Private types that enforce invariants without duplicating contract types
  or defining a wire format.
- Cryptographic provider integration.
- Memory ownership, zeroization, and resource management.
- Platform integration, I/O, and runtime orchestration.
- Thin adapters that implement generated interfaces or bind them to a runtime.
- Tests and independent conformance verification.

### Prohibited implementations

- Constructing, parsing, or serializing JSON by hand.
- Declaring handwritten contract APIs, DTOs, request models, or response models.
- Duplicating a protobuf-defined type or maintaining a parallel representation.
- Maintaining field mappings, enum tables, or wire constants by hand when
  they can be generated.
- Adding convenience APIs that introduce another contract.
- Editing generated code directly.
- Encoding non-wire Rust signatures, lifetimes, borrowing rules, traits,
  trait bounds, or `pub fn` forwarding shims to `*_impl` in protobuf
  `FileOptions`. This includes messages referenced by file options.
- Writing repository-specific native Rust generators such as
  `generate-native.py` or `native-*.mjs`, or inferring Rust borrows or
  lifetimes in JavaScript or TypeScript code generation.
- Checking in duplicate `generated/` trees. Keep one authoritative copy of
  each output and reference it from consumers.

These rules apply equally to adapters, wrappers, and facades.

### When standard generation is insufficient

For wire contracts, extend the schema, annotations, or shared generator
and regenerate the required representation. Preserve the wire format
mandated by each external standard, including JSON, CBOR, and other
protocol-specific encodings. Derive those representations from the schema.

Keep Rust implementation details in Rust. If a repository-local architecture
lint requires generating non-wire Rust signatures from `.proto`, fix the lint.
Keep checks for wire contracts, SDK and FFI boundaries, and duplicate APIs.

### Enforcement

CI must reject generated-code drift, unapproved public APIs, handwritten
contract definitions, and unauthorized serialization implementations.
Regenerate and compare outputs. Use compiler or lint checks for each supported
language to verify that public declarations and codecs come from the schema.

**Protobuf defines the contract. Generators produce the interface. Rust
implements the behaviour. Adapters integrate the runtime.**

## Source checks

The shared runner checks tracked Rust, TypeScript, JavaScript, Swift, Kotlin,
Java, C#, Go, and Python sources whenever the repository tracks protobuf
schemas. The same gate runs for workflow, dependency, and release checks.
Tooling and fixture directories confer no exemption. Dedicated tests may
verify protocol examples. A module that also serves production code remains
subject to production checks.

The runner checks file option declarations and assignments, including
referenced messages, and looks for native generator entry points, Rust
API templates, and borrow inference. Emitting Rust wire records alone
does not establish a native API. It reports duplicate `generated/`
trees with identical relative paths and bytes, including copies of `gen/`.
Distinct outputs for different crates and languages may use separate roots.

Rust integration tests are identified from Cargo targets. Helpers must be
reachable exclusively through tests or test-only module edges. A private
module may contain native implementation types. The checker uses `rustc`
diagnostics to establish effective visibility across supported feature
combinations. Missing compiler evidence produces one blocking `EVIDENCE-004`
per library. JSON and SARIF reports list the affected declarations in
`relatedLocations`. A single Cargo build or `publish = false` cannot
establish that a declaration stays internal. Duplicate contracts and
handwritten codecs remain prohibited regardless of visibility.

For library targets with tracked manifests, the checker uses offline Cargo
in a clean copy of tracked Rust sources and Cargo manifests. Standalone
compilation is reserved for sources without a Cargo manifest. Cache dependencies
first. Registry dependencies require a tracked lockfile. For registry
build scripts or procedural macros, supply the SHA-256
of the reviewed lockfile through `RELEASE_READINESS_CI_CARGO_LOCK_SHA256`
in a protected environment. Never derive approval from the checkout under
review. Local build scripts and procedural macros remain unsupported.

Rust C, JNI, and WebAssembly exports require matching top-level declarations
in verified generator output. Match the Rust name,
export name, ABI, safety, named lifetime parameters and their uses,
parameter names and types, return type, and
WebAssembly binding options. C and JNI declarations may use an `extern`
block. Unsupported or conditional declarations cannot authorize an export.
The checker still inspects the body and adjacent declarations.

As of `0.9.23`, prefer unchanged Rust `pub use` re-exports for generated
constants. A public integer constant may directly reference a generated
constant of the same name and type through a verified module path. Generate
renamed constants. Local Cargo path dependencies require Python 3.11 or
newer to resolve tracked TOML manifests. A private Rust `extern` function
still needs generated evidence if it exports a symbol. Hiding a public
helper from documentation does not make it private.

Generate Swift linkage declarations directly where possible. A handwritten
`@_silgen_name` import must match one unconditional, schema-attributed Swift
declaration in tracked Buf output. The checker compares the symbol, Swift
name, ordered parameter types, pointer mutability and optionality, and result
type. It accepts bodyless, non-public imports with primitive ABI types.
Collected diagnostics are unique by file, line, and rule.

The Rust `GuardedOwnedView` implementation in `crates/proto/src/guarded_view.rs`
may implement `serde::Serialize` solely to deny access. It must ignore the
serializer and unconditionally return `PROVIDER_ACCESS_DENIED` without
reading the view. The public API checks still apply.

The RFC 8259 decoder may borrow `RawValue` for bounded framing into
generated codec messages. Keep the input, depth, Unicode, and duplicate-key
checks. Only the configured `reallyme-buffa` scalar traits for `SecretBytes`
and `SecretString` may bind Serde to those storage owners. The checker
matches specific Rust tokens and generator settings. Changes to these
patterns require review. Generate ProtoJSON entry points, field mappings,
and numeric rules. Keep resource limits in place when moving these rules.

In `@reallyme/codec`, keep `serializeExactBinary` private to the TypeScript
package. Only `operationContract.ts` and tests may import it. Use the
generated request descriptor, write into one exact-size buffer, and wipe
it on failure and after use. Do not expose the writer through npm subpaths
or re-exports.

The check rejects handwritten public declarations, schema name collisions,
contract-shaped type names, matching record field sets of two or more fields,
and common JSON codecs and literal constructions. Diagnostics identify the
file and line. Keep invariant types private and implement the generated
interface directly. Regenerate missing API declarations from the schema.

A private Next.js application with no package entry points may export its
recognized App Router UI hooks and internal component and library helpers.
Use the nearest tracked package manifest to establish ownership. The
source check still validates their bodies and types. A route that declares
`force-static` and disables revalidation may export a GET hook. Dynamic routes
and other methods retain the application API checks. A configured Fumadocs
application may also export its MDX build configuration.

Keep implementation helpers private. For Rust operations on a contract
boundary, generate the interface or bind the implementation to the schema
with a generated function-pointer check or compiler-verified declaration.
A message definition alone cannot authorize a method. Guarded Buffa storage requires
unconditional production wiping. Swift and Kotlin public declarations must
come from generated code.
A TypeScript re-export cannot establish an implementation's parameter or
return types. Keep internal validation helpers out of package entry points.

### Reviewed Rust-only methods

For public Rust functions and methods outside wire and FFI contracts, set
`RELEASE_READINESS_CI_RUST_API_ROOT` in the protected launcher before starting
the runner. Use the absolute path to a separate, read-only checkout of an
independently approved revision of the same repository. Keep the original
Cargo manifests and Rust sources at their repository-relative paths. Never
populate this checkout from the change being checked. An intentional API
change requires a fresh independent review.

The runner compares the Cargo library, public module path, owner when present,
and declaration, including lifetimes, mutability and return type.
It checks visibility with the compiler across supported builds. This covers
unconditional free functions and inherent functions on same-module types
with private primitive storage. For these owners a `Request`, `Response`,
`Policy` or `Options` suffix alone does not establish a wire contract.
Signatures may use primitives, `Self`, borrows,
slices, arrays and tuples. Implementation bodies may change. Checks for RPCs,
duplicate wire types, codecs and ABI exports still apply. Trait methods, type
aliases and conditional signatures receive no approval through this path.
A symbol name alone cannot approve a Rust function in the rustdoc inventory.

### Compiler-verified Rust APIs

For schema-defined APIs with generic, borrowed, async or unsafe functions,
traits or opaque handles, use an approved shared generator to project the
contract into a `*.native-api.json` file under a verified output root.
Generate both the declaration and a Rust consumer independently of the
implementation. Never copy signatures from the source being checked.

Use version `1`, repository-relative `schema` and library `root` paths and
an `items` array. Each item gives the Rust `source` path, exact `declaration`
with empty bodies or private storage omitted, the crate-level `guard`
(`#[cfg(...)]` or an empty string), and a `probe` with explicit imports and
one `fn verify` that uses the API. Set `scope` to `module` only when the
probe needs access to the declaring module. Emit UTF-8 JSON with unique
keys and either compact or two-space formatting.

The checker matches the declaration and compiles the consumer in a disposable
snapshot. The probe must resolve to that declaration and agree on availability
in every supported build. Missing proof blocks release. Continue generating
wire formats, serializers, SDK data models, records and public error contracts.

### Generated source evidence

Use a protected CI launcher to pass `generatorEnvironment(approvedSpec)` from
`scripts/provenance.mjs` in the runner's startup environment. The shared job
supplies the reviewed `buildGeneratorPolicy` inputs, including the approved
configuration root, pinned tools, commands and output paths. Build
this environment from independently reviewed inputs before running candidate
code. Never take the approval from the checkout being verified.

The runner inventories tracked schemas and tracked files at or below the
approved output paths in memory. It stages only the declared inputs
and compares the clean rebuild's exact paths and bytes, including packaged
copies. No per-repository JSON file is required. A tracked inventory, if
present, must also pass. Use the same trusted launcher for local verification.

The checker groups marked Buf outputs and unverified schema projections
under one blocking `PROVENANCE-005` finding when regeneration evidence is missing.
Use `relatedLocations` in JSON or SARIF for the full list of affected files.
It still checks duplicate contracts, security policies and source limits.
Successful regeneration also covers outputs without a generator header.

Alternatively, track `gen/provenance.json` using `generateProvenanceManifest`
and set `RELEASE_READINESS_GENERATOR_POLICY` to the absolute path of a reviewed
JSON file outside the checkout. Choose one approval source. Use
`buildGeneratorPolicy` from
`scripts/provenance.mjs` to hash the reviewed executables, configuration
and extra inputs. Review and pin the result independently before CI uses it.
Do not rebuild the approval from the candidate checkout during verification.
The policy contains these fields.

- `generators` maps each executable basename to `version`, `executablePath`,
  `executableDigest`, `configPath` and `configDigest`. Use absolute executable
  paths outside the checkout and repository-relative configuration paths.
- `commands` is an ordered list of `[absoluteExecutablePath, arguments]` pairs.
  Supply arguments as an array of strings. For `buf generate`, pass
  `--template` followed by inline v2 JSON. Set each plugin's `local` field
  to its absolute executable path and include its pin in `generators`.
- `inputs` maps additional tracked inputs to lowercase SHA-256 hex digests.
  Use `{}` when the schemas and generator configurations suffice.
- `outputDirectories` accepts repository-relative directories and exact file
  paths. List individual outputs that share a directory with handwritten
  source. A directory covers every tracked file beneath it, including packaged copies.

Keep the policy, executables, interpreters and plugins under operator control.
Pin the entire toolchain and review every argument. Commands run with the
caller's privileges in a fresh directory containing the declared inputs.
The checker compares the exact output paths and bytes. A mismatch or missing
proof blocks generated status. Run `assertGeneratedProvenancePolicy` before
using generated exclusions in a consumer checker.

Declare schema-bound native invariants in `nativePrimitiveMappings` and
verify them with `assertNativePrimitiveMappingsPolicy`. Use
`assertSemanticContractPolicy` and the native compiler and lint checks for
each SDK to verify the published API.

## Repository contract

Any archetype that opts in declares its shared schemas, a tracked contract
document, and a named CI verification step. Use `contracts/README.md` or the
tracked document that owns the boundary, such as an application contract's
README. Use the exact links above, including `HEAD` for Engineering Philosophy and
the pinned commit for Architecture Standards. Replace older `main` links
when upgrading to `0.9.19`. Record schema ownership, supported transports,
compatibility commitments, and verification commands there. CI reads the
tracked contract. A local, ignored `AGENTS.md` may link to it for developer guidance.

The verification command runs Buf schema checks, checks compatibility
against the appropriate reviewed baseline, and verifies that regenerated output
matches the sources. It also runs the owning boundary's build or native
verification with generated request and response types. Use a schema-aware
ProtoJSON codec wherever the boundary accepts or returns JSON. Use generated
contract types directly in public signatures and runtime bindings.

For a published schema, run `buf breaking` against a reviewed baseline for the
last published contract. Keep that check required alongside generation and SDK
conformance. The verification step runs the repository's declared command, so
review that command and its inputs before adopting the policy.

```js
context.assertProtobufFirstPolicy({
  contractPath: "contracts/README.md",
  schemaPaths: ["crates/proto/proto/example/v1/operation.proto"],
  verification: {
    workflow: ".github/workflows/protobuf-ci.yml",
    job: "protobuf",
    step: "Check protobuf contract",
    run: "node scripts/check-protobuf-contract.mjs",
  },
});
```

The same configuration can be passed as `protobufRelease.protobufFirst` to
`assertReallyMeRustProtoRepositoryPolicy`, or as `protobufFirst` to
`assertReallyMeProtobufReleasePolicy`. The standalone check works for
repositories without SDKs and does not assume a particular generator, SDK
layout, or Rust operation envelope. The Rust protobuf preset retains its
separate generator and freshness checks.

## Cross-SDK error contract

| Failure | Contract |
| --- | --- |
| Shared operation | The same failure has the same protobuf error branch and reason across every shipped SDK, including Swift, TypeScript/WASM, and Kotlin/JNI where applicable. Map the reason into each SDK's generated public error type. |
| Local provider setup | Define an SDK-specific code in protobuf when callers can diagnose the failure or recover differently. Swift's `symbolNotFound` points callers to the native library's exports. Use a generic provider failure when every caller has the same recovery path and the distinction adds no diagnostic value. |
| Shared provider setup | Define a protobuf reason when consumers across a shared boundary need to distinguish the failure. |
| Platform-specific codes | Keep codes unique within the owning SDK's public error surface. Include the SDK namespace when multiple SDKs write local codes to a shared diagnostic stream. |

The Swift crypto adapter preserves `symbolNotFound` for Swift callers and maps
it to the shared backend failure when it emits a portable error. See the
[Swift error adapter](https://github.com/reallyme/crypto/blob/HEAD/packages/swift/Sources/ReallyMeCryptoProtoAdapters/ProtoErrorAndJwkAdapters.swift).

When the repository ships SDKs, add `sdkConformance` to the policy. Declare
every shipped SDK lane and the tracked shared fixtures each lane consumes.

```js
sdkConformance: {
  sharedFixtures: ["conformance/operation-vectors.json"],
  lanes: [
    {
      sdk: "swift",
      workflow: ".github/workflows/sdk-conformance.yml",
      job: "swift",
      step: "Check Swift wire conformance",
      run: "./scripts/check-swift-wire.sh",
    },
    {
      sdk: "typescript-wasm",
      workflow: ".github/workflows/sdk-conformance.yml",
      job: "wasm",
      step: "Check WASM wire conformance",
      run: "npm run check:wire",
      workingDirectory: "packages/ts",
    },
    {
      sdk: "kotlin-jni",
      workflow: ".github/workflows/sdk-conformance.yml",
      job: "jni",
      step: "Check JNI wire conformance",
      run: "./gradlew checkWire",
    },
  ],
},
```

Each native command runs shared success and failure fixtures through the
SDK's public entry points and real bridge. Decode the bytes at the boundary
with generated bindings. Assert the expected result or protobuf error branch
and reason, then assert the public SDK error for failure cases. Exercise both
binary and ProtoJSON entry points where supported. Test local setup and code uniqueness in the SDK
that owns those codes. The [Codec WASM parity tests](https://github.com/reallyme/codec/blob/HEAD/packages/ts/test/proto-json-parity.test.mjs)
illustrate binary and ProtoJSON operation coverage and typed wire failures.

Include SDK-native compiler or lint checks in each command. Scope them to the
protobuf boundary and verify that request and response types and serializers use
the generated schema. This catches a handwritten wire DTO that happens to
produce the right bytes for the current fixtures.

Release-readiness checks the declared inputs, schema constraints, and exact
workflow steps. The declared jobs and steps run without `if` conditions and
propagate failures. Workflow change triggers must cover the declared schema,
contract, checker, and shared fixture files. Prefer unfiltered source-change
triggers so adapter and test changes also run conformance. Set
`workingDirectory` when the step runs outside the repository root, including
when it inherits run defaults. Native CI executes the commands
on their respective platforms. The shared checker cannot establish the
inventory of shipped SDKs, whether tests exercise the real bridge, or whether a
repository's lint rules cover all wire code. Review those against the contract.
