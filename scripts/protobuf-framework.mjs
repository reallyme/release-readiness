// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { internalPolicyObject, runtimeImport } from "./protobuf-runtime.mjs";
import { rustItems, rustTokenGroups } from "./rust-native-declarations.mjs";

// An FFI read callback borrows a buffer until the native handle is released.
// Only classify the enclosing namespace. Cases, stored data or extra operations
// change its role, and all method bodies still go through the codec checks.
/** @param {string} language @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} start */
export function runtimeNamespace(language, tokens, start) {
  const kotlin = language === "kt";
  if (!kotlin && language !== "swift") return false;
  if (kotlin && internalPolicyObject(tokens, start)) return true;
  if (!tokens[start + 1]?.value.endsWith("Response")) return false;
  if (tokens[start]?.value !== (kotlin ? "object" : "enum") || tokens[start + 2]?.value !== "{") return false;
  if (kotlin && tokens[start - 1]?.value !== "private") return false;
  const first = kotlin ? start - 1 : start;
  if (first && tokens[first - 1]?.value !== "}") return false;
  const surface = namespaceMembers(tokens, start + 3);
  if (!surface) return false;
  if (!kotlin) return /^static func read < T > \( _ \w+ : Int64 , using read : \( UnsafeBufferPointer < UInt8 > \) - > T \) throws \( \w+ \) - > T \{ \}$/u.test(surface);
  return surface === "private val available : Boolean by lazy { } " +
    "fun < T > read ( start : ( ) - > Long , read : ( ByteArray ) - > T , ) : T { } " +
    "private fun release ( handle : Long ) { } private fun native ( call : ( ) - > Long ) : Long = " +
    "try { } catch ( _ : UnsatisfiedLinkError ) { }";
}

// Retain the complete member list, collapsing only balanced function and
// initializer bodies. Do not mistake local buffer variables for fields.
/** @param {import("./protobuf-lex.mjs").Tokens} tokens @param {number} start */
function namespaceMembers(tokens, start) {
  const members = [];
  let depth = 1;
  for (let j = start; j < tokens.length; j++) {
    const word = tokens[j]?.value;
    if (!word || word === "#" || word === "@") return;
    if (word === "}" && --depth === 0) return members.join(" ");
    if (depth === 1) members.push(word);
    if (word === "{") depth++;
  }
}

const nextPageFile = /^(?:src\/)?app\/(?:[^/]+\/)*(page|layout|template|loading|error|global-error|not-found|global-not-found|default)\.[jt]sx?$/u;
const nextRouteFile = /^(?:src\/)?app\/(?:[^/]+\/)*route\.[jt]s$/u;
const nextPageData = new Set(["metadata", "generateMetadata", "generateStaticParams", "generateViewport", "viewport"]);
const nextConfigs = ["next.config.js", "next.config.mjs", "next.config.ts"];
const packageEntrypoints = ["exports", "main", "types", "typings", "typesVersions", "module", "browser", "bin", "publishConfig"];
const MAX_NEXT_BINDING_TOKENS = 2048;

function nextApplications(trackedFiles, readText) {
  const packages = new Map();
  for (const path of trackedFiles) {
    if (posix.basename(path) !== "package.json") continue;
    const directory = posix.dirname(path);
    // Even an invalid or public nested manifest is a package boundary.
    packages.set(directory, undefined);
    const text = readText(path);
    if (Buffer.byteLength(text) > 64 * 1024) continue;
    try {
      const pkg = JSON.parse(text);
      if (pkg?.private !== true || packageEntrypoints.some(key => Object.hasOwn(pkg, key)) ||
          typeof (pkg.dependencies?.next ?? pkg.devDependencies?.next) !== "string" ||
          !["next build", "next build --webpack", "next build --turbopack"].includes(pkg.scripts?.build)) continue;
      packages.set(directory, {
        fumadocs: typeof (pkg.dependencies?.["fumadocs-mdx"] ?? pkg.devDependencies?.["fumadocs-mdx"]) === "string",
      });
    } catch {
      // A manifest that cannot establish package ownership grants no allowance.
    }
  }
  return packages;
}

function nextApplicationFile(path, packages) {
  let directory = posix.dirname(path);
  while (!packages.has(directory)) {
    const parent = posix.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  const application = packages.get(directory);
  return application && { file: posix.relative(directory, path), fumadocs: application.fumadocs };
}

function nextStaticRoute(file, tokens) {
  if (!nextRouteFile.test(file)) return false;
  let depth = 0;
  const settings = new Map();
  for (let index = 0; index < tokens.length; index++) {
    const { value } = tokens[index];
    if (depth === 0 && value === "export" && tokens[index + 1]?.value === "const") {
      const name = tokens[index + 2]?.value;
      if (name === "dynamic" || name === "revalidate") {
        const assignment = tokens[index + 3]?.value;
        const configured = tokens[index + 4];
        const following = tokens[index + 5];
        if (settings.has(name) || assignment !== "=" || !configured || (following && following.value !== ";")) return false;
        const stringLiteral = configured.quote === '"' || configured.quote === "'";
        settings.set(name, name === "dynamic" && stringLiteral ? configured.literal : configured.value);
      }
    }
    if (["{", "[", "("].includes(value)) depth++;
    if (["}", "]", ")"].includes(value)) depth--;
  }
  return settings.get("dynamic") === "force-static" && (!settings.has("revalidate") || settings.get("revalidate") === "false");
}

function nextSingleBinding(tokens, declaration) {
  let depth = 0;
  const end = Math.min(tokens.length, declaration + MAX_NEXT_BINDING_TOKENS);
  for (let index = declaration + 2; index < end; index++) {
    const { value } = tokens[index];
    if (depth === 0 && value === ";") return true;
    // A second declarator would export an additional name under the same
    // export token that was matched against the framework's known hook.
    if (depth === 0 && (value === "," || value === "export")) return false;
    if (["{", "[", "("].includes(value)) depth++;
    if (["}", "]", ")"].includes(value)) depth--;
    if (depth < 0) return false;
  }
  return false;
}

// Next imports these modules for its own runtime or build. Only the export
// declaration is a framework concern. Continue checking every type and body.
function nextFrameworkExport({ file, fumadocs }, staticRoute, tokens, index) {
  const defaults = tokens[index + 1]?.value === "default";
  if (nextConfigs.includes(file) || (fumadocs && file === "source.config.ts")) return defaults;
  if (/^(?:src\/)?(?:components|lib)\//u.test(file)) return true;
  let item = index + (defaults ? 2 : 1);
  if (tokens[item]?.value === "async") item++;
  const kind = tokens[item]?.value;
  const name = tokens[item + 1]?.value;
  const singleConstant = kind === "const" && nextSingleBinding(tokens, item);
  if (staticRoute && !defaults) {
    return (name === "GET" && kind === "function") ||
      (singleConstant && (name === "GET" || name === "dynamic" || name === "revalidate"));
  }
  const page = nextPageFile.exec(file)?.[1];
  if (!page) return false;
  if (defaults) return kind === "function";
  return (page === "page" || page === "layout") &&
    (kind === "function" || singleConstant) && nextPageData.has(name);
}

export { nextApplicationFile, nextStaticRoute, nextFrameworkExport, nextApplications };

// A fetch handler may need request metadata after handing the request to
// another service. Follow the value from the framework to the private
// response helper. Schema identity, matching field sets, codecs and Cargo
// verification are checked independently of this local role.
export function workerRequestContext(tokens, index) {
  if (tokens[index + 2]?.value !== "{" || tokens[index + 5]?.value !== "Option") return false;
  if (!["Request", "event", "Response", "Env", "Result"].every(item => runtimeImport(tokens, "worker", item))) return false;
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return false;
  const words = tokens.map(token => token.value);
  const items = [...rustItems(tokens, pairs, 0, tokens.length)];
  const type = words[index + 1];
  const uses = words.flatMap((word, i) => word === type && i !== index + 1 ? [i] : []);
  const record = items.find(item => item.start === index);
  if (!record || record.body !== index + 2 || words[record.body] !== "{" || uses.length !== 2) return false;
  const init = uses.find(i => words[i - 1] === "=");
  const borrow = uses.find(i => words[i - 1] === "&");
  if (init === undefined || borrow === undefined || words[init - 3] !== "let") return false;
  const entry = items.find(item => item.body < init && item.end > init);
  const helper = items.find(item => item.start < borrow && item.body > borrow);
  if (!entry || !helper || helper.start !== helper.item || words[helper.item] !== "fn" ||
      words.some((word, i) => word === "mod" || (word === "#" && i !== entry.start))) return false;
  const signature = words.slice(entry.start, entry.body).join(" ");
  const request = /^# \[ event \( fetch \) \] async fn \w+ \( (\w+) : Request , \w+ : Env , \w+ : worker : : Context (?:, )?\) - > Result < Response >$/u.exec(signature)?.[1];
  if (!request || words.slice(entry.body, init).some((word, i) =>
    word === request && words[entry.body + i + 1] !== ".")) return false;
  const fields = requestMetadata(words, record, init, request, pairs);
  return fields !== undefined && borrowedMetadata(words, pairs, entry, init, helper, borrow, fields);
}

function requestMetadata(words, record, init, request, pairs) {
  const close = pairs.get(init + 1);
  if (words[init + 1] !== "{" || close === undefined || words[close + 1] !== ";") return;
  const fields = new Set();
  for (let i = record.body + 1; i < record.end - 1; i += 7) {
    if (words.slice(i + 1, i + 6).join(" ") !== ": Option < String >" ||
        ![",", "}"].includes(words[i + 6]) || fields.has(words[i])) return;
    fields.add(words[i]);
  }
  const pending = new Set(fields);
  for (let i = init + 2; i < close;) {
    if (!pending.delete(words[i]) || words[i + 1] !== ":" || words[i + 2] !== request) return;
    const start = i + 3;
    for (i = start; i < close && words[i] !== ","; i++) i = pairs.get(i) ?? i;
    const access = words.slice(start, i).join(" ");
    if (access !== ". headers ( ) . get ( <literal> ) . ok ( ) . flatten ( )" &&
        !/^\. url \( \) \. ok \( \) \. and_then \( \| (\w+) \| \1 \. host_str \( \) \. map \( str : : to_ascii_lowercase \) \)$/u.test(access)) return;
    i++;
  }
  if (fields.size && !pending.size) return fields;
}

function borrowedMetadata(words, pairs, entry, init, helper, borrow, fields) {
  const local = words[init - 2];
  const parameter = words[borrow - 3];
  const call = words[helper.item + 1];
  const tail = words.slice(borrow + 1, helper.body).join(" ");
  if (words[borrow - 2] !== ":" || !/^(?:, )?\) - > Result < Response >$/u.test(tail)) return false;
  // Only a shared borrow in the matching argument position may leave
  // the handler. Reject moves, aliases and forwarding the whole record.
  const closes = new Set();
  let borrowed = false;
  for (let i = entry.body; i < entry.end; i++) {
    if (words[i] === call) {
      if (words[i + 1] !== "(" || [".", ":", "fn"].includes(words[i - 1])) return false;
      closes.add(pairs.get(i + 1));
    }
    if (words[i] !== local || i === init - 2) continue;
    if (i < init || !["(", ","].includes(words[i - 2]) || words[i - 1] !== "&" || !closes.delete(i + 1)) return false;
    borrowed = true;
  }
  const unread = new Set(fields);
  for (let i = helper.body; i < helper.end; i++) {
    if (words[i] !== parameter) continue;
    if (words[i + 1] !== "." || !fields.has(words[i + 2]) ||
        words.slice(i + 3, i + 7).join(" ") !== ". as_deref ( )") return false;
    unread.delete(words[i + 2]);
  }
  return borrowed && !unread.size && !closes.size;
}
