# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Index Python input types and resolve command-local method receivers."""

import ast

from protobuf_python_calls import binding, function_body, functions as function_nodes, module_nodes, rebound
from protobuf_python_commands import dotted, statement_is


def parameter_names(annotation):
    # A caller can supply any arm of a PEP 604 union. Only follow the
    # outer alternatives: the type argument of a container, an arbitrary
    # expression or a quoted forward reference is not a direct input.
    pending = [annotation]
    while pending:
        node = pending.pop()
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            pending.extend((node.right, node.left))
        elif isinstance(node, (ast.Name, ast.Attribute)):
            yield dotted(node).split(".")[-1]


def parameter_annotations(tree):
    return [[node.lineno, name]
            for node in module_nodes(tree) if isinstance(node, function_nodes)
            for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs)
            for name in parameter_names(arg.annotation)]


def plain_method(owner, call, escaped):
    member = call.func.attr
    methods = [n for n in owner.body if isinstance(n, ast.FunctionDef) and n.name == member]
    if len(methods) != 1 or member in escaped or member.startswith("__"):
        return None
    method = methods[0]
    args = method.args
    if (method.decorator_list or getattr(method, "type_params", ()) or args.posonlyargs or args.kwonlyargs
            or args.defaults or args.vararg or args.kwarg or call.keywords
            or any(isinstance(a, ast.Starred) for a in call.args)
            or len(args.args) != len(call.args) + 1 or args.args[0].arg != "self"
            or rebound(owner, member, original=method)):
        return None
    receivers = {a.value for a in ast.walk(method) if isinstance(a, ast.Attribute)}
    if any(isinstance(n, ast.Name) and n.id == "self" and n not in receivers for n in ast.walk(method)):
        return None
    return method


def caught_method(handler, classes, escaped):
    # A typed catch followed by a bare rethrow can attach progress to an
    # existing failure. Do not infer a receiver from a tuple or an alias.
    if (not isinstance(handler.type, ast.Name) or not handler.name or len(handler.body) != 2
            or not isinstance(handler.body[0], ast.Expr) or not isinstance(handler.body[1], ast.Raise)
            or handler.body[1].exc is not None):
        return None
    owner = classes.get(handler.type.id)
    if (not owner or owner.decorator_list or len(owner.bases) != 1
            or not isinstance(owner.bases[0], ast.Name) or owner.bases[0].id != "Exception"):
        return None
    call = handler.body[0].value
    if (not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute)
            or not isinstance(call.func.value, ast.Name) or call.func.value.id != handler.name
            or any(isinstance(n, ast.Name) and n.id == handler.name and n is not call.func.value
                   for n in ast.walk(handler))):
        return None
    method = plain_method(owner, call, escaped)
    if not method or not isinstance(method.returns, ast.Constant) or method.returns.value is not None:
        return None
    # Only conditional assignments of arguments to existing instance fields
    # are local updates. A call, return or computed write needs its own proof.
    fields = set()
    for init in owner.body:
        if not isinstance(init, ast.FunctionDef) or init.name != "__init__":
            continue
        for stmt in init.body:
            if isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                fields.add(dotted(stmt.target))
            elif isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
                fields.add(dotted(stmt.targets[0]))
    params = {a.arg for a in method.args.args[1:]}
    body = method.body[1:] if ast.get_docstring(method, clean=False) is not None else method.body
    for stmt in body:
        if (not isinstance(stmt, ast.If) or stmt.orelse or len(stmt.body) != 1
                or not isinstance(stmt.test, ast.Compare) or len(stmt.test.ops) != 1):
            return None
        write = stmt.body[0]
        if (not isinstance(write, ast.Assign) or len(write.targets) != 1
                or not isinstance(write.value, ast.Name) or write.value.id not in params):
            return None
        target = dotted(write.targets[0])
        if target not in fields or not target.startswith("self.") or target.count(".") != 1:
            return None
        param = write.value.id
        if not (statement_is(stmt, f"if {param} > {target}: {target} = {param}")
                or statement_is(stmt, f"if {target} is None: {target} = {param}")):
            return None
    return method if body else None


def lookup_methods(tree, function, classes, escaped):
    # Resolve an immutable record after a single dictionary lookup. The
    # table must have no other readers: an alias could replace any entry.
    for stmt in function.body:
        if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)
                and isinstance(stmt.value, ast.Call) and not stmt.value.keywords and len(stmt.value.args) == 1):
            continue
        lookup = stmt.value.func
        if not (isinstance(lookup, ast.Attribute) and lookup.attr == "get" and isinstance(lookup.value, ast.Name)):
            continue
        name = lookup.value.id
        reads = [n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == name and isinstance(n.ctx, ast.Load)]
        tables = [s for s in tree.body if isinstance(s, ast.Assign) and len(s.targets) == 1
                  and isinstance(s.targets[0], ast.Name) and s.targets[0].id == name and isinstance(s.value, ast.Dict)]
        if len(tables) != 1 or reads != [lookup.value] or rebound(tree, name, original=tables[0].targets[0]):
            continue
        table = tables[0].value
        if not table.values or None in table.keys or not all(
                isinstance(v, ast.Call) and isinstance(v.func, ast.Name) for v in table.values):
            continue
        owner = classes.get(table.values[0].func.id)
        if (not owner or owner.bases or not owner.decorator_list or getattr(owner, "type_params", ())
                or not statement_is(ast.Expr(value=owner.decorator_list[0]), "dataclass(frozen=True)")
                or any(v.func.id != owner.name for v in table.values)):
            continue
        receiver = stmt.targets[0]
        if rebound(function, receiver.id, original=receiver):
            continue
        fields = {n.target.id for n in owner.body if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name)}
        refs = {n for n in ast.walk(function) if isinstance(n, ast.Name) and n.id == receiver.id and n is not receiver}
        calls = []
        for n in function_body(function):
            if getattr(n, "lineno", 0) <= stmt.lineno:
                continue
            if isinstance(n, ast.Compare) and len(n.ops) == 1 and isinstance(n.ops[0], ast.IsNot):
                if isinstance(n.comparators[0], ast.Constant) and n.comparators[0].value is None:
                    refs.discard(n.left)
            if isinstance(n, ast.Attribute) and n.attr in fields and isinstance(n.ctx, ast.Load):
                refs.discard(n.value)
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.value in refs:
                calls.append(n)
                refs.remove(n.func.value)
        if not refs:
            for call in calls:
                method = plain_method(owner, call, escaped)
                if method:
                    yield method


def command_receivers(modules, candidates, users, isolated, roots, escaped):
    for path in candidates.keys() & roots.keys():
        if users[path.stem] - isolated:
            continue
        tree = modules[path]
        nodes = candidates[path]
        if any(isinstance(n, ast.Call) and dotted(n.func) in {"exec", "eval", "setattr", "delattr", "globals"}
               for n in module_nodes(tree)):
            continue
        classes = {n.name: n for n in tree.body if n in nodes and isinstance(n, ast.ClassDef)
                   and not rebound(tree, n.name, original=n)
                   and not any(isinstance(m, ast.FunctionDef) and m.name.startswith("__") and m.name != "__init__"
                               for m in n.body)}
        if not classes:
            continue
        for fn in tree.body:
            if fn not in nodes or not isinstance(fn, ast.FunctionDef):
                continue
            nodes.update(lookup_methods(tree, fn, classes, escaped))
            if not rebound(tree, "Exception"):
                for handler in function_body(fn):
                    if isinstance(handler, ast.ExceptHandler):
                        method = caught_method(handler, classes, escaped)
                        if method:
                            nodes.add(method)


def membership_property(tree, method, fields):
    # A fixed literal tested against a frozen field is derived state.
    if not (isinstance(method, ast.FunctionDef) and len(method.body) == 1
            and isinstance(method.body[0], ast.Return) and isinstance(method.body[0].value, ast.Compare)):
        return False
    expr = method.body[0].value
    if (not isinstance(expr.left, ast.Name) or not expr.left.id.isupper()
            or dotted(expr.comparators[0]).removeprefix("self.") not in fields):
        return False
    member = expr.comparators[0]
    if not isinstance(member, ast.Attribute) or dotted(member.value) != "self":
        return False
    if not statement_is(method, f"@property\ndef {method.name}(self) -> bool: return {expr.left.id} in self.{member.attr}"):
        return False
    return any(isinstance(n, ast.Assign) and len(n.targets) == 1 and dotted(n.targets[0]) == expr.left.id
               and isinstance(n.value, ast.Constant) and isinstance(n.value.value, str)
               and not rebound(tree, expr.left.id, original=n.targets[0]) for n in tree.body)


def forwarding_calls(tree, owner, use, value, functions, depth):
    # Follow one private positional binding at a time. A matching annotation
    # alone proves nothing. Each callee must have exactly this call site.
    if depth == 0:
        return None
    for fn in functions:
        if not (isinstance(fn, ast.FunctionDef) and not fn.decorator_list and fn.name == dotted(use.func)
                and not use.keywords and not any(isinstance(a, ast.Starred) for a in use.args)
                and len(fn.args.args) == len(use.args) and not fn.args.posonlyargs
                and not rebound(tree, fn.name, original=fn)):
            continue
        if any(isinstance(n, ast.Name) and n.id == fn.name and n is not use.func for n in module_nodes(tree)):
            continue
        arg = fn.args.args[use.args.index(value)]
        if dotted(arg.annotation) != owner.name or rebound(fn, arg.arg, original=arg):
            continue
        refs = {n for n in ast.walk(fn) if isinstance(n, ast.Name) and n.id == arg.arg}
        calls = []
        for node in function_body(fn):
            if isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load):
                refs.discard(node.value)
            if not isinstance(node, ast.Call):
                continue
            if isinstance(node.func, ast.Attribute) and dotted(node.func.value) == arg.arg:
                calls.append((node, None))
            if isinstance(node.func, ast.Name):
                for actual in node.args:
                    if actual in refs:
                        refs.remove(actual)
                        calls.append((node, actual))
        if refs:
            return None
        resolved = []
        for call, actual in calls:
            if actual is None:
                resolved.append(call)
                continue
            nested = forwarding_calls(tree, owner, call, actual, functions, depth - 1)
            if nested is None:
                return None
            resolved.extend(nested)
        return resolved
    return None


def forwarded_state(modules, candidates, roots, bindings, escaped):
    from protobuf_python_process import signal_handler
    for path in roots.keys() & candidates.keys():
        tree = modules[path]
        for main in tree.body:
            if not (isinstance(main, ast.FunctionDef) and main.name == "main" and main in candidates[path]
                    and signal_handler(main)):
                continue
            for stmt in main.body:
                if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name)
                        and isinstance(stmt.value, ast.Call) and isinstance(stmt.value.func, ast.Name)
                        and not stmt.value.args and not stmt.value.keywords):
                    continue
                local, name = stmt.targets[0], stmt.value.func.id
                target = binding(bindings, path, name)
                if not target or target[1] not in candidates.get(target[0], ()):
                    continue
                peer, owner = target
                if (not isinstance(owner, ast.ClassDef) or owner.bases or owner.decorator_list or owner.name != name
                        or rebound(modules[peer], name, original=owner) or rebound(main, name)
                        or rebound(main, local.id, original=local, member="__class__")):
                    continue
                refs = {n for n in ast.walk(main) if isinstance(n, ast.Name) and n.id == local.id and n is not local}
                for attr in ast.walk(main):
                    if isinstance(attr, ast.Attribute):
                        refs.discard(attr.value)
                if len(refs) != 1:
                    continue
                ref = next(iter(refs))
                for call in function_body(main):
                    if (isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and ref in call.args
                            and call.lineno > stmt.lineno):
                        members = forwarding_calls(tree, owner, call, ref, candidates[path], 3)
                        for member in members or ():
                            method = plain_method(owner, member, escaped)
                            if method:
                                candidates[peer].add(method)


def reflective_binding(tree):
    # An implicit frame or locals mapping exposes a nested declaration
    # without another Name load. Reject dynamic and ambiguous scopes.
    hidden = {"exec", "eval", "locals", "globals", "vars", "getattr", "builtins", "__builtins__",
              "__import__", "inspect", "f_locals", "f_back", "_getframe", "currentframe",
              "__globals__", "__closure__", "__dict__", "__code__", "gi_frame", "cr_frame",
              "tb_frame", "__traceback__", "getclosurevars", "settrace", "setprofile"}
    for node in module_nodes(tree):
        if isinstance(node, ast.Name) and node.id in hidden:
            return True
        if isinstance(node, ast.Attribute) and node.attr in hidden:
            return True
        if isinstance(node, ast.alias) and node.name.split(".")[0] in hidden:
            return True
    return False


def immediate_generator(node, parents, tree):
    # A returned generator can expose a live frame after the owner exits.
    call = parents[node]
    return (isinstance(call, ast.Call) and call.args == [node] and not call.keywords
            and isinstance(call.func, ast.Name) and call.func.id in {"any", "all"}
            and not rebound(tree, call.func.id))


def local_invocation(call, node, arity):
    return (isinstance(call, ast.Call) and call.func is node and not call.keywords
            and len(call.args) == arity and not any(isinstance(x, ast.Starred) for x in call.args))


def direct_local(tree, owner, helper, parents):
    args = helper.args
    if (helper.decorator_list or getattr(helper, "type_params", ()) or args.posonlyargs or args.kwonlyargs
            or args.vararg or args.kwarg or args.defaults or rebound(owner, helper.name, original=helper)):
        return False
    nested = {n for statement in helper.body for n in ast.walk(statement)}
    invoked = False
    for node in ast.walk(owner):
        # A type alias or annotation can defer name lookup beyond the
        # function invocation. It cannot witness a call to a local helper.
        if type(node).__name__ == "TypeAlias":
            return False
        if isinstance(node, ast.AnnAssign) and any(
                isinstance(ref, ast.Name) and ref.id == helper.name for ref in ast.walk(node.annotation)):
            return False
        if isinstance(node, (ast.Global, ast.Nonlocal, ast.Yield, ast.YieldFrom)):
            return False
        if isinstance(node, (ast.ClassDef, ast.Lambda, *function_nodes)) and node not in (owner, helper):
            return False
        if isinstance(node, ast.GeneratorExp) and not immediate_generator(node, parents, tree):
            return False
        if not isinstance(node, ast.Name) or node.id != helper.name:
            continue
        if not local_invocation(parents[node], node, len(args.args)):
            return False
        if node.lineno > helper.end_lineno:
            invoked = True
        elif node not in nested:
            return False
    return invoked


def local_declarations(tree):
    # Only direct, lexically bound invocations count. A function value
    # passed to a caller, alias or second closure is still an API candidate.
    owners = list(tree.body)
    for cls in tree.body:
        if isinstance(cls, ast.ClassDef) and not cls.decorator_list:
            owners.extend(cls.body)
    candidates = [(owner, helper) for owner in owners if isinstance(owner, ast.FunctionDef)
                  and not owner.decorator_list for helper in owner.body if isinstance(helper, ast.FunctionDef)]
    if not candidates or reflective_binding(tree):
        return
    parents = {child: node for node in module_nodes(tree) for child in ast.iter_child_nodes(node)}
    for owner, helper in candidates:
        if direct_local(tree, owner, helper, parents):
            yield helper.lineno
