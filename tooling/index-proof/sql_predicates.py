"""Translate supported SQL predicates by their PostgreSQL TRUE sets."""
from pglast import ast, parse_sql


def expression(s):
    items = parse_sql("SELECT " + s)
    if len(items) != 1:
        raise ValueError(s)
    stmt = items[0].stmt
    val = stmt.targetList[0].val
    dummy = parse_sql('SELECT 1')[0].stmt
    dummy.targetList[0].val = val
    if stmt != dummy:
        raise ValueError(s)
    return val


# Translate only the TRUE set of positive AND/OR terms. A NULL comparison
# cannot pass WHERE. NOT is supported only on two-valued EXISTS atoms.
def translate(node, rules):
    for sql, term in rules.items():
        if node == expression(sql):
            return '(' + term + ')'
    if isinstance(node, ast.BoolExpr) and node.boolop.name in ('AND_EXPR', 'OR_EXPR'):
        sep = ' && ' if node.boolop.name == 'AND_EXPR' else ' || '
        return '(' + sep.join(translate(n, rules) for n in node.args) + ')'
    raise ValueError(f"unmodelled SQL {node}")
