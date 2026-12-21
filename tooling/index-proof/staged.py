"""Translate the supported staged sales predicate and check guard placement."""
import re
from guards import SERVICE

MARKET = SERVICE / 'shop/src/market'
FOLD = MARKET / 'sale_fold'
RUNTIME = SERVICE / 'chain-index/src/runtime'


def sequence(source, *parts):
    remaining = ' '.join(source.split())
    for part in parts:
        _, found, remaining = remaining.partition(' '.join(part.split()))
        if not found:
            raise ValueError(f"Review missing or reordered guard: {part}")


def history(source):
    condition, = re.findall(r'ensure!\(\s*([^;]*?),\s*"sales history changed during fold"\s*\)', source)
    atoms = {
        'start.epochs() == end.epochs()': 'epochs',
        'start.revisions() == end.revisions()': 'revisions',
        'start.late_collections == end.late_collections': 'late',
        'start.collection_changes == end.collection_changes': 'collections',
        'to <= end.common': 'covered',
    }
    terms = [atoms[' '.join(part.split())] for part in condition.split('&&')]
    return 'def stagedHistory (epochs revisions late collections covered : Bool) := ' + ' && '.join(terms) + '\n'


def lean():
    fold = (FOLD / 'mod.rs').read_text().split('async fn run_pass(', 1)[1].split('\n}', 1)[0]
    sequence(fold, 'prepare(pool, rpc, net, retry_budget).await?', 'sqlx::Connection::begin',
             'ORDER BY indexer FOR UPDATE', 'changes(&mut tx, net).await? == pending',
             'sales history changed during fold', 'marker(&mut tx, net).await? == previous',
             '(a.epoch, a.revision) == (b.epoch, b.revision) && a.required_from == b.required_from && a.required_to == b.required_to',
             'store factory history changed during fold', 'INSERT INTO shop.sale_publication',
             'ctx.check_fence(&mut tx).await?; check()?; ensure!( !renew || observation.fresh(net, to_block),',
             'tx.commit().await?')
    if fold.count('tx.commit()') != 1:
        raise ValueError('Review sales commit paths')
    sequence((FOLD / 'settlements.rs').read_text(), 'ensure!(executions == expected,',
             'evidence.remove(&position)', 'ensure!(slice.len() == splits.len(),',
             'for (p, split) in slice.iter().zip(splits)', 'save(conn, net, p, split).await?')
    sequence((FOLD / 'creators.rs').read_text(),
             'AND a.seller IS NULL AND a.contract_address=$6',
             '(l.block_number,l.bought_log,l.ordinal,l.contract_address,l.issue_log)=($2,$3,$4,$6,$7)',
             'ensure!(updated.rows_affected() == 1,')
    sequence((RUNTIME / 'walker.rs').read_text(), 'check_coverage(from, to, window.reached, &window.logs)?',
             'before.same_block(&after.value)', 'header.number == window.reached',
             'check_end_evidence(&window.logs, &times.value, &header)?', 'Ok(VerifiedWindow',
             'hash.eq_ignore_ascii_case(&header.hash)', 'hex_to_i64(timestamp) == Some(header.timestamp)',
             '*time == header.timestamp')
    sequence((SERVICE / 'jobs/src/lib.rs').read_text(), "impl Drop for LockChange",
             'if !self.finished { self.slot.take(); self.leases.lose_all(',
             'let mut change = LockChange', 'self.acquire_on_session(change.slot, name).await;',
             'change.finished = true;', 'async fn release_on_session(', 'if !self.forget(name, acquisition)',
             'let mut change = LockChange', 'pg_advisory_unlock', 'change.finished = true;')
    translated = history(fold)
    for term in ("start.epochs() == end.epochs()", "start.revisions() == end.revisions()",
                 "start.late_collections == end.late_collections",
                 "start.collection_changes == end.collection_changes", "to <= end.common"):
        if fold.count(term) != 1:
            raise ValueError("Review sales guard " + term)
    return translated
