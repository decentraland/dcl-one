"""Exercise extracted cursor writes and ledger reversals on production table DDL."""
import re

from cursor_bridge import advance, rewind, clear, hide, touch, prune, checkpoint, record, publish, reuse, sale
from transactions import database, execute, held
from verify import ROOT
from write_bridge import payment, payout, statement


def schema():
    source = (ROOT / "schemas/30_shop.sql").read_text()
    tables = ["chain_cursor", "chain_checkpoint", "projection_write", "sale_execution", "sale_payment", "sale_payout"]
    yield "CREATE SCHEMA shop;"
    for table in tables:
        ddl, = re.findall(r"CREATE TABLE shop\." + table + r" \(.*?\n\);", source, re.S)
        if table in ("sale_payment", "sale_payout"):
            parent, key = (("sale_execution", "network,block_number,log_index") if table == "sale_payment"
                           else ("sale_payment", "network,block_number,log_index,payment_ordinal"))
            expected = statement(f"CREATE TABLE shop.{table} (FOREIGN KEY ({key}) "
                                 f"REFERENCES shop.{parent} ON DELETE CASCADE)")
            if expected.tableElts[0] not in statement(ddl).tableElts:
                raise AssertionError(f"Review {table} cascade")
        yield ddl


def rolling(url):
    """Run production triggers with just the referenced order/rebuild columns."""
    source = (ROOT / "schemas/30_shop.sql").read_text()
    functions = ["note_projection_write", "acknowledge_projection_writes",
                 "keep_legacy_order_pending", "record_nft_order_publication"]
    triggers = ["nft_order_written_insert", "legacy_order_written_insert",
                "chain_cursor_publication", "legacy_order_publication_gate",
                "chain_cursor_nft_order_publication"]
    ddl = """
        CREATE TABLE shop.nft_order(network text);
        CREATE TABLE shop.legacy_order(network text);
        CREATE TABLE shop.legacy_order_rebuild(network text, applying boolean, phase text);
        INSERT INTO shop.chain_cursor(indexer,network,start_block,last_block,full_history,chain_id)
        VALUES ('nft','matic',1,9,true,137),('nft','ethereum',1,9,true,1);
    """
    for name in functions:
        body, = re.findall(r"CREATE FUNCTION shop\." + name + r"\(\).*?\n\$\$;", source, re.S)
        ddl += "\n" + body
    for name in triggers:
        body, = re.findall(r"CREATE TRIGGER " + name + r"\s+[^;]+;", source)
        ddl += "\n" + body
    execute(url, ddl)
    read = """SELECT network,projection,pending,written_through FROM shop.projection_write
              ORDER BY network,projection;"""
    publish = """UPDATE shop.chain_cursor SET folded_block=8, folded_at='2026-01-01'
                 WHERE network='matic';"""
    execute(url, read)
    execute(url, publish + read, "matic|nft_order|f|8")
    execute(url, """
        INSERT INTO shop.legacy_order_rebuild VALUES ('matic',true,'applying');
        INSERT INTO shop.legacy_order VALUES ('matic');
        INSERT INTO shop.nft_order VALUES ('matic'),('ethereum');
    """ + publish + read, "ethereum|nft_order|t|9\nmatic|legacy_order|t|9\nmatic|nft_order|t|9")
    # Older publisher renews at the same height. Only the rebuild stays pending.
    renew = publish.replace('01-01', '01-02')
    execute(url, renew + read, "ethereum|nft_order|t|9\nmatic|legacy_order|t|9\nmatic|nft_order|f|9")
    execute(url, "UPDATE shop.legacy_order_rebuild SET phase='cleanup';" +
            publish.replace('01-01', '01-03') + read,
            "ethereum|nft_order|t|9\nmatic|legacy_order|f|9\nmatic|nft_order|f|9")


def progress(url):
    h = "0x" + "ab" * 32
    other = "0x" + "cd" * 32
    execute(url, """
        INSERT INTO shop.chain_cursor(indexer,network,start_block,last_block,full_history,chain_id,owner_generation)
        VALUES ('nft','matic',1,0,true,137,7),('nft','ethereum',1,0,true,1,7);
        INSERT INTO shop.projection_write VALUES ('nft','matic','nft_order',false,1);
    """)
    move = f"""PREPARE step AS {advance};
        EXECUTE step('nft','matic',0,NULL,1,'{h}',100,true,3);"""
    read = """SELECT last_block,sale_verified_through,fold_through,folded_block,diverged_at IS NOT NULL,
                     reorg_rewinds FROM shop.chain_cursor WHERE network='matic';"""
    execute(url, "BEGIN;" + move + read + "ROLLBACK;" + read, "1|1|||f|0\n0||||f|0")
    execute(url, move + f"""
        EXECUTE step('nft','matic',0,NULL,2,'{other}',200,true,3);
        EXECUTE step('nft','matic',1,NULL,2,'{other}',200,true,3);
        EXECUTE step('nft','matic',1,'{h}',1,'{other}',200,true,3);
        PREPARE point AS {checkpoint};
        EXECUTE point('nft','matic',0,1,'{h}',100,63);
        PREPARE started AS {touch};
        EXECUTE started('nft','matic',1,'{h}',60);
        PREPARE covered AS {record};
        EXECUTE covered('nft','matic',6,137,1);
        EXECUTE covered('nft','matic',7,1,1);
        PREPARE publish AS {publish};
        EXECUTE publish('nft','matic',7,137,1);
        {read}
        EXECUTE covered('nft','matic',7,137,1);
        EXECUTE publish('nft','matic',6,137,1);
        {read}
        EXECUTE publish('nft','matic',7,137,1);
        {read}
        PREPARE reuse AS {reuse};
        EXECUTE reuse('nft','matic',7,137,1,60);
        EXECUTE reuse('nft','matic',6,137,1,60);
        UPDATE shop.projection_write SET pending=true;
        EXECUTE reuse('nft','matic',7,137,1,60);
        PREPARE withdraw AS {hide};
        PREPARE restore AS {clear};
        EXECUTE withdraw('nft','matic',1,'{other}');
        {read}
        EXECUTE withdraw('nft','matic',1,'{h}');
        EXECUTE restore('nft','matic',1,'{other}');
        {read}
        EXECUTE restore('nft','matic',1,'{h}');
        {read}
        """, "1|1|||f|0\n1|1|1||f|0\n1|1|1|1|f|0\nt|f\nf|f\nf|t\n1|1|1|1|f|0\n1|1|1||t|0\n1|1|1||f|0")
    # Start with redundant and future checkpoints, including an old point
    # exactly at the incoming height. The upsert and deletion must be disjoint.
    execute(url, f"""
        INSERT INTO shop.chain_checkpoint SELECT 'nft','ethereum',n,'{other}',n
            FROM generate_series(1,80) n;
        PREPARE point AS {checkpoint};
        EXECUTE point('nft','ethereum',70,71,'{h}',200,63);
        SELECT count(*),min(block_number),max(block_number),count(*) FILTER (WHERE block_hash='{h}')
            FROM shop.chain_checkpoint WHERE network='ethereum';
        DELETE FROM shop.chain_checkpoint WHERE network='ethereum';
        """, "64|8|71|1")
    undo = f"""PREPARE undo AS {rewind};
        EXECUTE undo('nft','matic',1,'{other}',0,NULL,NULL);
        EXECUTE undo('nft','matic',1,'{h}',2,NULL,NULL);
        {read}
        EXECUTE undo('nft','matic',1,'{h}',0,NULL,NULL);
        PREPARE trim AS {prune};
        EXECUTE trim('nft','matic',0);
        SELECT count(*) FROM shop.chain_checkpoint;
        {read}"""
    execute(url, "BEGIN;" + undo + "COMMIT;", "1|1|1||f|0\n0\n0|0|||f|1")


def cascade(url):
    # A replacement may reuse all positions. Every currency under the
    # deleted execution must disappear, preserving the other network.
    execute(url, f"""
        INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time)
        SELECT net,h,0,'0x'||repeat('1',64),'market','order',86401
        FROM (VALUES ('matic',9),('matic',10),('ethereum',10)) AS v(net,h);
        INSERT INTO shop.sale_payment(network,block_number,log_index,ordinal,currency,gross)
        SELECT network,block_number,0,0,'mana',503 FROM shop.sale_execution;
        PREPARE settle AS {payment};
        PREPARE leg AS {payout};
        EXECUTE settle('matic',10,0,0,'payer','seller','mana','503');
        EXECUTE leg('matic',10,0,0,0,'seller','seller','450');
        EXECUTE leg('matic',10,0,0,1,'royalty','creator','50');
        EXECUTE leg('matic',10,0,0,2,'retained','payer','3');
        EXECUTE settle('matic',9,0,0,'payer','seller','mana','503');
        EXECUTE settle('ethereum',10,0,0,'payer','seller','mana','503');
        EXECUTE leg('matic',9,0,0,0,'seller','seller','503');
        EXECUTE leg('ethereum',10,0,0,0,'seller','seller','503');
        INSERT INTO shop.sale_payment(network,block_number,log_index,ordinal,currency,gross,settled)
        VALUES ('matic',10,0,1,'eth',42,true);
        EXECUTE leg('matic',10,0,1,0,'seller','seller','42');
    """)
    read = """SELECT network,currency,sum(amount) FROM shop.sale_payout l JOIN shop.sale_payment p
        USING (network,block_number,log_index) WHERE p.ordinal=l.payment_ordinal
        GROUP BY network,currency ORDER BY network,currency;"""
    before = "ethereum|mana|503\nmatic|eth|42\nmatic|mana|1006"
    after = "ethereum|mana|503\nmatic|mana|503"
    remove = f"PREPARE retract AS {sale}; EXECUTE retract('matic',9);"
    execute(url, "BEGIN;" + remove + read + "ROLLBACK;" + read, "86400\n" + after + "\n" + before)
    with held(url, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; SELECT sum(amount) FROM shop.sale_payout;",
              "1551") as reader:
        execute(url, remove + "EXECUTE retract('matic',9);" + read, "86400\n" + after)
        print("SELECT sum(amount) FROM shop.sale_payout;", file=reader.stdin, flush=True)
        if reader.stdout.readline().strip() != "1551":
            raise AssertionError("cascade changed pinned snapshot")
    execute(url, """SELECT (SELECT count(*) FROM shop.sale_execution),
        (SELECT count(*) FROM shop.sale_payment),(SELECT count(*) FROM shop.sale_payout);""", "2|2|2")
    execute(url, f"""
        BEGIN;
        INSERT INTO shop.sale_execution(network,block_number,log_index,tx_hash,venue,kind,block_time)
            VALUES ('matic',10,0,'0x'||repeat('2',64),'market','order',172800);
        INSERT INTO shop.sale_payment(network,block_number,log_index,ordinal,currency,gross)
            VALUES ('matic',10,0,0,'mana',7);
        PREPARE settle AS {payment};
        PREPARE leg AS {payout};
        EXECUTE settle('matic',10,0,0,'newBuyer','newSeller','mana','7');
        EXECUTE leg('matic',10,0,0,0,'seller','newSeller','7');
        COMMIT;
        {read}
        """, "ethereum|mana|503\nmatic|mana|510")


if __name__ == "__main__":
    with database() as url:
        execute(url, "\n".join(schema()))
        rolling(url)
        print("Rolling publication triggers passed")
    with database() as url:
        execute(url, "\n".join(schema()))
        progress(url)
        cascade(url)
        print("Cursor progress, checkpoint, publication, divergence and cascading sale reversal passed")
