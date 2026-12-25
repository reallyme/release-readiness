# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Follow descriptor-backed response templates to verified Rust byte constants."""

import ast

from protobuf_python_calls import function_body
from protobuf_python_probes import constant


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
