// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

export const parseSemver = (version) => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.exec(version);
  if (match === null) {
    return null;
  }
  const parts = match.slice(1).map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
};

export const caretIncludes = (requirement, version) => {
  if (!requirement.startsWith("^")) {
    return requirement === version || requirement === `=${version}`;
  }
  const minimum = parseSemver(requirement.slice(1));
  const actual = parseSemver(version);
  if (minimum === null || actual === null || actual[0] !== minimum[0]) {
    return false;
  }
  if (minimum[0] === 0 && actual[1] !== minimum[1]) {
    return false;
  }
  // Cargo's ^0.0.x range ends before the next patch release.
  if (minimum[0] === 0 && minimum[1] === 0) {
    return actual[2] === minimum[2];
  }
  return (
    actual[1] > minimum[1] ||
    (actual[1] === minimum[1] && actual[2] >= minimum[2])
  );
};

export const assertValidIsoExpiry = (fail, expires, label, today = new Date().toISOString().slice(0, 10)) => {
  if (
    typeof expires !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(expires) ||
    !Number.isFinite(Date.parse(expires)) ||
    new Date(expires).toISOString().slice(0, 10) !== expires
  ) {
    fail(`${label} expires must be a valid YYYY-MM-DD date`);
  }
  if (expires < today) {
    fail(`${label} expired on ${expires} and requires re-review`);
  }
};
