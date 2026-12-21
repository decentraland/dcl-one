module
prelude
public import Trusted.MirSemantics

@[expose] public section
namespace Spec
open Trusted.MirAst Trusted.MirSemantics

-- The reader must refuse a different registry pair, an absent or stale
-- publication, or a lagging publication with a later authorization event.
def allowed (same fresh current later : Bool) : Bool :=
  !(!same || !fresh || (!current && later))

def call (a b c d : Bool) : Query :=
  { args := [.bool a, .bool b, .bool c, .bool d] }

def result (a b c d : Bool) : TerminalOut :=
  .returned ⟨.bool (allowed a b c d), ⟨[]⟩⟩

noncomputable def correct (program : Program) (a b c d : Bool) : Prop :=
  let entry := entryProgForBody program 0
  let q := call a b c d
  let expected := result a b c d
  SatisfiesPost entry q (fun out => out = expected) ∧
    (¬ Diverges entry q) ∧ Behavior entry q expected

noncomputable def specs : Specs :=
  ⟨fun _ _ => True, fun p => ∀ a b c d, correct p a b c d⟩

end Spec
end
