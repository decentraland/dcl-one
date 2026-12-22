"""Translate the supported staged sales predicate and check guard placement."""
import re
from guards import SERVICE, uncommented

MARKET = SERVICE / 'shop/src/market'
FOLD = MARKET / 'sale_fold'
RUNTIME = SERVICE / 'chain-index/src/runtime'


def rust(path):
    return uncommented(path.read_text())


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
    fold = rust(FOLD / 'mod.rs').split('async fn run_pass(', 1)[1].split('\n}', 1)[0]
    sequence(fold, 'prepare(pool, rpc, net, retry_budget).await?', 'sqlx::Connection::begin',
             'ORDER BY indexer FOR UPDATE', 'changes(&mut tx, net).await? == pending',
             'sales history changed during fold', 'marker(&mut tx, net).await? == previous',
             '(a.epoch, a.revision) == (b.epoch, b.revision) && a.required_from == b.required_from && a.required_to == b.required_to',
             'store factory history changed during fold', 'INSERT INTO shop.sale_publication',
             'ctx.check_fence(&mut tx).await?; check()?; ensure!( !renew || observation.fresh(net, to_block),',
             'tx.commit().await?')
    if fold.count('tx.commit()') != 1:
        raise ValueError('Review sales commit paths')
    sequence(rust(FOLD / 'settlements.rs'), 'ensure!(executions == expected,',
             'evidence.remove(&position)', 'ensure!(slice.len() == splits.len(),',
             'for (p, split) in slice.iter().zip(splits)', 'save(conn, net, p, split).await?')
    sequence(rust(FOLD / 'creators.rs'),
             'AND a.seller IS NULL AND a.contract_address=$6',
             '(l.block_number,l.bought_log,l.ordinal,l.contract_address,l.issue_log)=($2,$3,$4,$6,$7)',
             'ensure!(updated.rows_affected() == 1,')
    sequence(rust(RUNTIME / 'walker.rs'), 'check_coverage(from, to, window.reached, &window.logs)?',
             'before.same_block(&after.value)', 'header.number == window.reached',
             'check_end_evidence(&window.logs, &times.value, &header)?', 'Ok(VerifiedWindow',
             'hash.eq_ignore_ascii_case(&header.hash)', 'hex_to_i64(timestamp) == Some(header.timestamp)',
             '*time == header.timestamp')
    sequence(rust(SERVICE / 'jobs/src/lib.rs'), "impl Drop for LockChange",
             'if !self.finished { self.slot.take(); self.leases.lose_all(',
             'pub async fn try_acquire(', 'self.try_acquire_with_rollout(name, None)',
             'let mut change = LockChange', 'self.acquire_on_session(change.slot, name, rollout).await;',
             'change.finished = true;', 'if rollout.defer(generation) => { self.unlock(slot, name).await?;',
             'return Ok(LeaseAttempt::Deferred(generation));', 'self.bounded(self.claim(conn, name)).await',
             'async fn release_on_session(', 'if !self.forget(name, acquisition)',
             'let mut change = LockChange', 'self.unlock(change.slot, name).await;', 'change.finished = true;',
             'async fn unlock(', 'pg_advisory_unlock', 'if let Err(err) = unlocked',
             '*slot = None; self.lose_all("the lease connection failed while releasing"); return Err(err);')
    verified_reads()
    translated = history(fold)
    for term in ("start.epochs() == end.epochs()", "start.revisions() == end.revisions()",
                 "start.late_collections == end.late_collections",
                 "start.collection_changes == end.collection_changes", "to <= end.common"):
        if fold.count(term) != 1:
            raise ValueError("Review sales guard " + term)
    return translated


def verified_reads():
    collection = rust(MARKET / 'collections_index.rs')
    sequence(collection, 'async fn pending_heights(', 'max_heights.saturating_add(1)',
             'WITH suffix AS (', 'WHERE network = $1 AND finalized IS TRUE AND verified IS FALSE',
             '> GREATEST($2::bigint, $3::bigint)::numeric ORDER BY height LIMIT $4',
             'wrap AS (', 'WHERE network = $1 AND finalized IS TRUE AND verified IS FALSE',
             '> $2::bigint::numeric', '<= $3::bigint::numeric',
             'LIMIT ($4 - (SELECT count(*) FROM suffix))', 'page ORDER BY part, height',
             '.bind(walked.unwrap_or(-1).max(-1)) .bind(through.unwrap_or(-1)) .bind(limit)',
             'let pending = turn.len(); turn.truncate(max_heights);',
             'turn.truncate(ask.iter().take_while(|n| hashes.contains_key(*n)).count());',
             'let next_through = (pending > turn.len()) .then(|| turn.last().copied()) .flatten();')
    sequence(rust(RUNTIME / 'walker.rs'), 'let prefix = async {', 'window_times(',
             'let predecessor = async {', 'read.value.number == number',
             'tokio::try_join!(biased; prefix, predecessor)?;', 'let after = source.header(to).await?;',
             'before.same_block(&after.value)', 'check_end_evidence(')
    sequence(rust(RUNTIME.parent / 'logs/timestamps.rs'),
             'conflicting log hashes', 'let hash = self.hashes.get(&n)?;',
             '(n, hash.to_ascii_lowercase())', 'Some(Arc::new((url.to_owned(), blocks)))',
             'headers.len() != heights.len()', 'h.number != *n', '!h.hash.eq_ignore_ascii_case(hash)',
             'pins.checked(heights, request.await?)', 'pins.key(url, heights)', 'active.get(&key)',
             'sender.subscribe()', 'active.insert(key.clone()', 'return Ok((headers, 0));',
             'let (headers, sends) = request.await?;', '.get(&leader.key)', 'sender.send(headers.clone())')
