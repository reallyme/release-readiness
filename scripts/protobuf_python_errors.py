# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Resolve literal enum members and verify command-local exception handling."""

import ast

from protobuf_python_calls import binding, module_nodes, rebound, receiver_shadowed
from protobuf_python_commands import clean_module, dotted


def local_error(node, program):
    if not (isinstance(node, ast.ClassDef) and not node.decorator_list and not node.keywords
            and len(node.bases) == 1 and dotted(node.bases[0]) in {"ValueError", "RuntimeError", "Exception"}
            and all(isinstance(n, ast.Pass) or isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant)
                    and isinstance(n.value.value, str) for n in node.body)):
        return False
    return any(isinstance(n, ast.Raise) and n.exc and
               dotted(n.exc.func if isinstance(n.exc, ast.Call) else n.exc) == node.name
               for root in program for n in ast.walk(root))


def reason_enum(tree, node):
    if (not isinstance(node, ast.ClassDef) or node.decorator_list or node.keywords
            or len(node.bases) != 1):
        return False
    base = dotted(node.bases[0])
    if base not in {"Enum", "StrEnum", "enum.Enum", "enum.StrEnum"}:
        return False
    imports = [item for stmt in tree.body if isinstance(stmt, ast.ImportFrom)
               and stmt.module == "enum" and not stmt.level for item in stmt.names
               if item.name == base and not item.asname]
    if base.startswith("enum."):
        if not clean_module(tree, "enum"):
            return False
    elif len(imports) != 1 or rebound(tree, base, original=imports[0]):
        return False
    return all(
        isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name)
        and not n.targets[0].id.startswith("_") and isinstance(n.value, ast.Constant)
        and isinstance(n.value.value, str) for n in node.body)


def stable_fixture_binding(tree, name, original):
    if rebound(tree, name, original=original):
        return False
    return not any(isinstance(n, ast.Call) and dotted(n.func).split(".")[-1] in
                   {"setattr", "delattr", "vars", "exec", "eval", "globals", "locals"}
                   for n in module_nodes(tree))


def fixture_members(tree, path, modules):
    # Attribute access in a default argument executes during class creation.
    # Only a direct import of a literal sibling enum supplies inert members.
    if not any(isinstance(d, ast.Attribute) for n in tree.body if isinstance(n, ast.ClassDef)
               for m in n.body if isinstance(m, ast.FunctionDef) for d in (*m.args.defaults, *m.args.kw_defaults)):
        return set()
    packages = {p.parent for p in modules if p.name == "__init__.py"}
    if (any(p.stem == "enum" for p in modules) or any(p.name == "enum" for p in packages)
            or packages.intersection(path.parents)):
        return set()
    siblings = {p.stem: p for p in modules if p.parent == path.parent and p != path}
    members = set()
    for stmt in tree.body:
        if not isinstance(stmt, ast.ImportFrom) or stmt.level or stmt.module not in siblings:
            continue
        sibling = siblings[stmt.module]
        if sibling.with_suffix("") in packages or sum(p.stem == sibling.stem for p in modules) != 1:
            continue
        source = modules[sibling]
        imports = {item.name: item for item in stmt.names if not item.asname}
        for cls in source.body:
            if not isinstance(cls, ast.ClassDef) or cls.name not in imports or not reason_enum(source, cls):
                continue
            if (not stable_fixture_binding(tree, cls.name, imports[cls.name])
                    or not stable_fixture_binding(source, cls.name, cls)):
                continue
            names = {n.targets[0].id for n in cls.body}
            if len(names) == len(cls.body):
                members.update((cls.name, name, stmt.lineno) for name in names)
    return members


def fixture_default(node, members):
    if node is None or isinstance(node, (ast.Constant, ast.Name)):
        return True
    return (isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name)
            and any(node.value.id == owner and node.attr == name and line < node.lineno
                    for owner, name, line in members))


def reason_constructor(node, enum):
    if (not isinstance(node, ast.ClassDef) or node.keywords or node.decorator_list
            or [dotted(n) for n in node.bases] != ["Exception"]):
        return
    body = node.body[1:] if ast.get_docstring(node) is not None else node.body
    if len(body) != 1:
        return
    init = body[0]
    if (not isinstance(init, ast.FunctionDef) or init.name != "__init__" or init.decorator_list
            or len(init.args.args) < 2 or init.args.args[0].arg != "self" or init.args.posonlyargs):
        return
    param = init.args.args[1]
    if param.annotation and dotted(param.annotation) != enum.name:
        return
    expected = {f"self.{param.arg} = {param.arg}", f"super().__init__({param.arg}.value)"}
    optional = {f"self.{arg.arg} = {arg.arg}" for arg in init.args.args[2:]}
    body = {ast.unparse(n) for n in init.body}
    if len(body) == len(init.body) and expected <= body <= expected | optional:
        return param


def stderr_values(tree):
    # Only direct text diagnostics qualify. A JSON report, result object
    # or callback is independently observable even in a private command.
    if not clean_module(tree, "sys") or rebound(tree, "print") or any(
            isinstance(n, ast.Attribute) and not isinstance(n.ctx, ast.Load)
            and dotted(n) == "sys.stderr.write" for n in module_nodes(tree)):
        return set()
    values = set()
    for n in module_nodes(tree):
        if not isinstance(n, ast.Expr) or not isinstance(n.value, ast.Call):
            continue
        call = n.value
        if len(call.args) != 1:
            continue
        if dotted(call.func) == "print":
            if (len(call.keywords) != 1 or call.keywords[0].arg != "file"
                    or dotted(call.keywords[0].value) != "sys.stderr"):
                continue
        elif dotted(call.func) != "sys.stderr.write" or call.keywords:
            continue
        pending = [call.args[0]]
        while pending:
            part = pending.pop()
            if isinstance(part, ast.BinOp) and isinstance(part.op, ast.Add):
                pending.extend([part.left, part.right])
            elif isinstance(part, ast.JoinedStr):
                pending.extend(part.values)
            elif isinstance(part, ast.FormattedValue):
                pending.append(part.value)
            elif isinstance(part, ast.Attribute) and part.attr == "value":
                values.add(part.value)
    return values


def indirect_access(nodes):
    # An unnamed handler can still recover the exception through sys.
    # Reflective access to the namespace can likewise bypass the binding.
    reflective = {"globals", "locals", "vars", "eval", "exec", "__import__", "getattr"}
    observers = {"exc_info", "exception"}
    system = {a.asname or "sys" for n in nodes if isinstance(n, ast.Import) for a in n.names if a.name == "sys"}
    for node in nodes:
        if (isinstance(node, ast.Name) and node.id in reflective
                or isinstance(node, ast.Attribute) and node.attr in observers and dotted(node.value) in system
                or isinstance(node, ast.ImportFrom) and node.module == "sys" and any(
                    a.name in observers for a in node.names)
                or isinstance(node, ast.alias) and node.name in reflective):
            return True
    return False


def confined(tree, enum, error, param, owner):
    # Match every reference by identity. Even one bare member, returned
    # exception or access outside an error handler invalidates the proof.
    nodes = module_nodes(tree)
    uses = {n for n in nodes if isinstance(n, ast.Name) and n.id in {enum.name, error.name}}
    if not uses:
        return False, True
    for cls in (enum, error):
        shadowed = rebound(tree, cls.name, original=cls) if owner else receiver_shadowed(tree, cls.name)
        if shadowed:
            return False, False
    if indirect_access(nodes):
        return False, False
    uses.discard(param.annotation)
    terminal = stderr_values(tree)
    members = {s.targets[0].id for s in enum.body}
    raised = False
    for n in nodes:
        if isinstance(n, ast.Raise) and isinstance(n.exc, ast.Call) and n.exc.func in uses:
            call = n.exc
            if call.func.id != error.name or not call.args:
                return False, False
            member = call.args[0]
            if (not isinstance(member, ast.Attribute) or member.value not in uses
                    or member.value.id != enum.name or member.attr not in members):
                return False, False
            uses.difference_update((member.value, call.func))
            raised = True
        elif isinstance(n, ast.ExceptHandler):
            # A generic handler can observe the same exception without
            # spelling its type. Reject any escape of the caught value.
            types = n.type.elts if isinstance(n.type, ast.Tuple) else [n.type]
            if n.name and any(dotted(t).split(".")[-1] in {"", "Exception", "BaseException"} for t in types):
                if any(isinstance(v, ast.Name) and v.id == n.name for v in ast.walk(n)):
                    return False, False
            for item in types:
                if item in uses and item.id == error.name:
                    uses.remove(item)
                    if not n.name:
                        continue
                    allowed = {v.value for v in terminal if isinstance(v, ast.Attribute) and v.attr == param.arg}
                    allowed.update(v.value for v in ast.walk(n) if isinstance(v, ast.Attribute)
                                   and v.attr in {arg.arg for arg in error.body[-1].args.args[2:]})
                    if any(isinstance(v, ast.Name) and v.id == n.name and v not in allowed for v in ast.walk(n)):
                        return False, False
    for value in terminal:
        if isinstance(value, ast.Attribute) and value.value in uses and value.value.id == enum.name and value.attr in members:
            uses.remove(value.value)
    return raised, not uses


def consumers(path, modules, candidates, isolated):
    # Qualified and dynamic imports cannot provide a unique local binding.
    peers = {path}
    for peer, source in modules.items():
        if peer in isolated:
            continue
        if peer == path:
            continue
        for stmt in module_nodes(source):
            if isinstance(stmt, ast.Import) and any(a.name.split(".")[-1] == path.stem for a in stmt.names):
                return
            if isinstance(stmt, ast.ImportFrom) and (stmt.module or "").split(".")[-1] == path.stem:
                if peer not in candidates or stmt not in source.body or any(a.asname for a in stmt.names):
                    return
                peers.add(peer)
    return peers


def exception_reasons(modules, bindings, reached, candidates, isolated):
    if any(p.stem in {"enum", "sys"} or "enum" in p.parts for p in modules):
        return
    for path, private in candidates.items():
        tree = modules[path]
        enums = [n for n in reached[path] if reason_enum(tree, n)]
        if not enums or rebound(tree, "Exception") or rebound(tree, "super"):
            continue
        peers = consumers(path, modules, candidates, isolated)
        if not peers:
            continue
        for enum in enums:
            for error in reached[path]:
                param = reason_constructor(error, enum)
                if not param:
                    continue
                raised = False
                for peer in peers:
                    source = modules[peer]
                    names = {n.id for n in module_nodes(source) if isinstance(n, ast.Name)}
                    if any(binding(bindings, peer, cls.name) != (path, cls)
                           for cls in (error, enum) if cls.name in names):
                        break
                    used, safe = confined(source, enum, error, param, peer == path)
                    if not safe:
                        break
                    raised |= used
                else:
                    if raised:
                        private.add(enum)
