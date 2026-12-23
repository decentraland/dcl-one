"""Run extracted statements in two PostgreSQL sessions in a new disposable database."""
from contextlib import contextmanager
import os
import subprocess
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

from verify import require
from write_bridge import cursor, lease, migration, payment, payout, delete


@contextmanager
def database():
    base = os.environ["CATALYST_TEST_DATABASE_URL"]
    url = urlsplit(base)
    require(url.scheme in ("postgresql", "postgres") and "dbname=" not in url.query,
            "Supply a PostgreSQL URL with database in the path")
    name = "proof_" + uuid4().hex
    subprocess.run(["createdb", "--maintenance-db", base, name], check=True)
    try:
        yield urlunsplit(url._replace(path="/" + name))
    finally:
        subprocess.run(["dropdb", "--maintenance-db", base, name], check=True)


def command(url):
    return ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", url]


def execute(url, sql, expected="", blocked=False):
    result = subprocess.run(command(url), input=sql, capture_output=True, text=True, timeout=20)
    if blocked:
        require(result.returncode != 0 and "55P03" in result.stderr, "Expected a conflicting row lock")
    else:
        require(result.returncode == 0 and result.stdout.strip() == expected,
                f"Expected {expected!r}, got {result.stdout!r} {result.stderr}")


@contextmanager
def held(url, sql, expected):
    # The marker is emitted only after PostgreSQL has executed the lock/read.
    with subprocess.Popen(command(url), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
        try:
            print("BEGIN; SET LOCAL idle_in_transaction_session_timeout='30s';", sql,
                  "\n\\echo acquired", file=proc.stdin, flush=True)
            require(proc.stdout.readline().strip() == expected and proc.stdout.readline().strip() == "acquired",
                    "Missing transaction witness")
            yield proc
        finally:
            proc.communicate("ROLLBACK;\n", timeout=10)


def run(url):
    execute(url, """
        CREATE SCHEMA shop;
        CREATE SCHEMA ops;
        CREATE TABLE ops.job_lease_fence(namespace text, name text, generation bigint, PRIMARY KEY(namespace,name));
        INSERT INTO ops.job_lease_fence VALUES ('shop','nft',7);
        CREATE TABLE shop.chain_cursor(indexer text, network text, owner_generation bigint, chain_id bigint,
            quarantine_reason text, last_block bigint, PRIMARY KEY(indexer,network));
        INSERT INTO shop.chain_cursor VALUES ('nft','matic',7,137,NULL,20),('nft','ethereum',8,1,'held',12);
        CREATE TABLE shop.nft_event(network text,block_number bigint,contract_address text,token_id numeric);
        INSERT INTO shop.nft_event VALUES ('matic',9,'a',1),('matic',10,'b',2),('ethereum',11,'c',3);
        CREATE TABLE shop.sale_payment(network text,block_number bigint,log_index int,ordinal int,
            currency text,gross numeric(78,0),settled boolean DEFAULT false,payer text,beneficiary text,
            PRIMARY KEY(network,block_number,log_index,ordinal));
        INSERT INTO shop.sale_payment VALUES ('matic',1,12,0,'mana',503,false,NULL,NULL);
        CREATE TABLE shop.sale_payout(network text,block_number bigint,log_index int,payment_ordinal int,
            ordinal int,role text,recipient text,amount numeric(78,0));
    """)
    view = "SELECT * FROM shop.chain_cursor ORDER BY network;"
    before = "nft|ethereum|8|1|held|12|\nnft|matic|7|137||20|"
    execute(url, migration + "\n" + view, before)
    execute(url, "UPDATE shop.chain_cursor SET diverged_at='2026-01-01' WHERE network='matic';\n"
            + migration + "\n" + view, before + "2026-01-01 00:00:00")
    timeout = "SET lock_timeout='250ms';"
    for query, witness, takeover in [
        (f"PREPARE job AS {lease}; EXECUTE job('shop','nft');", "7",
         "UPDATE ops.job_lease_fence SET generation=8 WHERE namespace='shop' AND name='nft';"),
        (f"PREPARE owner AS {cursor}; EXECUTE owner('nft','matic',7,137);", "t|7|137||20",
         "UPDATE shop.chain_cursor SET owner_generation=8 WHERE network='matic';")
    ]:
        with held(url, query, witness):
            execute(url, timeout + takeover, blocked=True)
        execute(url, timeout + takeover)
    execute(url, f"""PREPARE owner AS {cursor};
        EXECUTE owner('nft','matic',7,137);
        EXECUTE owner('nft','matic',8,137);
        EXECUTE owner('nft','matic',8,1);
        EXECUTE owner('nft','ethereum',8,1);
        UPDATE shop.chain_cursor SET chain_id=NULL WHERE network='matic';
        EXECUTE owner('nft','matic',8,137);""",
            "f|8|137||20\nt|8|137||20\nf|8|137||20\nf|8|1|held|12\nf|8|||20")
    # A snapshot taken before the commit must not see half of a payment.
    read = "SELECT settled, (SELECT coalesce(sum(amount),0) FROM shop.sale_payout) FROM shop.sale_payment;"
    write = f"""PREPARE pay AS {payment}; PREPARE leg AS {payout};
        EXECUTE pay('matic',1,12,0,'buyer','seller','mana','503');
        EXECUTE leg('matic',1,12,0,0,'seller','seller','500');
        EXECUTE leg('matic',1,12,0,1,'retained','buyer','3');"""
    execute(url, "BEGIN;" + write + read + "ROLLBACK;" + read, "t|503\nf|0")
    with held(url, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ;" + read, "f|0") as reader:
        execute(url, "BEGIN;" + write + "COMMIT;")
        print(read, file=reader.stdin, flush=True)
        require(reader.stdout.readline().strip() == "f|0", "Torn snapshot")
    execute(url, read, "t|503")
    execute(url, f"""PREPARE rewind AS {delete}; EXECUTE rewind('matic',9);
        INSERT INTO shop.nft_event VALUES ('matic',10,'replacement',4);
        SELECT * FROM shop.nft_event ORDER BY network,block_number;""",
            "b|2\nethereum|11|c|3\nmatic|9|a|1\nmatic|10|replacement|4")
    print("Migration, takeover locks, fencing, transactional payouts, snapshot and rewind passed")


if __name__ == "__main__":
    with database() as url:
        run(url)
