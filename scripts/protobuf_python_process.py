# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Prove guarded CLI inputs and process ownership without executing consumer code."""

import ast

from protobuf_python_calls import binding, function_body, functions, module_nodes, module_reads, rebound
from protobuf_python_commands import clean_module, dotted, statement_is


def entry(node):
    return (isinstance(node, ast.If) and not node.orelse and isinstance(node.test, ast.Compare)
            and isinstance(node.test.left, ast.Name) and node.test.left.id == "__name__"
            and len(node.test.ops) == 1 and isinstance(node.test.ops[0], ast.Eq)
            and isinstance(node.test.comparators[0], ast.Constant)
            and node.test.comparators[0].value == "__main__")


def qualified_targets(tree, item, target, bindings, reads, parents):
    # Resolve a module object only when every reference is accounted for.
    # Passing even one function as data would expose it outside this proof.
    if rebound(tree, item.name, original=item):
        return set()
    calls = set()
    for ref in parents:
        if (isinstance(ref, ast.alias) and ref is not item and ref.name.split(".")[-1] == item.name
                or isinstance(ref, ast.ImportFrom) and (ref.module or "").split(".")[-1] == item.name):
            return set()
        if not isinstance(ref, ast.Name) or ref.id != item.name:
            continue
        attr = parents[ref]
        if ref not in reads or not isinstance(attr, ast.Attribute) or not isinstance(attr.ctx, ast.Load):
            return set()
        use = parents[attr]
        resolved = binding(bindings, target, attr.attr)
        if not resolved:
            return set()
        owner, definition = resolved
        if isinstance(definition, ast.ClassDef):
            # A nominal reference does not itself establish local ownership of
            # a class. Its declaration still needs independent evidence.
            if (isinstance(use, ast.ExceptHandler) and use.type is attr
                    or isinstance(use, ast.FunctionDef) and use.returns is attr
                    or isinstance(use, ast.Call) and use.func is attr):
                continue
        if (owner != target or not isinstance(definition, ast.FunctionDef) or definition.decorator_list
                or not isinstance(use, ast.Call) or use.func is not attr):
            return set()
        calls.add(definition)
    return calls


def sibling_calls(modules, roots, users, isolated, bindings, reached):
    # Follow only direct calls from an unimported command to a uniquely
    # resolved sibling. Never promote a package or seed a whole module.
    for path in roots.keys() & reached.keys():
        if users[path.stem] - isolated:
            continue
        tree = modules[path]
        imports = [(a, path.with_name(a.name + ".py")) for n in tree.body
                   if isinstance(n, ast.Import) for a in n.names if not a.asname and "." not in a.name]
        imports = [(a, t) for a, t in imports if t in bindings and users[t.stem] - isolated == {path}
                   and t.with_suffix("") / "__init__.py" not in modules]
        if not imports:
            continue
        nodes = module_nodes(tree)
        if any(isinstance(n, ast.Call) and dotted(n.func).split(".")[-1] in
               {"vars", "globals", "locals", "eval", "exec", "__import__", "import_module"}
               or isinstance(n, ast.Attribute) and dotted(n) in {"sys.path", "sys.modules"}
               for n in nodes):
            continue
        parents = {child: n for n in nodes for child in ast.iter_child_nodes(n)}
        reads = {ref for node in reached[path] for ref in module_reads(node)}
        for item, target in imports:
            calls = qualified_targets(tree, item, target, bindings, reads, parents)
            if all(not rebound(modules[target], fn.name, original=fn) for fn in calls):
                for fn in calls:
                    yield target, fn


def redirect_override(owner):
    # urllib invokes the override itself. There is no direct call edge in
    # application code, so require the complete refusal, including its ABI.
    if (owner.decorator_list or owner.keywords or getattr(owner, "type_params", ())
            or len(owner.bases) != 1 or dotted(owner.bases[0]) != "urllib.request.HTTPRedirectHandler"):
        return None
    body = owner.body[1:] if ast.get_docstring(owner) is not None else owner.body
    if len(body) != 1 or not isinstance(body[0], ast.FunctionDef):
        return None
    method = body[0]
    for opaque in ("object", "Any"):
        signature = (f"def redirect_request(self, req: urllib.request.Request, fp: {opaque}, "
                     f"code: int, msg: str, headers: {opaque}, newurl: str) -> None: return None")
        if ast.dump(method) == ast.dump(ast.parse(signature).body[0]):
            return method
    return None


def opener_handlers(args, reference):
    # Third-party handlers receive the opener via add_parent and could
    # retain or publish its list of handlers. Permit only standard peers.
    found = False
    for arg in args:
        if arg is reference or (isinstance(arg, ast.Call) and arg.func is reference
                                and not arg.args and not arg.keywords):
            found = True
            continue
        if not isinstance(arg, ast.Call):
            return False
        name = dotted(arg.func)
        if name == "urllib.request.HTTPSHandler":
            if arg.args or any(k.arg != "context" or not isinstance(k.value, ast.Name) for k in arg.keywords):
                return False
        elif name == "urllib.request.HTTPHandler":
            if arg.args or arg.keywords:
                return False
        elif name == "urllib.request.ProxyHandler":
            if (arg.keywords or len(arg.args) != 1 or not isinstance(arg.args[0], ast.Dict)
                    or arg.args[0].keys):
                return False
        else:
            return False
    return found


def local_opener(function, reference):
    # A returned opener would expose its handlers. Only accept a local
    # construction whose single read enters an HTTP response context.
    if function.decorator_list:
        return False
    for stmt in function.body:
        if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1
                and isinstance(stmt.targets[0], ast.Name) and isinstance(stmt.value, ast.Call)):
            continue
        call, local = stmt.value, stmt.targets[0]
        if dotted(call.func) != "urllib.request.build_opener" or call.keywords:
            continue
        if not opener_handlers(call.args, reference):
            continue
        if rebound(function, local.id, original=local) or any(
                isinstance(n, (ast.Global, ast.Nonlocal)) and local.id in n.names for n in ast.walk(function)):
            return False
        reads = [n for n in ast.walk(function) if isinstance(n, ast.Name) and n.id == local.id and n is not local]
        if len(reads) != 1:
            return False
        for node in function_body(function):
            if isinstance(node, ast.withitem) and isinstance(node.context_expr, ast.Call):
                op = node.context_expr.func
                if isinstance(op, ast.Attribute) and op.value is reads[0] and op.attr == "open":
                    return True
    return False


def standard_request(tree):
    imports = [a for stmt in tree.body if isinstance(stmt, ast.Import) for a in stmt.names
               if not a.asname and a.name in {"urllib.request", "urllib.error", "urllib.parse"}]
    if sum(a.name == "urllib.request" for a in imports) != 1 or rebound(tree, "urllib", verified_writes=imports):
        return False
    nodes = module_nodes(tree)
    parents = {child: n for n in nodes for child in ast.iter_child_nodes(n)}
    for node in nodes:
        if (isinstance(node, ast.alias) and node.name.split(".")[0] == "urllib" and node not in imports
                or isinstance(node, ast.ImportFrom) and (node.module or "").split(".")[0] == "urllib"):
            return False
        if isinstance(node, ast.Call) and dotted(node.func).split(".")[-1] in {
                "eval", "exec", "setattr", "delattr", "globals", "locals", "vars", "__import__"}:
            return False
        if not isinstance(node, ast.Name) or node.id != "urllib":
            continue
        module = parents.get(node)
        member = parents.get(module)
        if (not isinstance(module, ast.Attribute) or not isinstance(member, ast.Attribute)
                or not isinstance(member.ctx, ast.Load)):
            return False
        if dotted(member) == "urllib.request.build_opener":
            call = parents.get(member)
            if not isinstance(call, ast.Call) or call.func is not member:
                return False
    return True


def redirect_guards(modules, reached, internal, isolated):
    if any(path.stem == "urllib" or "urllib" in path.parts for path in modules):
        return
    owners = {}
    for path in internal:
        matches = [n for n in modules[path].body if isinstance(n, ast.ClassDef) and n in reached[path]
                   and any(dotted(base) == "urllib.request.HTTPRedirectHandler" for base in n.bases)]
        if len(matches) == 1:
            owners[path] = matches[0]
    if not owners:
        return
    peer_uses = {owner.name: set() for owner in owners.values()}
    for peer, tree in modules.items():
        if peer in isolated:
            continue
        for node in module_nodes(tree):
            if isinstance(node, (ast.Attribute, ast.alias)):
                name = node.attr if isinstance(node, ast.Attribute) else node.name
                if name in peer_uses:
                    peer_uses[name].add(peer)
    # Do not extend ordinary class reachability. Only these two declaration
    # sites can be runtime hooks. The body and caller retain all codec checks.
    for path, owner in owners.items():
        tree = modules[path]
        method = redirect_override(owner)
        if not method or rebound(tree, owner.name, original=owner) or not standard_request(tree):
            continue
        if any(rebound(tree, name) for name in ("int", "str", "object")):
            continue
        if dotted(method.args.args[2].annotation) == "Any":
            imports = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "typing"
                       and not n.level for a in n.names if a.name == "Any" and not a.asname]
            if len(imports) != 1 or rebound(tree, "Any", original=imports[0]):
                continue
        reads = [n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == owner.name]
        if len(reads) != 1 or not any(isinstance(fn, ast.FunctionDef) and local_opener(fn, reads[0])
                                      for fn in reached[path]):
            continue
        if peer_uses[owner.name] - {path}:
            continue
        internal[path].update((owner.lineno, method.lineno))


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


def bytecode_setup(tree, guard):
    # Suppressing bytecode avoids leaving a cache in the checkout. Verify
    # the entire setup and reject any other mutation of the sys module.
    if len(guard.body) != 2 or not statement_is(guard.body[0], "sys.dont_write_bytecode = True"):
        return False
    imports = [a for n in tree.body if isinstance(n, ast.Import)
               for a in n.names if a.name == "sys" and not a.asname]
    writes = [s.targets[0] for s in tree.body if isinstance(s, ast.Assign)
              and statement_is(s, "sys.dont_write_bytecode = True")]
    writes.append(guard.body[0].targets[0])
    return len(imports) == 1 and not rebound(tree, "sys", original=imports[0], verified_writes=writes)


def guarded_body(tree, guard):
    return guard.body[1:] if bytecode_setup(tree, guard) else guard.body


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


def signal_handler(node):
    # Conformance drivers own a cancellation loop. A signal constant,
    # a callback reference or a helper named signal alone proves nothing.
    handlers = {}
    for stmt in node.body:
        if isinstance(stmt, ast.FunctionDef):
            flag = cancellation_flag(node, stmt)
            if flag:
                handlers[stmt.name] = (flag, stmt, {})
        elif isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
            call = stmt.value
            if (dotted(call.func) == "signal.signal" and len(call.args) == 2
                    and not call.keywords and isinstance(call.args[1], ast.Name)):
                handler = handlers.get(call.args[1].id)
                if handler:
                    handler[2][dotted(call.args[0])] = call.args[1]
        elif isinstance(stmt, ast.While):
            condition = stmt.test
            if isinstance(condition, ast.BoolOp) and isinstance(condition.op, ast.And):
                condition = condition.values[0]
            if not isinstance(condition, ast.UnaryOp) or not isinstance(condition.op, ast.Not):
                continue
            for flag, callback, signals in handlers.values():
                if signals.keys() == {"signal.SIGINT", "signal.SIGTERM"} and dotted(condition.operand) == flag:
                    return callback, set(signals.values())
    return None


def signal_loop(node):
    return signal_handler(node) is not None


def runtime_hooks(modules, reached, internal, isolated, roots):
    redirect_guards(modules, reached, internal, isolated)
    if any(path.stem == "signal" or "signal" in path.parts for path in modules):
        return
    for path in internal.keys() & roots.keys():
        tree = modules[path]
        if not clean_module(tree, "signal"):
            continue
        for fn in tree.body:
            if not (isinstance(fn, ast.FunctionDef) and fn.name == "main" and fn.lineno in internal[path]):
                continue
            match = signal_handler(fn)
            if not match:
                continue
            callback, registrations = match
            # Recognizing a process entry does not make every nested callback
            # private. Both registrations must be the only uses of this one.
            refs = {n for n in ast.walk(fn) if isinstance(n, ast.Name) and n.id == callback.name}
            if refs != registrations or getattr(callback, "type_params", ()):
                continue
            if any(arg.annotation and dotted(arg.annotation) != name
                   for arg, name in zip(callback.args.args, ("int", "object"))):
                continue
            if callback.returns and not (isinstance(callback.returns, ast.Constant) and callback.returns.value is None):
                continue
            if any(isinstance(n, (ast.Global, ast.Nonlocal)) and callback.name in n.names
                   or isinstance(n, ast.Call) and dotted(n.func) in {"globals", "locals", "vars", "exec", "eval"}
                   for n in ast.walk(fn)):
                continue
            internal[path].add(callback.lineno)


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
