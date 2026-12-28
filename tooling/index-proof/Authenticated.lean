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

namespace Anchored
variable {Image Digest : Type}

-- Validate newest first. Each image authenticates the parent used for
-- the next check. Equal length is essential even for blocks with no logs.
def linked (digest parent : Image → Digest) : Digest → List Image → Prop
  | _, [] => True
  | anchor, x :: xs => digest x = anchor ∧ linked digest parent (parent x) xs

theorem unique (digest parent : Image → Digest)
    (anchor : Digest) (canonical supplied : List Image)
    (binding : ∀ x ∈ canonical, ∀ y, digest y = digest x → y = x)
    (size : supplied.length = canonical.length)
    (trusted : linked digest parent anchor canonical)
    (valid : linked digest parent anchor supplied) : supplied = canonical := by
  induction canonical generalizing anchor supplied with
  | nil => simpa using size
  | cons x xs ih =>
    cases supplied with
    | nil => simp at size
    | cons y ys =>
      obtain ⟨ht, ts⟩ := trusted
      obtain ⟨hv, vs⟩ := valid
      have eq := binding x (by simp) y (hv.trans ht.symm)
      subst y
      rw [ih (parent x) ys (fun a ha => binding a (by simp [ha])) (by simpa using size) ts vs]

theorem exactRange (digest parent : Image → Digest) (decode : Image → List Event)
    (anchor : Digest) (canonical supplied : List Image)
    (binding : ∀ x ∈ canonical, ∀ y, digest y = digest x → y = x)
    (size : supplied.length = canonical.length)
    (trusted : linked digest parent anchor canonical)
    (valid : linked digest parent anchor supplied)
    (logs : List Event) (checked : logs = supplied.reverse.flatMap decode) :
    logs = canonical.reverse.flatMap decode := by
  rw [checked, unique digest parent anchor canonical supplied binding size trusted valid]

end Anchored
#print axioms Anchored.unique
#print axioms Anchored.exactRange
