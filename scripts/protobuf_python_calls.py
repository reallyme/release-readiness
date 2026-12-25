# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Resolve Python calls within closed verification commands."""

import ast
from functools import cache

functions = (ast.FunctionDef, ast.AsyncFunctionDef)


def joined_constants(lookup, parents, definitions):
    """Resolve a fixed tuple of namespace reads without permitting dynamic dispatch."""
    expr = parents[lookup]
    if not isinstance(expr, ast.GeneratorExp) or expr.elt is not lookup or len(expr.generators) != 1:
        return False
    loop, call = expr.generators[0], parents[expr]
    if not (isinstance(call, ast.Call) and call.args == [expr] and not call.keywords
            and isinstance(call.func, ast.Attribute) and call.func.attr == "join"
            and isinstance(call.func.value, ast.Constant) and isinstance(call.func.value.value, str)
            and isinstance(lookup.slice, ast.Name) and isinstance(loop.target, ast.Name)
            and loop.target.id == lookup.slice.id and not loop.ifs and not loop.is_async
            and isinstance(loop.iter, ast.Tuple) and loop.iter.elts):
        return False
    for key in loop.iter.elts:
        if not isinstance(key, ast.Constant) or not isinstance(key.value, str) or not key.value.isupper():
            return False
        field = definitions.get(key.value)
        if not (isinstance(field, ast.Assign) and len(field.targets) == 1
                and isinstance(field.value, ast.Constant) and isinstance(field.value.value, str)):
            return False
    return True


# One isolated worker handles one immutable graph. Index only whole modules
# and top-level bindings so nested expressions cannot multiply storage.
@cache
def module_nodes(tree: ast.Module):
    return tuple(ast.walk(tree))


def function_body(node, *, declarations=False):
    # A return from a nested callback is not the caller's result.
    pending = list(node.body)
    while pending:
        item = pending.pop()
        if isinstance(item, (*functions, ast.ClassDef, ast.Lambda)):
            if declarations and isinstance(item, ast.FunctionDef):
                yield item
            continue
        yield item
        pending.extend(ast.iter_child_nodes(item))


def bound_pattern(node):
    # Structural pattern matching first appeared in Python 3.10.
    if isinstance(node, ast.ExceptHandler) or type(node).__name__ in {"MatchAs", "MatchStar"}:
        return node.name
    if type(node).__name__ == "MatchMapping":
        return node.rest
    return None


def binding(bindings, path, name):
    target = bindings[path].get(name)
    if target and isinstance(target[1], str):
        target = bindings.get(target[0], {}).get(target[1])
    return target


def method_calls(owner, direct, decorated):
    # Start with methods called on an actual constructor result and follow
    # direct self calls. An unrelated object's method name proves nothing.
    methods = {n.name: n for n in owner.body if isinstance(n, ast.FunctionDef)}
    if len(methods) != sum(isinstance(n, ast.FunctionDef) for n in owner.body):
        return
    pending, seen = list(direct), set()
    while pending:
        name = pending.pop()
        method = methods.get(name)
        if not method or method in seen or getattr(method, "type_params", ()):
            continue
        args = method.args.posonlyargs + method.args.args
        if method.decorator_list:
            if (len(method.decorator_list) != 1 or not isinstance(method.decorator_list[0], ast.Name)
                    or method.decorator_list[0].id not in {"staticmethod", "classmethod"}
                    or method.decorator_list[0].id in decorated):
                continue
            if method.decorator_list[0].id == "classmethod" and (not args or args[0].arg != "cls"):
                continue
        elif not args or args[0].arg != "self":
            continue
        seen.add(method)
        yield method
        if method.decorator_list:
            continue
        # A nested function has its own receiver. Neither a shadowed self
        # nor a replaced method establishes a call on this instance.
        members = {call.func.attr for call in function_body(method)
                   if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                   and isinstance(call.func.value, ast.Name) and call.func.value.id == "self"}
        for member in members:
            if not rebound(method, "self", original=args[0], member=member):
                pending.append(member)


def receiver_fields(bindings, path, owner):
    # Resolve self.field only when its sole assignment is a direct
    # construction in __init__. No inference from a method name alone.
    init = next((m for m in owner.body if isinstance(m, ast.FunctionDef) and m.name == "__init__"), None)
    if not init or init.decorator_list:
        return {}
    fields = {}
    for stmt in init.body:
        if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.value, ast.Call)
                and isinstance(stmt.value.func, ast.Name) and isinstance(stmt.targets[0], ast.Attribute)):
            continue
        field = stmt.targets[0]
        if not isinstance(field.value, ast.Name) or field.value.id != "self":
            continue
        constructor = stmt.value.func.id
        target = binding(bindings, path, constructor)
        if not target or not isinstance(target[1], ast.ClassDef) or rebound(init, constructor):
            continue
        if any(isinstance(n, ast.Attribute) and n.attr == field.attr and not isinstance(n.ctx, ast.Load)
               and n is not field for n in ast.walk(owner)):
            continue
        fields[field.attr] = target[1]
    return fields


def receiver_dispatch(bindings, candidates, path, method):
    # A direct call may pass self to a private helper. Follow the
    # corresponding formal parameter only while its binding is stable.
    for call in function_body(method):
        if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name):
            continue
        for arg in call.args:
            if not isinstance(arg, ast.Name) or arg.id != "self" or receiver_shadowed(method, call.func.id):
                continue
            parameter = parameter_use(binding(bindings, path, call.func.id), call, arg)
            if not parameter:
                continue
            module, fn, name = parameter
            if fn not in candidates.get(module, ()):
                continue
            formal = next((n for n in (*fn.args.posonlyargs, *fn.args.args) if n.arg == name), None)
            if not formal:
                continue
            members = {use.func.attr for use in function_body(fn)
                       if isinstance(use, ast.Call) and isinstance(use.func, ast.Attribute)
                       and isinstance(use.func.value, ast.Name) and use.func.value.id == name}
            for member in members:
                if not rebound(fn, name, original=formal, member=member):
                    yield member


def called_members(bindings, candidates, direct, escaped, decorated):
    owners = {n: path for path, nodes in candidates.items() for n in nodes if isinstance(n, ast.ClassDef) and not n.bases}
    pending = [owner for owner in owners if direct.get(owner)]
    resolved = set()
    while pending:
        owner = pending.pop()
        path = owners[owner]
        fields = receiver_fields(bindings, path, owner)
        for method in method_calls(owner, direct[owner], decorated):
            if method in resolved or method.name in escaped:
                continue
            resolved.add(method)
            candidates[path].add(method)
            if method.decorator_list or not method.args.args or rebound(method, "self", original=method.args.args[0]):
                continue
            for name in receiver_dispatch(bindings, candidates, path, method):
                if name not in direct[owner]:
                    direct[owner].add(name)
                    pending.append(owner)
            if not fields:
                continue
            for call in function_body(method):
                if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute):
                    continue
                receiver = call.func.value
                if not (isinstance(receiver, ast.Attribute) and isinstance(receiver.value, ast.Name)
                        and receiver.value.id == "self"):
                    continue
                target = fields.get(receiver.attr)
                if target in owners and call.func.attr not in direct.setdefault(target, set()):
                    direct[target].add(call.func.attr)
                    pending.append(target)


def pool_callbacks(tree):
    # A standard executor consumed inside its own context manager cannot
    # register the callback on an application object. Reject other executors,
    # arbitrary receivers and rebinding of either the import or the instance.
    imports = [a for n in tree.body if isinstance(n, ast.ImportFrom)
               and n.module == "concurrent.futures" and not n.level for a in n.names
               if a.name == "ThreadPoolExecutor" and not a.asname]
    if len(imports) != 1:
        return set()
    reserved = {"ThreadPoolExecutor", "list"}
    callbacks, references = set(), set()
    for block in module_nodes(tree):
        if not isinstance(block, ast.With) or len(block.items) != 1 or len(block.body) != 1:
            continue
        item = block.items[0]
        manager, handle = item.context_expr, item.optional_vars
        if not (isinstance(manager, ast.Call) and isinstance(manager.func, ast.Name)
                and manager.func.id == "ThreadPoolExecutor" and isinstance(handle, ast.Name)):
            continue
        statement = block.body[0]
        if not isinstance(statement, ast.Assign) or not isinstance(statement.value, ast.Call):
            continue
        consume = statement.value
        if not (isinstance(consume.func, ast.Name) and consume.func.id == "list"
                and len(consume.args) == 1 and not consume.keywords):
            continue
        call = consume.args[0]
        if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                and isinstance(call.func.value, ast.Name) and call.func.value.id == handle.id
                and call.func.attr == "map" and len(call.args) >= 2):
            continue
        if handle.id in reserved:
            return set()
        reserved.add(handle.id)
        references.update((manager.func, handle, call.func.value))
        callbacks.add(call.args[0])
    if not callbacks:
        return set()
    for n in module_nodes(tree):
        if isinstance(n, ast.alias) and n not in imports and (n.asname or n.name.split(".")[0]) in reserved:
            return set()
        if (isinstance(n, (*functions, ast.ClassDef)) and n.name in reserved) or bound_pattern(n) in reserved:
            return set()
        if isinstance(n, ast.arg) and n.arg in reserved:
            return set()
        if isinstance(n, ast.Name) and n.id in reserved and n not in references:
            if n.id != "list" or not isinstance(n.ctx, ast.Load):
                return set()
    return callbacks


def local_bindings(node):
    if not isinstance(node, functions):
        return set()
    # Default arguments are evaluated before local variables exist.
    locals_ = {n.arg for n in ast.iter_child_nodes(node.args) if isinstance(n, ast.arg)}
    locals_.update(n.targets[0].id for n in node.body if isinstance(n, ast.Assign)
                   and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name))
    outer = {name for n in ast.walk(node) if isinstance(n, (ast.Global, ast.Nonlocal)) for name in n.names}
    outer.update(n.id for n in ast.walk(node.args) if isinstance(n, ast.Name))
    return locals_ - outer


@cache
def module_reads(node):
    return frozenset(free_names(node))


def free_names(node):
    """Follow free names into nested functions but not shadowing locals."""
    pending = [(node, set())]
    while pending:
        item, hidden = pending.pop()
        if isinstance(item, ast.Name) and isinstance(item.ctx, ast.Load) and item.id not in hidden:
            yield item
        if isinstance(item, functions):
            shadowed = hidden | local_bindings(item)
            statements = set(item.body)
            for child in ast.iter_child_nodes(item):
                pending.append((child, shadowed if child in statements else hidden))
        else:
            pending.extend((child, hidden) for child in ast.iter_child_nodes(item))


def instance_calls(bindings, path, node, descendants, direct):
    # Resolve single-assignment instances and closures over them. A
    # reassignment or parameter with the same name invalidates the binding.
    if not isinstance(node, functions):
        return
    stores, ambiguous = {}, set()
    for n in descendants:
        if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load):
            stores[n.id] = stores.get(n.id, 0) + 1
        if isinstance(n, ast.arg):
            ambiguous.add(n.arg)
        if isinstance(n, (ast.Nonlocal, ast.Global)):
            ambiguous.update(n.names)
        if isinstance(n, (*functions, ast.ClassDef)) and n is not node:
            ambiguous.add(n.name)
        if isinstance(n, ast.alias):
            ambiguous.add(n.asname or n.name)
        ambiguous.add(bound_pattern(n))
    instances = {}
    for item in function_body(node):
        if not (isinstance(item, ast.Assign) and len(item.targets) == 1 and isinstance(item.targets[0], ast.Name)
                and isinstance(item.value, ast.Call) and isinstance(item.value.func, ast.Name)):
            continue
        name = item.targets[0].id
        constructor = item.value.func.id
        if constructor in stores or name in ambiguous or stores[name] != 1:
            continue
        if constructor in ambiguous and not any(
                isinstance(statement, ast.ImportFrom) and statement.lineno < item.lineno
                and any((alias.asname or alias.name) == constructor for alias in statement.names)
                for statement in node.body):
            continue
        owner = binding(bindings, path, constructor)
        if owner and isinstance(owner[1], ast.ClassDef):
            instances[name] = (owner[1], item.lineno)
    if not instances:
        return
    for item in descendants:
        if isinstance(item, ast.Call) and isinstance(item.func, ast.Attribute) and isinstance(item.func.value, ast.Name):
            receiver = instances.get(item.func.value.id)
            if receiver and receiver[1] < item.lineno:
                direct.setdefault(receiver[0], set()).add(item.func.attr)


def parameter_use(target, call, argument):
    if not target or not isinstance(target[1], (ast.FunctionDef, ast.ClassDef)):
        return
    owner, fn = target
    receiver = isinstance(fn, ast.ClassDef)
    if receiver:
        constructors = [n for n in fn.body if isinstance(n, ast.FunctionDef) and n.name == "__init__"]
        if len(constructors) != 1 or fn.bases or fn.decorator_list:
            return
        fn = constructors[0]
    if fn.decorator_list or any(isinstance(arg, ast.Starred) for arg in call.args):
        return
    params = fn.args.posonlyargs + fn.args.args
    if argument in call.args:
        index = call.args.index(argument) + int(receiver)
        if index < len(params):
            return owner, fn, params[index].arg
    else:
        for keyword in call.keywords:
            if keyword.value == argument and keyword.arg in {p.arg for p in params + fn.args.kwonlyargs}:
                return owner, fn, keyword.arg


def rebound(scope, name, *, original=None, member=None, verified_writes=()):
    for n in module_nodes(scope) if isinstance(scope, ast.Module) else ast.walk(scope):
        if n is original or n in verified_writes:
            continue
        if isinstance(n, ast.Name) and n.id == name and not isinstance(n.ctx, ast.Load):
            return True
        if isinstance(n, ast.arg) and n.arg == name or bound_pattern(n) == name:
            return True
        if isinstance(n, (*functions, ast.ClassDef)) and n.name == name:
            return True
        if isinstance(n, ast.alias) and (n.asname or n.name.split(".")[0]) in {name, "*"}:
            return True
        if (isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load)
                and isinstance(n.value, ast.Name) and n.value.id == name and (not member or n.attr == member)):
            return True
        if (member and isinstance(n, ast.Call) and isinstance(n.func, ast.Name)
                and n.func.id in {"setattr", "delattr", "vars", "exec", "eval"}):
            return True
    return False


def callback_reads(owner, function):
    # Comprehension targets are local to their expression. A later loop
    # that first assigns a different value also has no read of this binding.
    name = function.name
    pending = list(owner.body)
    while pending:
        node = pending.pop()
        if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, ast.Load):
            yield node
        if isinstance(node, (ast.DictComp, ast.SetComp, ast.ListComp, ast.GeneratorExp)):
            shadowed = False
            for generator in node.generators:
                pending.append(generator.iter)
                if any(isinstance(n, ast.Name) and n.id == name and isinstance(n.ctx, ast.Store)
                       for n in ast.walk(generator.target)):
                    shadowed = True
                    break
                pending.extend(generator.ifs)
            if shadowed:
                continue
        if isinstance(node, ast.For) and node.lineno > function.lineno:
            # A direct assignment dominates the remaining loop body, but
            # not the iterable or else branch (the loop may be empty).
            pending.extend([node.iter, *node.orelse])
            for statement in node.body:
                if (isinstance(statement, ast.Assign) and len(statement.targets) == 1
                        and isinstance(statement.targets[0], ast.Name) and statement.targets[0].id == name):
                    pending.append(statement.value)
                    break
                pending.append(statement)
            continue
        pending.extend(ast.iter_child_nodes(node))


def local_calls_only(owner, function, patterns):
    # Follow only direct local calls and the bound replacement argument
    # of re.sub. Another use, even in a closure, can expose the callback.
    uses = set(callback_reads(owner, function))
    if not uses:
        return False
    for call in ast.walk(owner):
        if not isinstance(call, ast.Call):
            continue
        uses.discard(call.func)
        if isinstance(call.func, ast.Attribute) and call.func.attr == "sub" and isinstance(call.func.value, ast.Name):
            index = patterns.get(call.func.value.id)
            if index is not None and len(call.args) > index and not any(isinstance(a, ast.Starred) for a in call.args):
                uses.discard(call.args[index])
    return not uses


def consumed_callback(bindings, path, call, argument, budget, *, target=None):
    # A reference forwarded to a known local parameter is a callback only
    # when every use ends in a call. Cycles or unknown consumers cannot prove it.
    if budget <= 0 or (target is None and not isinstance(call.func, ast.Name)):
        return False
    parameter = parameter_use(target or binding(bindings, path, call.func.id), call, argument)
    if not parameter:
        return False
    owner, fn, name = parameter
    uses = {n for n in ast.walk(fn) if isinstance(n, ast.Name) and n.id == name}
    if not uses or any(isinstance(n, (*functions, ast.ClassDef, ast.Lambda)) and n is not fn
                       and not uses.isdisjoint(ast.walk(n)) for n in ast.walk(fn)):
        return False
    downstream = []
    for use in ast.walk(fn):
        if not isinstance(use, ast.Call):
            continue
        uses.discard(use.func)
        downstream.extend((use, arg) for arg in (*use.args, *(k.value for k in use.keywords)) if arg in uses)
    if not uses:
        return True
    if len(uses) != 1 or len(downstream) != 1:
        return False
    child, arg = downstream[0]
    if not isinstance(child.func, ast.Name) or receiver_shadowed(fn, child.func.id):
        return False
    return consumed_callback(bindings, owner, child, arg, budget - 1)


def receiver_shadowed(scope, name):
    # command_bindings already rejects ambiguous imports and only resolves
    # local named definitions. A unique local import may be the target itself.
    imports = [item for statement in ast.walk(scope) if isinstance(statement, ast.ImportFrom)
               and not statement.level for item in statement.names if (item.asname or item.name) == name]
    return rebound(scope, name, original=imports[0] if len(imports) == 1 else None)


def command_uses(bindings, reached, exposed, modules, consumed):
    direct, escaped = {}, set()
    shadowed = any(p.stem == "concurrent" or "concurrent" in p.parts for p in modules)
    for path, nodes in reached.items():
        callbacks = (set() if shadowed else pool_callbacks(modules[path])) | consumed[path]
        for node in nodes:
            descendants = tuple(ast.walk(node))
            instance_calls(bindings, path, node, descendants, direct)
            reads = module_reads(node)
            callees = {n.func for n in descendants if isinstance(n, ast.Call)} | callbacks
            for call in descendants:
                if not isinstance(call, ast.Call):
                    continue
                for arg in (*call.args, *(k.value for k in call.keywords)):
                    if not isinstance(arg, ast.Name) or arg not in reads:
                        continue
                    value = binding(bindings, path, arg.id)
                    if value and isinstance(value[1], ast.ClassDef) and value[1].decorator_list:
                        exposed.setdefault(value[0], set()).add(value[1])
                    if not isinstance(call.func, ast.Name) or call.func not in reads:
                        continue
                    if (value and isinstance(value[1], ast.FunctionDef) and not receiver_shadowed(node, call.func.id)
                            and consumed_callback(bindings, path, call, arg, 8)):
                        callees.add(arg)
            for use in descendants:
                if isinstance(use, ast.Call) and isinstance(use.func, ast.Name) and use.func in reads:
                    target = binding(bindings, path, use.func.id)
                    if target and isinstance(target[1], ast.ClassDef):
                        direct.setdefault(target[1], set()).add("__init__")
                if isinstance(use, ast.Attribute):
                    if use not in callees:
                        escaped.add(use.attr)
                    elif isinstance(use.value, ast.Name) and use.value in reads:
                        target = binding(bindings, path, use.value.id)
                        if target and isinstance(target[1], ast.ClassDef) and not receiver_shadowed(node, use.value.id):
                            # Only class-level descriptors can be called this way.
                            if any(isinstance(m, ast.FunctionDef) and m.name == use.attr and m.decorator_list
                                   for m in target[1].body):
                                direct.setdefault(target[1], set()).add(use.attr)
                    elif isinstance(use.value, ast.Call) and isinstance(use.value.func, ast.Name):
                        target = binding(bindings, path, use.value.func.id)
                        if target and isinstance(target[1], ast.ClassDef):
                            direct.setdefault(target[1], set()).add(use.attr)
                if isinstance(use, ast.Name) and use not in callees and use in reads:
                    target = binding(bindings, path, use.id)
                    if target and isinstance(target[1], functions):
                        exposed.setdefault(target[0], set()).add(target[1])
    return direct, escaped
