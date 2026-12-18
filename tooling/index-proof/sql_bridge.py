"""Translate the supported Shop SQL predicates into Lean and reject unknown syntax."""
from pathlib import Path
import re
import os
import subprocess
import sql_queries
from verify import audit_axioms
from pglast import ast, parse_sql

here = Path(__file__).resolve().parent
root = here.parents[1]
out = root / ".agent-work/index-proof"
source = (root / "services/catalyst/shop/src/market/chain_walk.rs").read_text()


def literal(start):
    text = source.split(start, 1)[1].split('"', 2)[1]
    return re.sub(r'\\\s+', '', text)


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


catalogue = (root / "services/catalyst/chain-index/src/catalogue.rs").read_text()
for key, expected in [("MAX_CLOCK_SKEW", 10), ("READY_WINDOW", 30)]:
    if f"pub const {key}: ChronoDuration = ChronoDuration::minutes({expected});" not in catalogue:
        raise ValueError("review clock constants")
if "skew = MAX_CLOCK_SKEW.num_seconds()," not in source.split("pub fn ready_sql_on(", 1)[1].split("\n}", 1)[0]:
    raise ValueError("review skew substitution")
ready = literal("pub fn ready_sql_on(").format(alias="c", now_p="$1", ethereum_chain="$2",
                                                matic_chain="$3", skew=600)
rows = literal("pub(super) async fn rows_published_on(").format(ROWS_PUBLISHED=literal("const ROWS_PUBLISHED:"))
tail = " FROM shop.chain_cursor c WHERE c.indexer = $1 AND c.network = $2"
if not rows.startswith("SELECT ") or not rows.endswith(tail):
    raise ValueError(rows)
ready_rules = {
    "c.full_history": "full",
    "c.folded_block = c.last_block": "height == some tip",
    "c.chain_id = CASE c.network WHEN 'ethereum' THEN $2::bigint WHEN 'matic' THEN $3::bigint END":
        "chain == some (if ethereum then eth else matic)",
    "c.quarantined_at IS NULL": "!quarantine",
    "c.folded_at <= $1 + interval '600 seconds'": "stamp.any (fun t => decide (t ≤ now + 600000000))",
    "c.folded_at >= $1 - interval '30 minutes'": "stamp.any (fun t => decide (t ≥ now - 1800000000))",
}
row_rules = {
    "c.folded_block IS NOT NULL": "published",
    "NOT EXISTS (SELECT 1 FROM shop.projection_write w WHERE w.indexer = c.indexer AND w.network = c.network AND w.projection = ANY($3) AND w.pending)":
        "!ms.any (fun m => m == some true)",
    "$4::text IS NULL": "required.isNone",
    "EXISTS (SELECT 1 FROM shop.projection_write w WHERE w.indexer = c.indexer AND w.network = c.network AND w.projection = $4 AND NOT w.pending)":
        "required == some (some false)",
}
template = (here / 'SqlBridge.lean.in').read_text()
spec = (here / "shop/Spec.lean").read_text()
template = template.replace("@ALLOWED@", spec[spec.index("def allowed"):spec.index("def call")])
terms = [translate(expression(ready), ready_rules), translate(expression(rows[7:-len(tail)]), row_rules)]
for i, (a, b) in enumerate([terms, [terms[0].replace('600000000','599999999'), terms[1]],
                            [terms[0], terms[1].replace('!ms.any','ms.any')]]):
    path = out / f"SqlBridge{i}.lean"
    path.write_text(template.replace('@READY@', a).replace('@ROWS@', b))
    result = subprocess.run(['lean', '+leanprover/lean4:v4.36.0', '-DwarningAsError=true', path],
                            env=dict(os.environ, LEAN_PATH=str(out)), capture_output=True, text=True)
    if not i:
        print(result.stdout, result.stderr)
        result.check_returncode()
        audit_axioms(result.stdout, {"rowCorrespondence", "readyCorrespondence", "readyRule"})
    elif not result.returncode or 'unsolved goals' not in result.stdout and 'rewrite' not in result.stdout:
        raise ValueError(result.stdout)
    else:
        print('rejected mutation', i)

# Execute the original queries on disposable relations. Roll back even on success.
if os.environ.get("CATALYST_TEST_DATABASE_URL"):
    cases = subprocess.check_output(["lean", "+leanprover/lean4:v4.36.0", "--run", "ReadCases.lean"],
                                    cwd=here, env=dict(os.environ, LEAN_PATH=str(out)), text=True)
    statements = [f"""BEGIN;
    CREATE SCHEMA shop;
    CREATE TABLE shop.chain_cursor(indexer text, network text, folded_block bigint);
    CREATE TABLE shop.projection_write(indexer text, network text, projection text, pending boolean);
    PREPARE visibility(text,text,text[],text) AS SELECT coalesce(({rows}),false);
    PREPARE readiness(timestamp,bigint,bigint) AS
    SELECT count(*),count(*) FILTER (WHERE (({ready}) IS TRUE) IS DISTINCT FROM
      (full_history AND coalesce(folded_block=100,false) AND
       coalesce(chain_id=CASE WHEN network='matic' THEN 137 ELSE 1 END,false)
       AND quarantined_at IS NULL AND coalesce(extract(epoch from ($1-folded_at)) BETWEEN -600 AND 1800,false)))
    FROM (SELECT *,100::bigint last_block,$1 + age * interval '1 microsecond' folded_at
      FROM unnest(ARRAY['matic','ethereum']) n(network)
      CROSS JOIN unnest(ARRAY[1,137,80002,NULL]::bigint[]) i(chain_id)
      CROSS JOIN unnest(ARRAY[99,100,101,NULL]::bigint[]) h(folded_block)
      CROSS JOIN unnest(ARRAY[NULL,-1800000001,-1800000000,0,600000000,600000001]) t(age)
      CROSS JOIN unnest(ARRAY[true,false]) f(full_history)
      CROSS JOIN unnest(ARRAY[NULL,$1::timestamp]) q(quarantined_at)) c;
    EXECUTE readiness('2026-01-01',1,137);"""]
    answers = ["768|0"]
    for case in cases.splitlines():
        state, nft, orders, both, required, answer = case.split()
        statements.append('DELETE FROM shop.chain_cursor; DELETE FROM shop.projection_write;')
        if state != 'missing':
            height = '100' if state == 'published' else 'NULL'
            statements.append(f"INSERT INTO shop.chain_cursor VALUES ('nft','matic',{height});")
        for key, marker in [('nft', nft), ('nft_order', orders)]:
            if marker != 'missing':
                statements.append(f"INSERT INTO shop.projection_write VALUES ('nft','matic','{key}',{marker=='pending'});")
        targets = "ARRAY['nft','nft_order']" if both == "true" else "ARRAY['nft']"
        req = {"none": "NULL", "nft": "'nft'", "nft_order": "'nft_order'"}[required]
        statements.append(f"EXECUTE visibility('nft','matic',{targets},{req});")
        answers.append(answer[0])
    statements.extend([sql_queries.checks, "ROLLBACK;"])
    answers.extend(sql_queries.expected)
    values = subprocess.check_output(["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", os.environ["CATALYST_TEST_DATABASE_URL"]],
                                     input="\n".join(statements), text=True).splitlines()
    if values != answers:
        raise ValueError("PostgreSQL mismatch")
    print("PostgreSQL matched", len(cases.splitlines()), "Lean marker cases and 768 readiness cases plus transfer and item projections")
