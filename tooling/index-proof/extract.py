"""Compile the scan bounds and their network constants verbatim from the Shop walker."""
from pathlib import Path
import guards

here = Path(__file__).resolve().parent
root = here.parents[1]
source = (root / "services/catalyst/shop/src/market/chain_walk.rs").read_text()
out = root / ".agent-work/index-proof/Bounds.rs"


def item(header, indent=""):
    if source.count(header) != 1:
        raise ValueError(header)
    start = source.index(header)
    return source[start:source.index("\n" + indent + "}", start) + len(indent) + 2]


out.parent.mkdir(exist_ok=True, parents=True)
out.write_text("\n".join([
    "#[derive(Clone,Copy)]",
    item("pub enum ChainNet {"),
    "impl ChainNet {",
    item("const fn block_intervals(", "    "),
    item("pub const fn min_block_ms(", "    "),
    item("pub const fn max_block_ms(", "    "),
    "}",
    item("pub fn block_at_or_before("),
    item("pub fn time_at_most("),
    (here / "Bounds.rs").read_text(),
]))

source = (root / "services/catalyst/chain-index/src/runtime/scan.rs").read_text()
predicate, _ = guards.guards()
out.with_name("Runtime.rs").write_text("\n".join([
    "#[derive(Clone,Copy)]",
    item("pub struct Budget {"),
    item("impl Budget {"),
    "struct Fence { generation: i64 }",
    "impl Fence { fn accepts(&self, current: Option<i64>) -> bool {",
    predicate,
    "} }",
    (here / "Runtime.rs").read_text(),
]))
