// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { authnRuntimePorts, checkedRuntimePort } from "../scripts/rust-authn-consumers.mjs";
import { declarationIndex } from "../scripts/rust-native-declarations.mjs";

const trait = "UserClaimsRepository";
const released = `#[async_trait(?Send)]
pub trait UserClaimsRepository {
    async fn get_claims(
        &self,
        user_id: &UserId,
    ) -> Result<Option<ClaimRecord>, AuthnUserError>;
}`;
const caller = `async fn _claims(
    repository: &dyn UserClaimsRepository,
    user: &UserId,
) -> Result<Option<ClaimRecord>, AuthnUserError> {
    repository.get_claims(user).await
}`;

test("the historical async trait needs its exact external caller and independent host", () => {
  for (const text of [released, released.replace("UserId,", "UserId")]) {
    const check = checkedRuntimePort(trait, text, caller);
    assert.equal(check.site.name, trait);
    assert.deepEqual(check.site.methods, ["get_claims"]);
    assert.equal(check.site.offset, text.indexOf("pub trait"));
    assert.equal(check.root, "crates/authn-user/src/lib.rs");
    assert.equal(check.host, "integrations/workers/auth-oauth/src/state/resolve_userinfo.rs");
    assert.ok(check.probe.endsWith(caller.replace("_claims(", "verify(")));
    assert.equal(check.retired, true);
    assert.equal(check.schema, "");
    assert.equal(declarationIndex(text).size, 0);
  }
  const files = new Map([
    ["crates/authn-user/src/traits.rs", released], ["crates/authn-user/tests/account_api.rs", caller],
  ]);
  const sources = { trackedFiles: new Set(files.keys()), generated: new Set(), readText: p => files.get(p) };
  assert.deepEqual(authnRuntimePorts(sources, new Set(files.keys()), new Map()), []);
});

test("a different runtime, ABI, receiver, lifetime, record or second method cannot inherit a port", () => {
  for (const changed of [
    released.replace("(?Send)", ""), released.replace("async_trait", "other"),
    released.replace("async fn", "fn"), released.replace("pub trait", "pub unsafe trait"),
    released.replace("async fn", 'extern "C" fn'), released.replace("&self", "&mut self"),
    released.replace("&UserId", "&'static UserId"), released.replace("UserId,", "(UserId,),"),
    released.replace("Option<ClaimRecord>", "ClaimRecord"), released.replace("AuthnUserError", "Other"),
    released.replace("get_claims", "get_status"), released.replace(";", "; fn extra(&self);"),
    released.replace(";", " { unreachable!() }"), "#[cfg(feature = \"other\")]\n" + released,
    released + "\n" + released,
  ]) assert.equal(checkedRuntimePort(trait, changed, caller), undefined);
  assert.equal(checkedRuntimePort("UserStatusProvider", released, caller), undefined);
});

test("a trait mention alone, changed consumer and ambiguous callers cannot establish use", () => {
  for (const program of [
    caller.replace("&dyn", "&impl"), caller.replace("repository.get_claims(user).await", "Ok(None)"),
    caller.replace("get_claims", "other"), caller.replace("&UserId", "&'static UserId"),
    caller.replace("repository.", "other."), caller.replace(".await", ""), caller + "\n" + caller,
  ]) assert.equal(checkedRuntimePort(trait, released, program), undefined);
});
