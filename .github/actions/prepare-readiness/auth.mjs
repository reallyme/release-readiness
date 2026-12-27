// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { POLICY_ERROR_CODES, PolicyError } from "../../../scripts/diagnostics.mjs";

// The reviewed template runs the same compiler twice. Replace only its
// executable so the configuration schema keeps its own options and output.
export function isolatedAuthzTemplate(config) {
  const compiler = "protoc-gen-reallyme-connect-owned";
  const args = ["cargo", "run", "--quiet", "--locked", "--offline", "--manifest-path",
    "../tools/connect-owned-codegen/Cargo.toml", "--bin", compiler];
  const command = "  - local:\n" + args.map(arg => "      - " + arg + "\n").join("");
  const parts = config.split(command);
  if (parts.length !== 3 || !parts[1].startsWith("    out: src/generated/buffa\n") ||
      !parts[2].startsWith("    out: src/generated/connect\n") || parts.some(part => part.includes("  - local:\n"))) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_POLICY_CONFIG, "invalid Connect plugin");
  }
  return parts.join("  - local: " + compiler + "\n");
}

export const authentication = {
  authn: {
    wasmNative: { "crates/authn-webauthn/Cargo.toml": "native-postgres" },
    buf: "contract/buf.gen.yaml",
    buffa: "0.1.7",
    digest: "3a82bd66a89786e8e431690e04fec448a110c88b949840d7a09dd0182ef21d1d",
    generators: [
      "contract/buf.gen.yaml",
      "contract/buf.yaml",
      "contract/buf.gen.vault.yaml",
      "scripts/protoc-gen-authn.py", "scripts/worker_exports.py", "scripts/worker_api.py",
      "scripts/account_ports.py", "scripts/challenge_lifecycle.py", "scripts/challenge_storage.py",
      "scripts/ceremony_records.py", "scripts/host_routes.py",
      "scripts/credential_values.py", "scripts/domain_errors.py",
      "scripts/host_config.py", "scripts/managed_assertion.py",
      "scripts/native_core.py", "scripts/core_policy.py",
      "scripts/oauth_storage.py",
      "scripts/oauth_http.py",
      "scripts/oauth_records.py",
      "scripts/oauth_roles.py", "scripts/token_readers.py",
      "scripts/oidc_text.py", "scripts/operator_registry.py",
      "scripts/vault_session.py", "scripts/session_jwt.py",
      "scripts/logout.py", "scripts/renewal.py", "scripts/device_ports.py", "scripts/oidc_api.py",
      "scripts/oidc_policy.py", "scripts/ceremony_verification.py", "scripts/ceremony_settings.py",
      "scripts/oauth_ports.py", "scripts/oauth_grants.py",
      "scripts/native_host.py", "scripts/delegation_api.py", "scripts/operation_grants.py",
      "scripts/client_assertion.py", "scripts/managed_store.py", "scripts/registration_projection.py",
      "scripts/session_storage.py", "scripts/ceremony_flow.py",
      "scripts/sso_api.py", "scripts/native_roles.py", "scripts/mcp_access.py", "scripts/authority_api.py",
      "scripts/hosted_catalog.py", "scripts/hosted_pages.py", "scripts/storage_api.py", "scripts/wire_api.py",
      "scripts/generate_recommendation_contract.sh",
      "integrations/recommendations/contract/buf.yaml",
      "integrations/recommendations/contract/buf.gen.yaml",
      "integrations/recommendations/contract/buf.gen.mcp.yaml",
      "integrations/passkey/generate.sh",
      "integrations/passkey/build.mjs",
      "integrations/passkey/generate-routes.mjs",
      "integrations/passkey/buf.gen.yaml",
    ],
    driver: [
      "integrations/passkey/package.json",
      "integrations/passkey/package-lock.json",
    ],
    data: [
      "integrations/passkey/client.mjs",
      "integrations/passkey/service.mjs",
      "integrations/passkey/worker.mjs",
      "integrations/passkey/device.mjs",
      "integrations/passkey/signin.mjs",
      "config/authentication_policy.json",
      "config/oauth_clients.json",
    ],
    outputs: [
      "contract/src/generated/buffa",
      "contract/src/generated/transport",
      "config/authentication_policy.binpb",
      "config/oauth_clients.binpb",
      "integrations/recommendations/contract/generated",
      "integrations/passkey/generated",
      "integrations/passkey/dist",
      "crates/authn-oidc/oauth/src/sso/assets/signin.js",
    ],
  },
  authz: {
    buf: "contract/buf.gen.yaml",
    buffa: "0.1.7",
    digest: "7eb9235cf7ced8a9803dc30f703bf35aea4c2c106d4715fe674158e13f78557a",
    generators: ["contract/buf.gen.yaml", "contract/buf.yaml"],
    driver: [
      "tools/connect-owned-codegen/Cargo.toml",
      "tools/connect-owned-codegen/Cargo.lock",
      "tools/connect-owned-codegen/src/emit_config.rs",
      "tools/connect-owned-codegen/src/emit_fixtures.rs",
      "tools/connect-owned-codegen/src/emit_native.rs",
      "tools/connect-owned-codegen/src/emit_object_ref.rs",
      "tools/connect-owned-codegen/src/emit_operations.rs",
      "tools/connect-owned-codegen/src/emit_port.rs",
      "tools/connect-owned-codegen/src/emit_profile.rs",
      "tools/connect-owned-codegen/src/emit_projections.rs",
      "tools/connect-owned-codegen/src/emit_service.rs",
      "tools/connect-owned-codegen/src/emit_storage.rs",
      "tools/connect-owned-codegen/src/error.rs",
      "tools/connect-owned-codegen/src/extract_bindings.rs",
      "tools/connect-owned-codegen/src/generate.rs",
      "tools/connect-owned-codegen/src/main.rs",
      "tools/connect-owned-codegen/src/run_generator.rs",
    ],
    data: [],
    outputs: ["contract/src/generated/buffa", "contract/src/generated/connect"],
  },
};
