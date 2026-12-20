// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";

function resolveRustModFile(parentPath, modName, pathAttr, crateFileSet) {
  const parentDir = posix.dirname(parentPath);
  const parentBase = posix.basename(parentPath);
  const stemDir = parentBase === "lib.rs" || parentBase === "mod.rs"
    ? parentDir
    : posix.join(parentDir, parentBase.slice(0, -3));
  if (pathAttr) {
    const direct = posix.join(parentDir, pathAttr);
    if (crateFileSet.has(direct)) return direct;
    const nested = posix.join(stemDir, pathAttr);
    if (crateFileSet.has(nested)) return nested;
    return undefined;
  }
  const fileCandidate = posix.join(stemDir, `${modName}.rs`);
  if (crateFileSet.has(fileCandidate)) return fileCandidate;
  const dirCandidate = posix.join(stemDir, modName, "mod.rs");
  if (crateFileSet.has(dirCandidate)) return dirCandidate;
  return undefined;
}

// Recognize `pub struct Marker;` unit structs (needed for Rust E0446 when
// trait-impl macros reference a crate-private marker type) ONLY when every
// module path from the crate's `src/lib.rs` passes through a non-public `mod`
// declaration, the file is never `include!`d, and no `pub use` in the crate
// references the struct name or any module in its private chain.
export function privateRustUnitStructs({ trackedFiles, readText, lex }) {
  const allowed = new Map();
  const crates = new Map();
  for (const path of trackedFiles) {
    const match = /^((?:.*\/)?src)\/.+\.rs$/u.exec(path);
    if (!match) continue;
    const srcRoot = match[1];
    if (!crates.has(srcRoot)) crates.set(srcRoot, []);
    crates.get(srcRoot).push(path);
  }

  for (const [srcRoot, crateFiles] of crates) {
    const libPath = `${srcRoot}/lib.rs`;
    if (!trackedFiles.has(libPath)) continue;
    const crateFileSet = new Set(crateFiles);
    const candidateFiles = crateFiles.filter(
      (path) => path !== libPath && /\bpub\s+struct\s+(?:[A-Za-z_]\w*|\$[A-Za-z_]\w*)\s*;/u.test(readText(path)),
    );
    if (candidateFiles.length === 0) continue;

    const parents = new Map();
    const pubUseIdentifiers = new Set();
    const includedPaths = new Set();
    const unitStructs = new Map();

    for (const filePath of crateFiles) {
      const source = readText(filePath);
      if (source.length > 8 * 1024 * 1024) continue;
      const tokens = lex(source);
      let depth = 0;
      let pathAttr;
      let hasCfgAttr = false;
      let hasMacroExport = false;
      let inPrivateMacro = false;
      let macroDepth = -1;

      for (let i = 0; i < tokens.length; i++) {
        const value = tokens[i].value;
        // Scan include!("...") anywhere in the file.
        if (value === "include" && tokens[i + 1]?.value === "!" && tokens[i + 2]?.value === "(" &&
            tokens[i + 3]?.quote === '"') {
          includedPaths.add(posix.join(posix.dirname(filePath), tokens[i + 3].literal));
        }
        // Scan bare `pub use ...;` anywhere in the file.
        if (value === "pub" && tokens[i + 1]?.value === "use") {
          for (let j = i + 2; j < tokens.length && tokens[j].value !== ";"; j++) {
            const tok = tokens[j].value;
            if (/^[A-Za-z_]\w*$/u.test(tok)) pubUseIdentifiers.add(tok);
          }
        }
        if (depth === 0 && value === "#" && tokens[i + 1]?.value === "[") {
          let cursor = i + 2;
          let bDepth = 1;
          while (cursor < tokens.length && bDepth > 0) {
            if (tokens[cursor].value === "[") bDepth++;
            else if (tokens[cursor].value === "]") bDepth--;
            cursor++;
          }
          const attr = tokens.slice(i + 2, cursor - 1);
          if (attr[0]?.value === "path" && attr[1]?.value === "=" && attr[2]?.quote === '"') {
            pathAttr = attr[2].literal;
          } else if (attr[0]?.value === "cfg_attr") {
            hasCfgAttr = true;
          } else if (attr[0]?.value === "macro_export") {
            hasMacroExport = true;
          }
          i = cursor - 1;
          continue;
        }
        if (depth === 0 && value === "macro_rules" && tokens[i + 1]?.value === "!" &&
            /^[A-Za-z_]\w*$/u.test(tokens[i + 2]?.value ?? "")) {
          inPrivateMacro = !hasMacroExport && !hasCfgAttr;
          macroDepth = 0;
        }
        if (depth === 0 && value === "mod" && tokens[i + 2]?.value === ";" &&
            /^[A-Za-z_]\w*$/u.test(tokens[i + 1]?.value ?? "")) {
          const modName = tokens[i + 1].value;
          const isPublic = hasCfgAttr || tokens[i - 1]?.value === "pub";
          const childPath = resolveRustModFile(filePath, modName, pathAttr, crateFileSet);
          if (childPath) {
            if (!parents.has(childPath)) parents.set(childPath, []);
            parents.get(childPath).push({ parentPath: filePath, modName, isPublic });
          }
          pathAttr = undefined;
          hasCfgAttr = false;
          hasMacroExport = false;
        }
        if (depth === 0 && value === "pub" && tokens[i + 1]?.value === "struct" &&
            /^[A-Za-z_]\w*$/u.test(tokens[i + 2]?.value ?? "") && tokens[i + 3]?.value === ";") {
          if (!unitStructs.has(filePath)) unitStructs.set(filePath, []);
          unitStructs.get(filePath).push({ index: i, name: tokens[i + 2].value });
          pathAttr = undefined;
          hasCfgAttr = false;
          hasMacroExport = false;
        }
        if (inPrivateMacro && depth > 0 && value === "pub" && tokens[i + 1]?.value === "struct" &&
            /^\$[A-Za-z_]\w*$/u.test(tokens[i + 2]?.value ?? "") && tokens[i + 3]?.value === ";") {
          if (!unitStructs.has(filePath)) unitStructs.set(filePath, []);
          unitStructs.get(filePath).push({ index: i, name: undefined });
        }
        if (depth === 0 && (value === ";" || value === "}")) {
          pathAttr = undefined;
          hasCfgAttr = false;
          hasMacroExport = false;
        }
        if (["{", "(", "["].includes(value)) depth++;
        else if (["}", ")", "]"].includes(value)) {
          depth--;
          if (inPrivateMacro && depth === macroDepth) {
            inPrivateMacro = false;
            macroDepth = -1;
          }
        }
        if (depth < 0) break;
      }
    }

    const isProvablyPrivateFile = (filePath) => {
      const modNames = new Set();
      let reachedRoot = false;
      const walk = (current, sawPrivate, visited) => {
        if (includedPaths.has(current)) return false;
        if (current === libPath) {
          reachedRoot = true;
          return sawPrivate;
        }
        if (visited.has(current)) return false;
        const edges = parents.get(current);
        if (!edges || edges.length === 0) return false;
        visited.add(current);
        for (const { parentPath, modName, isPublic } of edges) {
          modNames.add(modName);
          if (!walk(parentPath, sawPrivate || !isPublic, visited)) {
            visited.delete(current);
            return false;
          }
        }
        visited.delete(current);
        return true;
      };
      const ok = walk(filePath, false, new Set()) && reachedRoot;
      return ok ? modNames : undefined;
    };

    for (const filePath of candidateFiles) {
      const structs = unitStructs.get(filePath);
      if (!structs?.length) continue;
      const modNames = isProvablyPrivateFile(filePath);
      if (!modNames) continue;
      if ([...modNames].some((name) => pubUseIdentifiers.has(name))) continue;
      for (const { index, name } of structs) {
        if (pubUseIdentifiers.has(name)) continue;
        if (!allowed.has(filePath)) allowed.set(filePath, new Set());
        allowed.get(filePath).add(index);
      }
    }
  }
  return allowed;
}
