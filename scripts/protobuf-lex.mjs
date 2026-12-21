// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

/** @typedef {Readonly<{ value: string, line: number, offset?: number, literal?: string, quote?: string }>} Token
 * @typedef {readonly Token[]} Tokens
 * @typedef {(line: number, reason: string) => void} RejectAt
 */

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_TOKENS = 500_000;
const MAX_DEPTH = 256;
const LINE_END = /[\r\n\u2028\u2029]/gu;
const PROTO_INTEGER = /\d+/uy;
const WORD = /[\p{ID_Start}_$][\p{ID_Continue}$]*/uy;
const TYPE_KEYWORDS = new Set([
  "class", "struct", "record", "interface", "type", "typealias", "enum", "union", "trait", "protocol", "object",
]);
const CONTRACT_SUFFIX = /(?:Dto|DTO|Request|Response|Payload|Message|Options|Policy|Event|Contract|Service|ErrorCode)$/u;

// Buffa emits anonymous closures to check wipe ownership. They cannot bind
// an implementation. Keep looking for real signatures elsewhere in the file.
/** @param {string} source */
function hasNativeChecks(source) {
  const candidates = /\b(?:extern|wasm_bindgen)\b|\bconst\s+_\s*:\s*(?:fn\b|for\b|[A-Za-z_]\w*\s*=)/gu;
  for (const match of source.matchAll(candidates)) {
    if (!source.startsWith("const _: fn() = || {\n    fn __requires_wipe_owner<", match.index)) {
      return true;
    }
  }
  return false;
}

// Source verification can fail before a declaration is even visible. A
// lexical limit is blocking evidence of an incomplete check, never proof
// that an API was declared.
/** @param {string} reason @returns {keyof typeof import("./diagnostics.mjs").RULE_CATALOG} */
function sourceRule(reason) {
  switch (reason) {
    case "handwritten JSON construction or codec":
    case "handwritten JSON codec":
    case "handwritten ProtoJSON field mapping":
    case "handwritten ProtoJSON number rule":
      return "CONTRACT-003";
    case "duplicate contract field set":
    case "duplicate or handwritten contract type":
    case "parallel protobuf operation":
      return "CONTRACT-001";
    case "handwritten public API":
    case "handwritten public API without matching generated native declaration":
      return "CONTRACT-002";
    case "conflicting generated native declarations":
    case "invalid architecture contract JSON":
      return "CONTRACT-005";
    case "invalid generated source":
      return "PROVENANCE-004";
    default:
      return "EVIDENCE-004";
  }
}

/** @param {(message: string) => void} fail @param {string} path @param {number} line @param {string} reason
 * @param {ReturnType<typeof import("./diagnostics.mjs").createDiagnosticCollector> | null} collector
 * @param {keyof typeof import("./diagnostics.mjs").RULE_CATALOG} [rule]
 */
function reject(fail, path, line, reason, collector = null, rule = sourceRule(reason)) {
  if (collector !== null) {
    collector.add({
      rule, file: path, line, message: `${path}:${line} ${reason}`,
      classification: rule === "EVIDENCE-004" ? "insufficient-verification-evidence" : "policy-violation",
    });
  }
  fail(`${JSON.stringify(path)}:${line} violates protobuf-first policy: ${reason}`);
}

const EXPRESSION_PREFIX = new Set(["(", "[", "{", ",", ":", ";", "=", "?", "return", "throw", "case"]);

// A slash is a regexp delimiter only at an unambiguous expression start.
// A postfix TypeScript non-null assertion followed by division must leave
// the divisor visible to the policy scanner.
/** @param {Tokens} tokens */
function regexpStart(tokens) {
  let previous = tokens.length - 1;
  while (tokens[previous]?.value === "!") previous--;
  if (previous < 0) return true;
  const value = tokens[previous]?.value ?? "";
  const before = tokens[previous - 1]?.value;
  return (value === ">" && before === "=") ||
    (EXPRESSION_PREFIX.has(value) && before !== "." && !(value === "=" && before === "/"));
}

/** @param {string} source @param {number} slash */
function regexpEnd(source, slash) {
  let inClass = false;
  for (let i = slash + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") return undefined;
    if (ch === "\\") {
      const escaped = source[++i];
      if (!escaped || /[\r\n\u2028\u2029]/u.test(escaped)) return undefined;
    } else if (ch === "[" && !inClass) {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && !inClass) {
      WORD.lastIndex = i + 1;
      WORD.exec(source);
      return WORD.lastIndex || i + 1;
    }
  }
  return undefined;
}

/** @param {string} source @param {number} start */
function lifetime(source, start) {
  // A Rust character may span two UTF-16 code units. Its closing apostrophe
  // must never be mistaken for the start of a second literal.
  const scalar = source.codePointAt(start + 1);
  const width = scalar !== undefined && scalar > 0xffff ? 2 : 1;
  return source[start + 1] !== "\\" && source[start + 1 + width] !== "'";
}

/** @param {string} source @param {number} start @param {string} language */
function literalDelimiter(source, start, language) {
  const quote = source.charAt(start);
  if (language === "rs") {
    if (quote === "'" && lifetime(source, start)) return;
    if (quote === "r" || quote === "b" || quote === "c") {
      const raw = /^(?:[bc]?r)(#{0,255})"/u.exec(source.slice(start, start + 258));
      if (raw) return { quote, opening: raw[0].length, end: '"' + raw[1], escapes: false };
    }
  }
  if (quote !== "'" && quote !== '"' && quote !== "`") return;
  const triple = (quote === '"' && ["swift", "kt", "java", "cs", "py"].includes(language)) ||
    (quote === "'" && language === "py");
  const end = triple && source.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  return { quote, opening: end.length, end, escapes: language === "py" || (end.length === 1 && !(language === "go" && quote === "`")) };
}

// A diagnostic sink may collect failures and return. Stop scanning at
// structural limits even with such a sink, without handing out partial tokens.
/** @param {string} source @param {string} language @param {RejectAt} rejectAt @returns {Token[]} */
function tokenize(source, language, rejectAt) {
  /** @type {Token[]} */
  const tokens = [];
  let i = 0;
  let line = 1;
  const javascript = /^[cm]?[jt]sx?$/u.test(language);
  const nested = ["rs", "swift", "kt"].includes(language);
  /** @param {number} end */
  function advance(end) {
    while (i < end) {
      const ch = source[i];
      if (ch === "\n" || (ch === "\r" && source[i + 1] !== "\n") || ch === "\u2028" || ch === "\u2029") line++;
      i++;
    }
  }
  function blockComment() {
    let depth = 1;
    advance(i + 2);
    while (depth && i < source.length) {
      if (source.startsWith("*/", i)) {
        depth--;
        advance(i + 2);
      } else if (nested && source.startsWith("/*", i)) {
        if (++depth > MAX_DEPTH) return "comment nesting limit exceeded";
        advance(i + 2);
      } else advance(i + 1);
    }
    return depth ? "unterminated comment" : undefined;
  }
  /** @param {NonNullable<ReturnType<typeof literalDelimiter>>} delimiter */
  function literal({ quote, opening, end, escapes }) {
    const start = line;
    advance(i + opening);
    const begin = i;
    while (i < source.length && !source.startsWith(end, i)) {
      if (escapes && source[i] === "\\") advance(i + 1);
      if (i < source.length) advance(i + 1);
    }
    if (i >= source.length) {
      rejectAt(start, "unterminated literal");
      return false;
    }
    const text = source.slice(begin, i);
    const identifier = quote === "`" && (language === "kt" || language === "swift");
    const token = { value: identifier ? text : "<literal>", literal: text, line: start, quote };
    tokens.push(language === "py" ? { ...token, offset: begin - opening } : token);
    advance(i + end.length);
    return true;
  }
  function atom() {
    if (javascript && source[i] === "/" && regexpStart(tokens)) {
      const end = regexpEnd(source, i);
      if (end !== undefined) {
        tokens.push({ value: "<regexp>", line });
        advance(end);
        return true;
      }
    }
    const delimiter = literalDelimiter(source, i, language);
    if (delimiter) return literal(delimiter);
    if ((javascript || language === "java") && source.startsWith("\\u", i)) {
      rejectAt(line, "escaped identifier prevents source verification");
      return false;
    }
    if (language === "rs" && source.startsWith("r#", i)) {
      i += 2;
      return true;
    }
    // Preserve numeric token boundaries in annotations. Joining digits
    // across whitespace or comments can change a declared length.
    const pattern = language === "proto" && /\d/u.test(source.charAt(i)) ? PROTO_INTEGER : WORD;
    pattern.lastIndex = i;
    const value = pattern.exec(source)?.[0] ?? source.charAt(i);
    const positioned = language === "py" || (language === "rs" && value === "pub");
    tokens.push(positioned ? { value, line, offset: i } : { value, line });
    i += value.length;
    return true;
  }
  while (i < source.length) {
    if (tokens.length >= MAX_TOKENS) {
      rejectAt(line, "source token limit exceeded");
      return [];
    }
    if (/\s/u.test(source.charAt(i))) advance(i + 1);
    else if (language === "py" ? source[i] === "#" : source.startsWith("//", i)) {
      LINE_END.lastIndex = i;
      advance(LINE_END.exec(source)?.index ?? source.length);
    } else if (language !== "py" && source.startsWith("/*", i)) {
      const problem = blockComment();
      if (problem) {
        rejectAt(line, problem);
        return [];
      }
    } else if (!atom()) return [];
  }
  return tokens;
}

/** @param {string} name */
function nameKey(name) {
  return name.replaceAll("_", "").toLowerCase();
}

// Compare complete field sets across snake_case and camelCase. A single field
// is too ambiguous to identify a renamed record (e.g. a private value guard).
/** @param {ReadonlySet<string>} fields */
function shape(fields) {
  return [...fields].sort().join(",");
}

/** @param {Tokens} tokens
 * @param {{ names: Set<string>, operations: Set<string>, shapes: Set<string>, fieldsByName: Set<string> }} schema
 */
function addSchema(tokens, { names, operations, shapes, fieldsByName }) {
  /** @type {Array<Set<string> | null>} */
  const bodies = [];
  // The last token often closes the final message. Its fields must enter
  // the shape index even when no other declaration follows it.
  for (const [i, { value: kind }] of tokens.entries()) {
    const name = nameKey(tokens[i + 1]?.value ?? "");
    if (kind === "{") {
      bodies.push(tokens[i - 2]?.value === "message" ? new Set() : null);
    } else if (kind === "}") {
      const fields = bodies.pop();
      if (fields && fields.size > 1) shapes.add(shape(fields));
    } else if (kind === "=" && /^\d+$/u.test(name) && /^[A-Za-z_]\w*$/u.test(tokens[i - 1]?.value ?? "")) {
      const body = bodies.at(-1);
      const previous = tokens[i - 1];
      if (previous && body) {
        const field = nameKey(previous.value);
        body.add(field);
        fieldsByName.add(field);
      }
    }
    if (["message", "enum", "service"].includes(kind) && tokens[i + 2]?.value === "{") names.add(name);
    if (kind === "rpc" && tokens[i + 2]?.value === "(") operations.add(name);
  }
}

/** @param {Tokens} tokens @param {number} index */
function startsRecordDeclaration(tokens, index) {
  const previous = tokens[index - 1]?.value;
  // A member called `type` cannot declare the next object literal.
  return TYPE_KEYWORDS.has(tokens[index]?.value ?? "") && /^[A-Za-z_$][\w$]*$/u.test(tokens[index + 1]?.value ?? "") &&
    previous !== "." && previous !== "import";
}

/** @param {Tokens} tokens @param {ReadonlySet<string>} shapes @param {RejectAt} rejectAt */
function checkRecordShapes(tokens, shapes, rejectAt) {
  if (!shapes.size) return;
  /** @type {Array<{line: number, fields: Set<string>} | null>} */
  const stack = [];
  let declaration;
  for (const [i, { value, line }] of tokens.entries()) {
    if (startsRecordDeclaration(tokens, i)) declaration = line;
    if (value === ";" || value === "}") declaration = undefined;
    if (value === "{" || value === "(") {
      if (stack.length >= MAX_DEPTH) return rejectAt(line, "source nesting limit exceeded");
      stack.push(declaration ? { line: declaration, fields: new Set() } : null);
      declaration = undefined;
    } else if (value === "}" || value === ")") {
      const record = stack.pop();
      if (record && shapes.has(shape(record.fields))) {
        rejectAt(record.line, "duplicate contract field set");
      }
    } else if (value === ":" && tokens[i - 1]?.value !== ":" && tokens[i + 1]?.value !== ":") {
      const field = tokens[i - (tokens[i - 1]?.value === "?" ? 2 : 1)];
      if (field) stack.at(-1)?.fields.add(nameKey(field.literal ?? field.value));
    }
  }
}

const CODECS = new Set([
  "serde_json", "simd_json", "json_serde", "JsonValue", "JSONSerialization", "JSONEncoder",
  "JSONDecoder", "JSONReader", "JSONWriter", "JSONObject", "JSONArray", "JSONTokener",
  "Gson", "GsonBuilder", "ObjectMapper", "JsonParser", "JsonEncoder", "JsonDecoder",
  "JsonObject", "JsonArray", "JsonPrimitive", "JsonElement", "JsonBuilder", "JsonWriter",
  "JsonReader", "buildJsonObject", "buildJsonArray", "parseToJsonElement", "JsonSlurper",
  "JsonSerializer", "JsonConvert", "JsonDocument", "Utf8JsonReader", "Utf8JsonWriter",
]);
const JSON_LITERAL = /(?:\{|,|^)\s*"[^"\r\n]{1,256}"\s*:/u;

// A direct import may name several modules. A from-import with the
// same terminal name does not establish the identity of the module.
/** @param {Tokens} tokens */
function hasUnreboundTomllib(tokens) {
  let imported = false;
  let direct = false;
  let fromClause = false;
  for (const [i, token] of tokens.entries()) {
    const previous = tokens[i - 1];
    if (previous?.value === ";" || (previous?.line !== token.line && previous?.value !== "\\")) {
      direct = false;
      fromClause = false;
    }
    if (token.value === "from") fromClause = true;
    if (token.value === "import") direct = !fromClause;
    if (token.value === "*" && previous?.value === "import") return false;
    if (token.value !== "tomllib") continue;
    if (direct && (previous?.value === "import" || previous?.value === ",")) {
      const next = tokens[i + 1];
      if (next?.line === token.line && ![",", ";"].includes(next.value)) return false;
      imported = true;
    } else if (!imported || !moduleRead(tokens, i)) return false;
  }
  return imported;
}

// A parameter, loop target, alias or assignment can shadow the module
// within a smaller scope. Never infer authority from the spelling alone.
/** @param {Tokens} tokens @param {number} i */
function moduleRead(tokens, i) {
  if (tokens[i - 1]?.value === "." || tokens[i + 1]?.value !== ".") return false;
  if (tokens[i - 1]?.value === "del") return false;
  return tokens[i + 3]?.value !== "=" || tokens[i + 4]?.value === "=";
}

const LANGUAGE_CODECS = new Map([
  ["kt", new Set(["Json", "encodeToString", "decodeFromString", "encodeToJsonElement"])],
  ["rs", new Set(["Serialize", "Deserialize", "Serializer", "Deserializer"])],
  ["swift", new Set(["Codable", "Encodable", "Decodable"])],
  ["java", new Set(["toJson", "fromJson", "readTree", "writeValueAsString"])],
  ["cs", new Set(["Newtonsoft", "JsonPropertyName", "JsonProperty"])],
]);

// A template's static prose can name JSON without referencing the codec.
// Only simple, non-codec identifier substitutions prove this distinction.
/** @param {string} literal */
function plainSubstitutions(literal) {
  const rest = literal.replace(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/gu, (match, name) =>
    /^(?:JSON|Json|JSONEncoder|JSONDecoder|JSONSerialization|JSONObject)$/u.test(name) ? match : "");
  return !rest.includes("${") && !rest.includes("\\(");
}

/** @param {string} literal @param {boolean} interpolation @param {string | undefined} after */
function jsonLiteral(literal, interpolation, after) {
  const decoded = literal.replace(/\\(?:u00(?:22|7[bBdD])|x(?:22|7[bBdD])|")/gu,
    escape => escape.length === 2 ? '"' : String.fromCharCode(Number.parseInt(escape.slice(-2), 16)));
  return JSON_LITERAL.test(decoded) || /^\s*\[\s*(?:"|true\b|false\b|null\b|-?\d)/u.test(decoded) ||
    (after === "]" && ["JSON", "parse", "stringify"].includes(literal)) ||
    (interpolation && /\b(?:JSON|Json|JSONEncoder|JSONDecoder|JSONSerialization|JSONObject)\b/u.test(literal) &&
      !plainSubstitutions(literal));
}

/** @param {Token} token @param {string | undefined} before @param {string | undefined} after
 * @param {string} language @param {RejectAt} rejectAt
 * @param {{tokens: Tokens, index: number, unreboundTomllib?: boolean}} context
 */
function checkJson(token, before, after, language, rejectAt, { tokens, index, unreboundTomllib = false }) {
  const { value, literal, line } = token;
  const reason = "handwritten JSON construction or codec";
  if (literal !== undefined) {
    const interpolation = token.quote === "`" || ["swift", "kt"].includes(language);
    if (jsonLiteral(literal, interpolation, after)) rejectAt(line, reason);
    return;
  }
  if (CODECS.has(value) || value === "JSON" || LANGUAGE_CODECS.get(language)?.has(value)) {
    return rejectAt(line, reason);
  }
  if (value === "json" && after === "!" && tokens[index + 2]?.value !== "=") return rejectAt(line, reason);
  if (language === "py" && value === "json" && (before === "from" || before === "import")) {
    return rejectAt(line, reason);
  }
  if (before !== ".") return;
  if (value === "json" && after === "(") return rejectAt(line, reason);
  if (language === "go" && ["Marshal", "Unmarshal", "NewEncoder", "NewDecoder"].includes(value)) {
    return rejectAt(line, reason);
  }
  if (language === "py") checkPythonCodec(tokens, index, unreboundTomllib, rejectAt);
}

/** @param {Tokens} tokens @param {number} index @param {boolean} tomllib @param {RejectAt} rejectAt */
function checkPythonCodec(tokens, index, tomllib, rejectAt) {
  const token = tokens[index];
  if (!token || !["loads", "dumps", "load", "dump"].includes(token.value)) return;
  if (tomllib && token.value.startsWith("load") && tokens[index - 2]?.value === "tomllib" &&
      tokens[index - 3]?.value !== ".") return;
  rejectAt(token.line, "handwritten JSON construction or codec");
}

export {
  MAX_SOURCE_BYTES,
  tokenize,
  checkRecordShapes,
  MAX_DEPTH,
  hasUnreboundTomllib,
  checkJson,
  TYPE_KEYWORDS,
  nameKey,
  CONTRACT_SUFFIX,
  reject,
  hasNativeChecks,
  addSchema,
};
