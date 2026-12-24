"""Recognize exactly the two supported projection subqueries by PostgreSQL AST."""
from pathlib import Path
from pglast import parse_sql
from pglast.stream import RawStream

market = Path(__file__).resolve().parents[2] / "services/catalyst/shop/src/market"


def statement(sql):
    (one,) = parse_sql(sql)
    return one.stmt


def recognize(actual, supported):
    if actual != statement(supported):
        raise ValueError(f"Unsupported projection: {RawStream()(actual)}")
    return RawStream()(actual)


fold = (market / "nft_index.rs").read_text().split('const FOLD_NFT_SQL: &str = "', 1)[1].split('";', 1)[0]
insert = statement(fold)
latest, = [cte.ctequery for cte in insert.withClause.ctes if cte.ctename == 'latest_transfer']
owner = insert.selectStmt.targetList[3].val
if owner != statement("SELECT NULLIF(lt.to_address,$4)").targetList[0].val:
    raise ValueError("Unsupported burn projection")
transfer = recognize(latest, """
    SELECT DISTINCT ON (e.contract_address,e.token_id)
      e.contract_address,e.token_id,e.to_address,e.block_number,e.log_index,e.block_time
    FROM shop.nft_event e JOIN touched t
      ON (t.contract_address,t.token_id)=(e.contract_address,e.token_id)
    WHERE e.network=$1 AND e.kind='transfer'
    ORDER BY e.contract_address,e.token_id,e.block_number DESC,e.log_index DESC
""")
rollups = (market / "sale_fold/rollups.sql").read_text()
items = rollups.split("write_items AS (", 1)[1].split("), first_purchases AS (", 1)[0]
item = recognize(statement(items), """
    INSERT INTO shop.sale_item_day AS d (network,day,currency,contract_address,item_id,sales,volume)
    SELECT $1,day,currency,contract_address,item_id,count(*),sum(price)
    FROM priced WHERE item_id IS NOT NULL GROUP BY day,currency,contract_address,item_id
""")
for original, changed in [(transfer, transfer.replace("log_index DESC", "log_index ASC")),
                          (item, item.replace("count(*)", "count(price)")),
                          (item, item.replace("IS NOT NULL", "IS NULL"))]:
    if statement(original) == statement(changed):
        raise ValueError("Ineffective SQL mutation")
    try:
        recognize(statement(changed), original)
    except ValueError:
        continue
    raise ValueError("Unsupported SQL accepted")

# Cross-check CTE boundaries with actual PostgreSQL, including shuffled rows,
# a same-block burn, different networks, a NULL key and NULL amounts.
checks = f"""
CREATE TABLE shop.nft_event(network text, contract_address text, token_id int,
    to_address text, block_number bigint, log_index int, block_time int, kind text);
CREATE TEMP TABLE touched(contract_address text, token_id int);
INSERT INTO touched VALUES ('c',1),('c',2);
INSERT INTO shop.nft_event VALUES
 ('matic','c',1,'zero',10,2,101,'transfer'),('matic','c',1,'alice',10,1,101,'transfer'),
 ('matic','c',2,'bob',9,1,90,'transfer'),('ethereum','c',2,'x',11,1,110,'transfer'),
 ('matic','c',3,'x',11,3,110,'transfer'),('matic','c',2,'x',12,1,120,'issue_v1');
PREPARE owners(text,text,text,text) AS WITH latest_transfer AS ({transfer})
 SELECT token_id, {RawStream()(owner)} FROM latest_transfer lt ORDER BY token_id;
EXECUTE owners('matic',NULL,NULL,'zero');
CREATE TEMP TABLE priced(day int,currency text,contract_address text,item_id int,price numeric);
CREATE TABLE shop.sale_item_day(network text,day int,currency text,contract_address text,
 item_id int,sales bigint,volume numeric);
INSERT INTO priced VALUES (1,'a','c',7,3),(1,'a','c',7,NULL),(1,'a','c',7,4),
 (1,'a','c',NULL,99),(1,'b','c',7,9),(2,'a','c',7,NULL),(1,'a','d',7,2);
PREPARE items(text) AS {item};
EXECUTE items('matic');
SELECT day,currency,contract_address,item_id,sales,volume FROM shop.sale_item_day
 ORDER BY day,currency,contract_address,item_id;
"""
expected = ["1|", "2|bob", "1|a|c|7|3|7", "1|a|d|7|1|2", "1|b|c|7|1|9", "2|a|c|7|1|"]
