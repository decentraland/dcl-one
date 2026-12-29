------------------------------ MODULE Publication ------------------------------
EXTENDS Naturals, TLC
CONSTANTS Head, Faults
VARIABLES generation, held, walked, rows, published, pending, remaining, stale, snapshot, torn
writer == <<generation, held, walked, rows, published, pending, remaining, stale>>
vars == <<generation, held, walked, rows, published, pending, remaining, stale, snapshot, torn>>
Version(h, r) == [height |-> h, revision |-> r]
Init == /\ generation = 1 /\ held = 0 /\ walked = 0
        /\ rows = Version(0,0) /\ published = rows /\ pending = FALSE
        /\ remaining = Faults /\ stale = FALSE /\ snapshot = <<>> /\ torn = FALSE
\* held is one delayed worker's transaction. The current worker can make
\* progress while the former worker is paused before taking the cursor lock.
Begin == /\ held = 0 /\ held' = generation
         /\ UNCHANGED <<generation, walked, rows, published, pending, remaining, stale>>
Claim == /\ remaining > 0 /\ remaining' = remaining - 1
         /\ generation' = generation + 1
         /\ UNCHANGED <<held, walked, rows, published, pending, stale>>
Commit == /\ held # 0 /\ held = generation /\ held' = 0
          /\ stale' = (held # generation)
          /\ rows' = Version(walked, remaining) /\ pending' = TRUE
          /\ UNCHANGED <<generation, walked, published, remaining>>
Crash == /\ held # 0 /\ held' = 0
         /\ UNCHANGED <<generation, walked, rows, published, pending, remaining, stale>>
Walk == /\ walked < Head /\ walked' \in (walked+1)..Head
        /\ UNCHANGED <<generation, held, rows, published, pending, remaining, stale>>
Fold == /\ rows.height # walked /\ rows' = Version(walked, remaining)
        /\ pending' = TRUE
        /\ UNCHANGED <<generation, held, walked, published, remaining, stale>>
\* A repair can replace rows without changing the block number.
Repair == /\ remaining > 0 /\ remaining' = remaining - 1
          /\ rows' = Version(rows.height, remaining + Faults)
          /\ pending' = TRUE
          /\ UNCHANGED <<generation, held, walked, published, stale>>
Publish == /\ pending /\ rows.height = walked
           /\ published' = rows /\ pending' = FALSE
           /\ UNCHANGED <<generation, held, walked, rows, remaining, stale>>
Rewind == /\ remaining > 0 /\ remaining' = remaining - 1
          /\ walked' \in 0..walked /\ pending' = TRUE
          /\ rows' = Version(walked', remaining)
          /\ UNCHANGED <<generation, held, published, stale>>
\* Acquire the publication evidence and rows on one repeatable-read snapshot.
\* The writer can commit any number of transactions before the reader returns.
OpenRead == /\ snapshot = <<>> /\ ~pending
            /\ snapshot' = <<published, rows>>
            /\ UNCHANGED <<writer, torn>>
FinishRead == /\ snapshot # <<>>
              /\ torn' = (snapshot[2] # snapshot[1])
              /\ snapshot' = <<>>
              /\ UNCHANGED writer
Write == Begin \/ Claim \/ Commit \/ Crash \/ Walk \/ Fold \/ Repair \/ Publish \/ Rewind
Next == (Write /\ UNCHANGED <<snapshot, torn>>) \/ OpenRead \/ FinishRead
Spec == Init /\ [][Next]_vars /\ WF_writer(Walk) /\ WF_writer(Fold) /\ WF_writer(Publish)
Safe == ~torn /\ ~stale /\ (~pending => (rows = published /\ published.height <= walked))
Recovers == []<>(~pending /\ published.height = Head)
==============================================================================
