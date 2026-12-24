"""Compare the Collections pending-height query with the Lean rotation."""
import os
import re
import subprocess

from transactions import database, execute
from verify import HERE, MARKET, ROOT, WORK, require


def pages(url):
    source = (MARKET / "collections_index.rs").read_text()
    query, = re.findall(r'"(WITH suffix AS \(.*?page ORDER BY part, height)"', source, re.S)
    schema = (ROOT / "schemas/30_shop.sql").read_text()
    height, = re.findall(r"CREATE FUNCTION shop\.collection_hint_proof_height\(.*?\n\$\$;", schema, re.S)
    sql = f"""
        CREATE SCHEMA shop;
        {height}
        CREATE TABLE shop.collection_hint(network text, finalized boolean, verified boolean,
                                          read_hash text, read_block bigint);
        INSERT INTO shop.collection_hint
          SELECT 'matic',true,false,'h',n/2 FROM generate_series(0,17) n;
        INSERT INTO shop.collection_hint VALUES
          ('matic',true,false,NULL,10),('matic',true,false,'h',NULL),
          ('ethereum',true,false,'h',11),('matic',false,false,'h',12),('matic',true,true,'h',13);
        PREPARE page(text,bigint,bigint,bigint) AS
          SELECT '[' || coalesce(string_agg(height::text, ','), '') || ']' FROM ({query}) q;
    """
    cases = subprocess.check_output(
        ["lean", "+leanprover/lean4:v4.36.0", "-DwarningAsError=true", "--run", "PageCases.lean"],
        cwd=HERE, env=dict(os.environ, LEAN_PATH=str(WORK)), text=True).splitlines()
    expected = {}
    for case in cases:
        walked, through, limit, rows = case.split()
        key = tuple(map(int, (walked, through, limit)))
        expected[key] = rows
    require(len(expected) == len(cases) == 100, "Incomplete Collections rotation cases")
    for walked, through, limit in expected:
        sql += f"EXECUTE page('matic',{walked},{through},{limit});\n"
    execute(url, sql, "\n".join(expected.values()))


def checkpoints(url):
    """Compare the actual upsert and its RETURNING count with Idle.reference and skip."""
    source = (MARKET / "collections_index.rs").read_text()
    upsert, = re.findall(r'"(INSERT INTO shop\.collection_walk \(network, epoch, checked_through\) VALUES .*?)"',
                         source, re.S)
    # Rust drops the newline and the indentation after a continued line.
    upsert = re.sub(r"\\\s+", "", upsert)
    schema = (ROOT / "schemas/30_shop.sql").read_text()
    table, = re.findall(r"CREATE TABLE shop\.collection_walk \(.*?\n\);", schema, re.S)
    sql = f"{table}\nPREPARE apply(text,bigint,bigint) AS WITH changed AS ({upsert} RETURNING 1) SELECT count(*) FROM changed;\n"
    cases = subprocess.check_output(
        ["lean", "+leanprover/lean4:v4.36.0", "-DwarningAsError=true", "--run", "IdleCases.lean"],
        cwd=HERE, env=dict(os.environ, LEAN_PATH=str(WORK)), text=True).splitlines()
    outputs = []
    seen = set()
    for case in cases:
        epoch, prior, undone, pivot, count, new_epoch, new_pivot = case.split()
        seen.add((epoch, prior, undone, pivot))
        sql += "DELETE FROM shop.collection_walk;\n"
        if epoch != "NULL":
            sql += f"INSERT INTO shop.collection_walk VALUES ('matic',{epoch},{prior});\n"
        sql += f"EXECUTE apply('matic',{int(int(undone) > 0)},{pivot});\n"
        sql += "SELECT epoch,coalesce(checked_through::text,'NULL') FROM shop.collection_walk;\n"
        outputs.extend([count, f"{new_epoch}|{new_pivot}"])
    require(len(seen) == len(cases) == 36, "Incomplete checkpoint cases")
    execute(url, sql, "\n".join(outputs))


if __name__ == "__main__":
    with database() as url:
        pages(url)
        checkpoints(url)
        print("100 Collections pages and 36 checkpoint cases matched Lean")
