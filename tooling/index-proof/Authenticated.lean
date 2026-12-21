import Ingestion
open Ingestion

-- The anchor comes from outside the queried RPC. Binding is assumed only
-- for this anchor. A receipt image includes its transaction identities.
theorem authenticatedCoverage {Image Digest : Type}
    (commit : Image → Digest) (decode : Image → List Event)
    (canonical supplied : Image) (anchor : Digest)
    (trusted : commit canonical = anchor)
    (binding : ∀ x y, commit x = anchor → commit y = anchor → x = y)
    (valid : commit supplied = anchor)
    (lo hi : Nat) (logs : List Event)
    (audit : logs = (decode supplied).filter (fun e => decide (lo ≤ e.block ∧ e.block ≤ hi))) :
    covers (decode canonical) lo hi logs := by
  rw [binding supplied canonical valid trusted] at audit
  intro e
  simp [audit]

#print axioms authenticatedCoverage
