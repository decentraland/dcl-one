import Protocol

namespace Ingestion

-- Position packs a block and nonnegative i32 log index in lexicographic order.
structure Event where
  block : Nat
  index : Nat
  payload : Nat
  deriving DecidableEq

def pos (e : Event) := e.block * 2^31 + e.index

theorem positionOrder (a b : Event) (ha : a.index < 2^31) (hb : b.index < 2^31) :
    pos a < pos b ↔ a.block < b.block ∨ (a.block = b.block ∧ a.index < b.index) := by
  unfold pos
  omega

-- Identical retries may occur in several filter groups. A surviving
-- collision or a non-increasing sequence rejects the entire response.
def accept (raw : List Event) : Option (List Event) :=
  let xs := (raw.mergeSort (fun a b => decide (pos a ≤ pos b))).eraseDups
  if xs.Pairwise (fun a b => pos a < pos b) then some xs else none

theorem accepted {raw xs : List Event} (ok : accept raw = some xs) :
    xs.Pairwise (fun a b => pos a < pos b) ∧ ∀ x, x ∈ xs ↔ x ∈ raw := by
  simp only [accept] at ok
  split at ok
  · cases ok
    exact ⟨by assumption, fun _ => List.mem_eraseDups.trans List.mem_mergeSort⟩
  · contradiction

theorem exactlyOnce {raw xs : List Event} (ok : accept raw = some xs)
    (e : Event) (present : e ∈ raw) : xs.count e = 1 := by
  obtain ⟨sorted, same⟩ := accepted ok
  have mem := (same e).mpr present
  clear same ok
  induction xs with
  | nil => contradiction
  | cons x xs ih =>
    obtain ⟨head, tail⟩ := List.pairwise_cons.mp sorted
    by_cases eq : x = e
    · subst x
      have absent : e ∉ xs := fun h => Nat.lt_irrefl _ (head e h)
      have zero : xs.count e = 0 := by
        apply Classical.byContradiction
        intro h
        exact absent (List.count_pos_iff.mp (by omega))
      simp [zero]
    · have rest := ih tail ((List.mem_cons.mp mem).resolve_left (Ne.symm eq))
      simp [eq, rest]

-- The provider must return every matching event and no invented ones.
-- It can lower the upper bound and repeat events. The two adjacent windows
-- may have different request widths and may include empty blocks.
def covers (chain : List Event) (fromHeight through : Nat) (raw : List Event) :=
  ∀ e, e ∈ raw ↔ e ∈ chain ∧ fromHeight ≤ e.block ∧ e.block ≤ through

theorem resume {chain left right xs ys : List Event} {start cut last : Nat}
    (ordered : chain.Pairwise (fun a b => pos a < pos b))
    (bounded : ∀ e ∈ chain, e.index < 2^31)
    (lo : start ≤ cut) (hi : cut < last)
    (a : covers chain start cut left) (b : covers chain (cut+1) last right)
    (first : accept left = some xs) (next : accept right = some ys) :
    xs ++ ys = chain.filter (fun e => decide (start ≤ e.block ∧ e.block ≤ last)) := by
  obtain ⟨xord, xm⟩ := accepted first
  obtain ⟨yord, ym⟩ := accepted next
  apply Protocol.normalized pos
  · refine List.pairwise_append.mpr ⟨xord, yord, ?_⟩
    intro x hx y hy
    obtain ⟨cx, _, xc⟩ := (a x).mp ((xm x).mp hx)
    obtain ⟨cy, yc, _⟩ := (b y).mp ((ym y).mp hy)
    exact (positionOrder x y (bounded x cx) (bounded y cy)).mpr (.inl (by omega))
  · exact ordered.filter _
  · intro e
    simp only [List.mem_append, xm, ym, a e, b e, List.mem_filter, decide_eq_true_eq]
    grind

end Ingestion
#print axioms Ingestion.positionOrder
#print axioms Ingestion.exactlyOnce
#print axioms Ingestion.resume
