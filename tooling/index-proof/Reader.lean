import Protocol

namespace Reader

-- A missing marker is allowed only for optional projections. A present
-- marker records whether a write still awaits publication.
abbrev Marker := Option Bool

def visible (published : Bool) (markers : List Marker) (required : Option Marker) : Bool :=
  published && markers.all (fun m => m != some true) &&
    required.all (fun m => m == some false)

theorem noPending (p : Bool) (ms : List Marker) (r : Option Marker)
    (served : visible p ms r = true) : some true ∉ ms := by
  simp [visible] at served
  exact fun h => served.1.2 _ h rfl

theorem requiredAck (p : Bool) (ms : List Marker) (m : Marker)
    (served : visible p ms (some m) = true) : m = some false := by
  simp [visible] at served
  exact served.2

-- The required marker comes from the same snapshot as the cursor and rows.
-- A write at an unchanged height must also be acknowledged.
theorem safeRead (s : Protocol.State) (path : Protocol.Reachable s)
    (other : List Marker)
    (served : visible s.published.isSome other (some (some s.pending)) = true) :
    ∃ h, s.published = some h ∧ h ≤ s.log.length ∧
      s.rows = Protocol.referenceReplay (s.chain.take h) := by
  have ack := Option.some.inj (requiredAck _ _ _ served)
  cases pub : s.published with
  | none => simp [visible, pub] at served
  | some h => exact ⟨h, rfl, Protocol.published_index_correct s path h pub ack⟩

end Reader
#print axioms Reader.noPending
#print axioms Reader.requiredAck
#print axioms Reader.safeRead
