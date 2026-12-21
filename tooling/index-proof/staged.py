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
    scheduling()
    progress()
    return translated + generation(fold)


def generation(fold):
    expr, = re.findall(r'let replace_generation = ([^;]+);', fold)
    names = {
        'same_history': 'same', 'appended': 'appendOnly',
        'upgrading_prices': 'prices', 'upgrading_sellers': 'sellers',
        'corrected_creators': 'creators', 'corrected_payments': 'payments',
        'corrected_buyers': 'buyers', 'previously_published.is_none()': 'absent',
        'published_at.is_some()': 'visible',
    }
    for rust, model in names.items():
        expr = expr.replace(rust, model)
    expr = ' '.join(expr.split())
    if set(re.findall(r'\w+', expr)) != set(names.values()) or not re.fullmatch(r'[a-zA-Z !&|()]+', expr):
        raise ValueError('Unsupported generation guard')
    sequence(fold, 'generation=CASE WHEN $9 THEN EXCLUDED.generation ELSE sale_publication.generation END,',
             'last_sale_generation=CASE WHEN $9 THEN EXCLUDED.generation ELSE sale_publication.generation END',
             '.bind(published_at).bind(replace_generation).bind(last_sale_through)', '.bind(Uuid::new_v4())',
             'INSERT INTO shop.sale_exclusion_coverage',
             'SELECT network,block_number,generation FROM shop.sale_publication WHERE network=$1')
    return f"def rotate ({' '.join(names.values())} : Bool) := {expr}\n"


def scheduling():
    sequence((RUNTIME / 'schedule.rs').read_text(), 'pub fn lose_lease(', 'self.forget_checkpoint();',
             'self.next = Next::Shareable;', 'self.acquisition.take()', 'pub fn can_join(',
             'self.phase == Phase::Idle && (self.due <= now || self.invitable) && self.shared_checkpoint() == Some(at) && self.acquisition.as_ref().is_some_and(healthy)',
             'Next::SpendingRemainder) { Next::Fallback(budget) => budget,',
             'if alone || matches!(self.next, Next::SpendingRemainder) { Next::Solo',
             'self.next = Next::Fallback(budget);')
    sequence((RUNTIME / 'scan.rs').read_text(), '!self.first_window_used || estimate.max(1) <= self.remaining',
             'self.remaining = self.remaining.saturating_sub(amount);', 'self.first_window_used |= amount > 0;')
    sequence((MARKET / 'chain_jobs.rs').read_text(), 'running.remove(&id)', 'None => return,',
             'running.remove(&err.id())', 'Done::Crashed(err.to_string())', 'None => return,',
             'Done::Grouped(ends) =>', 'for &j in &members { slots[j].phase = Phase::Idle;',
             'a shared walk panicked', 'for &j in &members { slots[j].phase = Phase::Idle;', 'tainted: true,')
    sequence((MARKET / 'chain_jobs/gate.rs').read_text(), 'if now < previous.expires {',
             'expires: now + previous.idle,', 'let limit = idle * 5;', 'let stop = start + limit;',
             'expires.min(stop)', 'biased;', 'result = &mut gate => return result,',
             'sleep_until(wake)', 'if now >= stop', 'if now >= expires')


def progress():
    sequence((MARKET / 'committee_index.rs').read_text(),
             'const IDLE_DELAY_CAP: Option<std::time::Duration> = Some(std::time::Duration::from_secs(15));')
    sequence((MARKET / 'chain_jobs.rs').read_text(),
             'let shared = matches!(done, Done::SharedMember(..));',
             'network_config.settings.idle_backoff && !shared && !alone && idle_publication(&o)',
             'slot.due = now + slot.cadence.next_delay(cfg.interval, idle);')
    sequence((RUNTIME / 'schedule.rs').read_text(),
             'let Some((head, cap)) = idle else { *self = Self::default(); return base; };',
             'if self.head.replace(head) != Some(head) { self.repeats = 0; } else { self.repeats = self.repeats.saturating_add(1); }',
             '0 | 1 => 1, 2 => 2, _ => 4,', 'base.saturating_mul(factor).min(cap.max(base))')
    sequence((RUNTIME.parent / 'observe.rs').read_text(), 'fn enqueue(',
             '.try_send((seq.fetch_add(1, Ordering::Relaxed), event))',
             '.is_err() { DROPS.handle(["queue"]).increment(1); }')
    sequence((RUNTIME.parent / 'rpc.rs').read_text(), 'crate::observe::begin(self, address, topics)',
             'if requests >= budget', 'requests += 1;', 'o.attempt(from, upper, requests)',
             'attempt.success(logs.len());', 'return Ok((logs, upper, requests));')
    sequence((RUNTIME.parent / 'logs.rs').read_text(), 'crate::observe::accepted(&self.rpc, read);')
