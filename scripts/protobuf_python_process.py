# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Prove guarded CLI inputs and process ownership without executing consumer code."""

import ast

from protobuf_python_calls import function_body, functions, module_nodes, module_reads, rebound
from protobuf_python_commands import clean_module, dotted, statement_is


def exit_call(guard, argv=False):
    # An error handler may translate local failures to another exit status.
    # The successful path must terminate the process with the result of main.
    if len(guard.body) != 1:
        return None
    statement = guard.body[0]
    if isinstance(statement, ast.Try):
        if len(statement.body) != 1 or statement.orelse or statement.finalbody:
            return None
        statement = statement.body[0]
    if isinstance(statement, ast.Raise) and not statement.cause:
        call = statement.exc
        if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name) or call.func.id != "SystemExit":
            return None
    elif isinstance(statement, ast.Expr):
        call = statement.value
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == "exit"
                and isinstance(call.func.value, ast.Name) and call.func.value.id == "sys"):
            return None
    else:
        return None
    if call.keywords or len(call.args) != 1 or not isinstance(call.args[0], ast.Call):
        return None
    result = call.args[0]
    if (len(result.args) == (1 if argv else 0) and not result.keywords
            and isinstance(result.func, ast.Name) and result.func.id == "main"):
        return call
    return None


def argv_status(tree, node, guard):
    # Only the interpreter's complete argument vector can establish the
    # process boundary. Lists supplied by another caller remain ordinary data.
    args = node.args
    if (len(args.args) != 1 or args.posonlyargs or args.kwonlyargs or args.vararg
            or args.kwarg or args.defaults or not clean_module(tree, "sys")):
        return False
    arg = args.args[0]
    if (not arg.annotation or ast.dump(arg.annotation) != ast.dump(ast.parse("list[str]", mode="eval").body)
            or arg.arg in {"sys", "main", "SystemExit"} or rebound(node, arg.arg, original=arg)):
        return False
    if any(rebound(tree, name) for name in ("list", "str")):
        return False
    if len(guard.body) != 1 or not statement_is(guard.body[0], "raise SystemExit(main(sys.argv))"):
        return False
    if any(isinstance(n, ast.Attribute) and dotted(n) == "sys.argv"
           and n is not guard.body[0].exc.args[0].args[0] for n in module_nodes(tree)):
        return False
    return any(isinstance(n, ast.Name) and n.id == arg.arg and isinstance(n.ctx, ast.Load)
               for n in function_body(node))


def guarded_body(tree, guard):
    # Suppressing bytecode avoids leaving a cache in the checkout. Verify
    # the entire setup and reject any other mutation of the sys module.
    if len(guard.body) != 2 or not statement_is(guard.body[0], "sys.dont_write_bytecode = True"):
        return guard.body
    imports = [a for n in tree.body if isinstance(n, ast.Import)
               for a in n.names if a.name == "sys" and not a.asname]
    writes = [s.targets[0] for s in tree.body if isinstance(s, ast.Assign)
              and statement_is(s, "sys.dont_write_bytecode = True")]
    writes.append(guard.body[0].targets[0])
    if len(imports) != 1 or rebound(tree, "sys", original=imports[0], verified_writes=writes):
        return guard.body
    return guard.body[1:]


def cancellation_flag(node, stmt):
    args = stmt.args
    if (stmt.decorator_list or len(args.args) != 2 or len(stmt.body) != 1 or args.defaults
            or args.kwonlyargs or args.vararg or args.kwarg or args.posonlyargs
            or rebound(node, stmt.name, original=stmt)):
        return None
    write = stmt.body[0]
    if (not isinstance(write, ast.Assign) or len(write.targets) != 1
            or not isinstance(write.value, ast.Constant) or write.value.value is not True):
        return None
    target = write.targets[0]
    if not isinstance(target, ast.Attribute) or not isinstance(target.value, ast.Name):
        return None
    state = target.value.id
    # Both handler and loop must refer to the same local state instance.
    for definition in node.body:
        if definition is stmt:
            break
        if (isinstance(definition, ast.Assign) and len(definition.targets) == 1
                and isinstance(definition.targets[0], ast.Name) and definition.targets[0].id == state
                and isinstance(definition.value, ast.Call)
                and not rebound(node, state, original=definition.targets[0], verified_writes=[target])):
            return dotted(target)
    return None


def signal_loop(node):
    # Conformance drivers own a cancellation loop. A signal constant,
    # a callback reference or a helper named signal alone proves nothing.
    handlers = {}
    for stmt in node.body:
        if isinstance(stmt, ast.FunctionDef):
            flag = cancellation_flag(node, stmt)
            if flag:
                handlers[stmt.name] = (flag, set())
        elif isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
            call = stmt.value
            if (dotted(call.func) == "signal.signal" and len(call.args) == 2
                    and not call.keywords and isinstance(call.args[1], ast.Name)):
                handler = handlers.get(call.args[1].id)
                if handler:
                    handler[1].add(dotted(call.args[0]))
        elif isinstance(stmt, ast.While):
            condition = stmt.test
            if isinstance(condition, ast.BoolOp) and isinstance(condition.op, ast.And):
                condition = condition.values[0]
            if not isinstance(condition, ast.UnaryOp) or not isinstance(condition.op, ast.Not):
                continue
            for flag, signals in handlers.values():
                if signals == {"signal.SIGINT", "signal.SIGTERM"} and dotted(condition.operand) == flag:
                    return True
    return False


def mock_assertion(method):
    # A method merely named assert_called_once on an arbitrary object says
    # nothing about tests. Bind it to the mock in this enclosing with suite.
    for statement in method.body:
        if not isinstance(statement, ast.With):
            continue
        for item in statement.items:
            call, target = item.context_expr, item.optional_vars
            if (not isinstance(call, ast.Call) or dotted(call.func) != "patch.object"
                    or len(call.args) != 2 or not isinstance(call.args[1], ast.Constant)
                    or not isinstance(call.args[1].value, str) or not isinstance(target, ast.Name)
                    or rebound(method, target.id, original=target)):
                continue
            for check in statement.body:
                if not isinstance(check, ast.Expr) or not isinstance(check.value, ast.Call):
                    continue
                op = check.value.func
                if (isinstance(op, ast.Attribute) and op.attr in {"assert_called_once", "assert_not_called"}
                        and isinstance(op.value, ast.Name) and op.value.id == target.id
                        and not check.value.args and not check.value.keywords):
                    return True
    return False


def suite_helpers(path, cases, users, defs):
    # Only test-reachable module functions count. Unused cycles, aliases
    # and callbacks cannot convert a general importer into a test-only one.
    if not cases or users[path.stem] - {path}:
        return False
    helpers = {n for n in defs.values() if isinstance(n, (ast.ClassDef, *functions))} - cases
    if any(not isinstance(n, ast.FunctionDef) or n.decorator_list for n in helpers):
        return False
    pending = list(cases)
    while pending and helpers:
        node = pending.pop()
        reads = module_reads(node)
        for call in ast.walk(node):
            if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func in reads:
                target = defs.get(call.func.id)
                if target in helpers:
                    helpers.remove(target)
                    pending.append(target)
    return not helpers
