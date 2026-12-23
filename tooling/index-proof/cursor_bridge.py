"""Extract the cursor movement, publication and sale cascade SQL from Rust."""
import os
import re
import subprocess

from sql_predicates import expression, translate
from verify import HERE, WORK, MARKET, audit_axioms, require
from write_bridge import statement, quoted, walk, owner, where, settlements, payment, payout


def bound(query, args, source=walk, trailing=True):
    # Match the SQL plus the binding sequence, not just a matching literal elsewhere.
    def compact(s):
        return "".join(re.sub(r'\\\s+', '', s).split())
    expected = '"' + query + ('",)' if trailing else '")') + ''.join(f".bind({arg})" for arg in args)
    body = compact(source)
    literal = compact(expected)
    require(body.count(literal) == 1 and not body.split(literal)[1].startswith(".bind("),
            f"Review binding order for {query[:64]}")


def assigned(sql, fields):
    node = statement(sql)
    expected = statement("UPDATE shop.chain_cursor SET last_block=1")
    expected.whereClause = node.whereClause
    expected.targetList = node.targetList
    require(node == expected and len({t.name for t in node.targetList}) == len(node.targetList),
            "Unsupported cursor update")
    values = {t.name: t.val for t in node.targetList}
    require(values.keys() == fields.keys(), "Review cursor columns")
    for name, value in fields.items():
        require(values[name] == expression(value), "Review assignment of " + name)
    return node.whereClause


advance, rewind = [re.sub(r'\\\s+', '', s) for s in re.findall(
    r'"(UPDATE shop.chain_cursor SET last_block = \$5,[^"]*)"', walk)]
clear = quoted(walk, "UPDATE shop.chain_cursor SET diverged_at = NULL")
hide = quoted(walk, "UPDATE shop.chain_cursor SET folded_block = NULL, folded_at = NULL, \\")
touch = quoted(walk[walk.index("pub async fn touch_started("):].split("\n}", 1)[0], "UPDATE shop.chain_cursor")
prune = quoted(walk, "DELETE FROM shop.chain_checkpoint WHERE indexer = $1 AND network = $2 AND block_number > $3")
checkpoint = quoted(walk, "WITH pruned AS (")
bound(advance, ["indexer", "net.db_name()", "expected.0", "expected.1", "casts::to_i64(header.number)?",
                "&header.hash", "header.timestamp", "verified_sales", "super::sale_history::VERSION"])
bound(rewind, ["indexer", "net.db_name()", "from.0", "from.1", "to", "keep.map(|k| k.0)", "keep.map(|k| k.1)"])
bound(checkpoint, ["indexer", "net.db_name()", "expected.0", "casts::to_i64(header.number)?",
                   "&header.hash", "header.timestamp", "CHECKPOINTS_KEPT - 1"])
require("pub const CHECKPOINTS_KEPT: i64 = 64;" in walk, "Review checkpoint bound")
require("const PUBLICATION_REUSE: ChronoDuration = ChronoDuration::minutes(1);" in walk, "Review reuse interval")
bound(prune, ["indexer", "net.db_name()", "to"])
for sql in (clear, hide, touch):
    bound(sql, ["owner.indexer", "owner.net.db_name()", "at.0", "at.1"] +
          (["f64::from(STARTED_SECONDS)"] if sql == touch else []))


def expand(source, macro, replacement, count):
    parts = re.split(r',\s*' + re.escape(macro) + r'!\(\)\s*,?\s*', source.strip())
    require(len(parts) == count + 1, "Review " + macro)
    require(all(re.fullmatch(r'"[^"]*"', part) for part in parts[:-1]), "Unexpected SQL prefix")
    require(not parts[-1] or re.fullmatch(r'"[^"]*"', parts[-1]), "Unexpected SQL suffix")
    return replacement.join(part[1:-1] for part in parts)


def concat(start, macro, replacement, count, last):
    body, = re.findall(r'concat!\(\s*("' + re.escape(start) + r'.*?)\s*\)\)\s*\.bind\(owner.indexer\)(.*?)(?:;|\.execute|\.fetch_one)', walk, re.S)
    sql, bindings = body
    args = ["owner.net.db_name()", "owner.generation", "owner.chain_id", "block"] + last
    require("".join(bindings.split()) == "".join(f".bind({arg})" for arg in args), "Review publication binds")
    return expand(sql, macro, replacement, count)


macro, = re.findall(r'macro_rules! publication_eligible \{.*?concat!\((.*?)\)\s*\};', walk, re.S)
eligible = expand(macro, "owner_fence", owner, 1)
record = concat("UPDATE shop.chain_cursor SET fold_through = $5", "owner_fence", owner, 1, [])
publish = concat("UPDATE shop.chain_cursor SET folded_block = last_block", "publication_eligible", eligible, 1, [])
reuse = concat("WITH standing AS", "publication_eligible", eligible, 2, ["PUBLICATION_REUSE.as_seconds_f64()"])
fold = (MARKET / "sale_fold/mod.rs").read_text()
sale = quoted(fold, "WITH removed AS (\n            DELETE FROM shop.sale_execution")

bound(sale, ["net.db_name()", "from"], fold, trailing=False)
payment_key = ["net.db_name()", "p.block", "p.index", "p.ordinal"]
bound(payment, payment_key + ["split.payer", "split.payee", "&p.currency", "&p.gross"], settlements)
bound(payout, payment_key + ["casts::len_i32(n)?", "l.role", "&l.recipient", "l.amount.to_string()"],
      settlements, trailing=False)

key = {"indexer = $1": "key", "network = $2": "networkMatches"}
cas = {**key, "last_block = $3": "height == expected",
       "last_block_hash IS NOT DISTINCT FROM $4": "stored == supplied"}
rules = {**key, "last_block = $5": "height == next", "owner_generation = $3": "worker == current",
         "chain_id = $4": "bound == some chain", "quarantine_reason IS NULL": "!quarantine",
         "full_history": "full", "last_block_hash IS NOT NULL": "hash.isSome", "fold_through = $5": "fold == some next"}
now = "timezone('UTC', now())"
base = dict(last_block="$5", last_block_hash="$6", last_block_time="$7", updated_at=now)
history = "$8 AND ($3 = start_block - 1 OR (sale_covered_rewinds = reorg_rewinds AND sale_input_version = $9 AND sale_verified_through = $3))"


def terms():
    forward = dict(base)
    for field, result in [("sale_covered_rewinds", "reorg_rewinds"), ("sale_input_version", "$9"),
                          ("sale_verified_through", "$5")]:
        forward[field] = f"CASE WHEN {history} THEN {result} ELSE {field} END"
    back = dict(base, fold_through="NULL", folded_block="NULL", folded_at="NULL", diverged_at="NULL",
                sale_covered_rewinds="CASE WHEN sale_covered_rewinds = reorg_rewinds THEN reorg_rewinds + 1 END",
                sale_verified_through="CASE WHEN sale_verified_through IS NOT NULL THEN least(sale_verified_through,$5) END",
                sale_repair_upper="NULL", sale_dirty_from="least(sale_dirty_from,$5::bigint + 1)",
                sale_history_revision="sale_history_revision+1", reorg_rewinds="reorg_rewinds+1")
    publish_fields = dict(folded_block="last_block", folded_at=now)
    standing, renewal = statement(reuse).withClause.ctes
    reuse_shape = statement("""WITH standing AS (SELECT 1 FROM shop.chain_cursor),
        renewed AS (UPDATE shop.chain_cursor SET folded_block=last_block RETURNING 1)
        SELECT EXISTS (SELECT FROM standing), EXISTS (SELECT FROM renewed)""")
    reuse_shape.withClause.ctes[0].ctequery.whereClause = standing.ctequery.whereClause
    reuse_shape.withClause.ctes[1].ctequery = renewal.ctequery
    require(reuse_shape == statement(reuse), "Review cursor-only result")
    standing_rules = {**rules, "folded_block = $5": "published == some next",
        "folded_at > timezone('UTC', now()) - make_interval(secs => $6)":
            "stamp.any (fun t => decide (now - 60000000 < t))",
        "folded_at <= timezone('UTC', now())": "stamp.any (fun t => decide (t ≤ now))",
        "NOT EXISTS (SELECT FROM shop.projection_write WHERE indexer = $1 AND network = $2 AND pending)":
            "!pending",
        "$1 <> 'nft'": "!nft",
        "EXISTS (SELECT FROM shop.projection_write WHERE indexer = $1 AND network = $2 AND projection = 'nft_order')":
            "orderPresent"}
    require(standing.ctename == "standing" and renewal.ctename == "renewed", "Review reuse CTEs")
    renew = renewal.ctequery
    expected = statement(publish + " RETURNING 1")
    expected.whereClause = expression("NOT EXISTS (SELECT FROM standing) AND " + eligible)
    require(renew == expected, "Review renewal")
    removed, = statement(sale).withClause.ctes
    expected_sale = statement("WITH removed AS (DELETE FROM shop.sale_execution RETURNING block_time) "
                              "SELECT DISTINCT block_time/86400*86400 FROM removed")
    expected_sale.withClause.ctes[0].ctequery.whereClause = removed.ctequery.whereClause
    require(statement(sale) == expected_sale, "Review cascading delete")
    return {
        "ADVANCE": translate(assigned(advance, forward), {**cas, "last_block < $5": "decide (height < next)"}),
        "REWIND": translate(assigned(rewind, back), {**cas, "last_block >= $5": "decide (next ≤ height)"}),
        "HIDE": translate(assigned(hide, dict(folded_block="NULL", folded_at="NULL",
                                             diverged_at=f"coalesce(diverged_at,{now})")), cas),
        "CLEAR": translate(assigned(clear, dict(diverged_at="NULL")), cas),
        "TOUCH": translate(assigned(touch, dict(updated_at=f"greatest(updated_at,{now}-make_interval(secs => $5))")), cas),
        "RECORD": translate(assigned(record, dict(fold_through="$5")), rules),
        "PUBLISH": translate(assigned(publish, publish_fields), rules),
        "RENEW": translate(renew.whereClause, {**rules, "NOT EXISTS (SELECT FROM standing)": "!standing"}),
        "STANDING": translate(standing.ctequery.whereClause, standing_rules),
        "SALE": translate(removed.ctequery.whereClause, {
            "network=$1": "x.network == target", "block_number>$2": "decide (fork < x.height)"}),
        "PRUNE": where(prune, "DELETE FROM shop.chain_checkpoint", {**key, "block_number > $3": "decide (fork < height)"})
    }


if __name__ == "__main__":
    source = (HERE / "CursorWrites.lean.in").read_text()
    for key_name, term in terms().items():
        source = source.replace("@" + key_name + "@", term)
    path = WORK / "CursorWrites.lean"
    path.write_text(source)
    run = subprocess.run(["lean", "+leanprover/lean4:v4.36.0", "-DwarningAsError=true", path],
                         env=dict(os.environ, LEAN_PATH=str(WORK)), text=True, stdout=subprocess.PIPE)
    print(run.stdout)
    run.check_returncode()
    audit_axioms(run.stdout, {"movement", "guardedPublication", "saleDelete", "prune", "reuseWindow"})
