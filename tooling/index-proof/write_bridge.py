"""Check the production statement shapes, then prove the extracted predicates."""
import os
import re
import subprocess
from pglast import parse_sql
from sql_predicates import expression, translate
from verify import HERE, ROOT, WORK, MARKET, audit_axioms, require


def quoted(source, start):
    matches = re.findall(r'"(' + re.escape(start) + r'[^"]*)"', source)
    require(len(matches) == 1, f"Expected exactly one statement beginning {start}")
    return re.sub(r'\\\s+', '', matches[0])


def statement(sql):
    one, = parse_sql(sql)
    return one.stmt


def where(actual, shape, rules):
    node = statement(actual)
    expected = statement(shape)
    expected.whereClause = node.whereClause
    require(node == expected, f"Unsupported statement: {actual}")
    return translate(node.whereClause, rules)


walk = (MARKET / "chain_walk.rs").read_text()
owner = quoted(walk, "owner_generation = $3 AND chain_id")
lock = walk.split("macro_rules! select_owner", 1)[1].split("type Status", 1)[0]
parts = re.findall(r'"([^"]*)"', lock)
require(parts == ["SELECT (", ") IS TRUE, owner_generation, chain_id, quarantine_reason, last_block ",
                  "FROM shop.chain_cursor WHERE indexer = $1 AND network = $2", "", " FOR UPDATE"]
        and "owner_fence!()" in lock and 'select_owner!(" FOR UPDATE")' in lock,
        "Review owner lock composition")
cursor = parts[0] + owner + parts[1] + parts[2] + parts[4]
jobs = (ROOT / "services/catalyst/jobs/src/lib.rs").read_text()
lease = quoted(jobs, "SELECT generation FROM ops.job_lease_fence WHERE namespace = $1 AND name = $2 FOR SHARE")
require(statement(lease) == statement("SELECT generation FROM ops.job_lease_fence "
                                     "WHERE namespace=$1 AND name=$2 FOR SHARE"), "Review job lock")
settlements = (MARKET / "sale_fold/settlements.rs").read_text()
payment = quoted(settlements, "UPDATE shop.sale_payment SET settled=true")
payout = quoted(settlements, "INSERT INTO shop.sale_payout (network,block_number")
require(statement(payout) == statement("""INSERT INTO shop.sale_payout
    (network,block_number,log_index,payment_ordinal,ordinal,role,recipient,amount)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::text::numeric)"""), "Review payout columns")
nft = (MARKET / "nft_index.rs").read_text()
delete = quoted(nft, "WITH gone AS (DELETE FROM shop.nft_event WHERE network")
clear = quoted(nft, "DELETE FROM shop.nft_event e WHERE")
migration = (ROOT / "schemas/migrations/0055_shop_chain_cursor_divergence.sql").read_text()
require(statement(migration) == statement(
    "ALTER TABLE shop.chain_cursor ADD COLUMN IF NOT EXISTS diverged_at timestamp without time zone"),
    "Review cursor migration semantics")


def deletion(sql):
    """The DELETE of a rewind, inside the distinct read of its keys."""
    read = statement(sql)
    deleted = read.withClause.ctes[0].ctequery
    shape = statement("WITH gone AS (DELETE FROM shop.nft_event RETURNING contract_address, token_id) "
                      "SELECT DISTINCT contract_address, token_id::text FROM gone")
    shape.withClause.ctes[0].ctequery.whereClause = deleted.whereClause
    require(read == shape, f"Unsupported statement: {sql}")
    return translate(deleted.whereClause, {
        "network=$1": "net == target", "block_number > $2": "decide (fork < height)"})


require(where(clear, "DELETE FROM shop.nft_event e", {
    "e.network=$1": "net == target", "e.block_number > $2": "decide (fork < height)"}) == deletion(delete),
    "A clear must delete the range of a rewind")


def prove(owner_sql, payment_sql, delete_sql, mutation=None):
    terms = {
        "OWNER": translate(expression(owner_sql), {
            "owner_generation = $3": "worker == current",
            "chain_id = $4": "bound == some chain",
            "quarantine_reason IS NULL": "!quarantine"}),
        "PAYMENT": where(payment_sql, "UPDATE shop.sale_payment SET settled=true,payer=$5,beneficiary=$6", {
            "(network,block_number,log_index,ordinal)=($1,$2,$3,$4)": "sameKey",
            "currency=$7": "p.currency == currency", "gross=$8::text::numeric": "p.gross == gross"}),
        "DELETE": deletion(delete_sql)
    }
    text = (HERE / "Writes.lean.in").read_text()
    for key, term in terms.items():
        text = text.replace(f"@{key}@", term)
    path = WORK / (f"Writes{mutation or ''}.lean")
    path.write_text(text)
    checked = subprocess.run(["lean", "+leanprover/lean4:v4.36.0", "-DwarningAsError=true", path],
                             env=dict(os.environ, LEAN_PATH=str(WORK)), text=True, stdout=subprocess.PIPE)
    if mutation:
        require(checked.returncode != 0 and "error:" in checked.stdout and "sorryAx" in checked.stdout,
                f"Expected a failed proof for {mutation}: {checked.stdout}")
        print("Rejected weakened predicate", mutation)
        return
    print(checked.stdout)
    checked.check_returncode()
    audit_axioms(checked.stdout, {"cursorPredicate", "paymentPredicate", "deletionPredicate"})


if __name__ == "__main__":
    prove(owner, payment, delete)
    for i, name in enumerate(("owner", "payment", "delete")):
        statements = [owner, payment, delete]
        statements[i] = statements[i].replace(" AND ", " OR ", 1)
        prove(*statements, mutation=name)
