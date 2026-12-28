# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Follow descriptor-backed response templates to verified Rust byte constants."""

import ast

from protobuf_python_calls import function_body
from protobuf_python_probes import constant, option_assertions


def only_return(fn):
    # Nested functions have independent return scopes, but their default
    # arguments execute in the parent. Reject yields even in those expressions.
    returns = [n for n in function_body(fn) if isinstance(n, ast.Return)]
    return returns == [fn.body[-1]] and not any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(fn))


def literal_outputs(fn):
    if not only_return(fn) or not isinstance(fn.body[-1].value, ast.Dict):
        return None
    keys = [constant(key) for key in fn.body[-1].value.keys]
    return keys if all(keys) and len(set(keys)) == len(keys) else None


RESPONSES = ("binding_failure.rs", "challenge_rejection.rs")
TRANSPORT = "contract/src/generated/transport/"


def response_outputs(fn, names, siblings):
    # The outer plugin must consume this expansion without any replacement
    # keys. inventory_outputs has already rejected unknown later expansions.
    if not set(RESPONSES).issubset(names) or set(RESPONSES).intersection(siblings) or not literal_outputs(fn):
        return []
    return [(name, fn.body[-1].value.values[names.index(name)]) for name in RESPONSES]


def same(node, statement):
    """Compare syntax without depending on generator layout or literal quoting."""
    return ast.dump(node) == ast.dump(ast.parse(statement).body[0])


def descriptor_keys(fn):
    # The reviewed generator validates the message definitions. Prove that
    # the interpolation uses the descriptor results, not hardcoded keys.
    keys = {
        "code_key, = failure_keys(metadata, 'BindingFailureBody', ('code',))",
        "challenge_key, message_key = failure_keys(metadata, 'ChallengeRejectionBody', ('code', 'message'))",
        "rejection = values.Extensions[extension]",
        """lines = ["fn binding_failure_body(status: u16) -> &'static [u8] {", "    match status {"]""",
        "require(rejection.code == dict(codes)[400].removeprefix('BINDING_FAILURE_').lower())",
        "require(rejection.message == 'Invalid request')",
    }
    statements = {ast.dump(stmt) for stmt in fn.body[:-2] if isinstance(stmt, (ast.Assign, ast.Expr))}
    return all(ast.dump(ast.parse(pattern).body[0]) in statements for pattern in keys)


def response_sites(fn, outputs, generated):
    if not outputs:
        return []
    projected = {name: value for name, value in outputs if name in RESPONSES}
    if len(projected) != len(RESPONSES):
        return []
    if not all(TRANSPORT + name in generated for name in RESPONSES):
        return []
    expected = (
        r"""'\n'.join([*lines, '    }', '}'])""",
        """f'const INVALID_REQUEST_BODY: &[u8] = br#"{payload}"#;'""",
    )
    if not descriptor_keys(fn) or not all(
            ast.dump(projected[key]) == ast.dump(ast.parse(expression, mode="eval").body)
            for key, expression in zip(RESPONSES, expected)):
        return []
    payload = fn.body[-2]
    if not same(payload, """payload = f'{{"{challenge_key}":"{rejection.code}","{message_key}":"{rejection.message}"}}'"""):
        return []
    loops = [stmt for stmt in fn.body if isinstance(stmt, ast.For) and isinstance(stmt.target, ast.Tuple)]
    if len(loops) != 1 or not same(loops[0], """for status, name in sorted(codes[1:], key=lambda pair: pair[0] == 500):
        pattern = "_" if status == 500 else str(status)
        code = name.removeprefix("BINDING_FAILURE_").lower()
        lines.append(f'        {pattern} => br#"{{"{code_key}":"{code}"}}"#,')"""):
        return []
    # The list and the payload may flow only to the two response files.
    # In particular a log, a second consumer or a post-processing step
    # disqualifies both literals, even in an otherwise verified generator.
    uses = {"lines": 3, "payload": 2, "rejection": 5, "code_key": 2, "challenge_key": 2, "message_key": 2}
    for node in ast.walk(fn):
        if isinstance(node, ast.Name) and node.id in uses:
            uses[node.id] -= 1
    if any(uses.values()):
        return []
    line = loops[0].body[-1].value.args[0]
    # The source lexer records the quote after the single f prefix.
    return [(value.lineno, value.col_offset + 1) for value in (line, payload.value)]


TOKEN = "device_token.rs"


def token_output(fn, names, siblings):
    if TOKEN not in names or TOKEN in siblings or not literal_outputs(fn):
        return []
    return [(TOKEN, fn.body[-1].value.values[names.index(TOKEN)])]


def token_sites(tree, approved, outputs, generated):
    """Only the comparison against decoded options is an assertion.

    The signer consumes the descriptor bytes. Independent Rust generation
    must still prove where those bytes go after the native inventory retires.
    """
    if TRANSPORT + TOKEN not in generated:
        return []
    functions = {fn.name: fn for fn in approved}
    if len(functions) != len(approved) or not {"require", "definitions", "token_projection", "sources"} <= functions.keys():
        return []
    sources = functions["sources"]
    definitions = functions["definitions"]
    projection = functions["token_projection"]
    if not all(only_return(fn) for fn in (sources, definitions, projection)):
        return []
    destinations = [value for name, value in outputs.get(sources) or () if name == TOKEN]
    if len(destinations) != 1 or not same(ast.Expr(value=destinations[0]), 'token_projection(profiles["TOKEN"], protected)'):
        return []
    if len(sources.body) < 2 or not same(sources.body[-2],
            "profiles, budget, seconds, protected = definitions(files[SOURCE])"):
        return []
    if sum(isinstance(node, ast.Name) and node.id == "protected" for node in ast.walk(sources)) != 2:
        return []
    if not same(definitions.body[-1], "return profiles, budget, seconds, protected"):
        return []
    if [arg.arg for arg in projection.args.args] != ["members", "header"]:
        return []
    decodes = [s for s in projection.body if same(s, 'protected = header.decode("ascii")')]
    uses = [n.id for n in ast.walk(projection) if isinstance(n, ast.Name)]
    if len(decodes) != 1 or uses.count("header") != 1 or uses.count("protected") != 2:
        return []
    result = projection.body[-1].value
    if not (isinstance(result, ast.Call) and isinstance(result.func, ast.Attribute) and result.func.attr == "join"
            and constant(result.func.value) == "\n" and len(result.args) == 1 and not result.keywords
            and isinstance(result.args[0], ast.List)):
        return []
    expected = """f'const PROTECTED_HEADER: &[u8] = br#"{protected}"#;'"""
    if not any(same(ast.Expr(value=member), expected) for member in result.args[0].elts):
        return []
    # Keep the rejection guard in the same lexical scope as the header
    # lookup. A comparison with a second field cannot authenticate the token.
    checks = [n for n in ast.walk(definitions) if isinstance(n, ast.If) and
              any(same(stmt, "protected = metadata.Extensions[header]") for stmt in n.body)]
    if len(checks) != 1:
        return []
    assertions = set(option_assertions(tree, {definitions, functions["require"]}))
    return [(n.lineno, n.col_offset + 1) for stmt in checks[0].body if isinstance(stmt, ast.Expr)
            and isinstance(stmt.value, ast.Call) and len(stmt.value.args) == 1
            and isinstance(stmt.value.args[0], ast.Compare) and isinstance(stmt.value.args[0].left, ast.Name)
            and stmt.value.args[0].left.id == "protected" for n in stmt.value.args[0].comparators
            if (n.lineno, n.col_offset + 1) in assertions]
