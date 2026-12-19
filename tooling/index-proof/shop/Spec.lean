module
prelude
public import Trusted.MirSemantics

@[expose] public section
namespace Spec
open Trusted.MirAst Trusted.MirSemantics

-- Refuse a missing prefix, a publication ahead of the walk, a different
-- chain, a quarantined cursor or a timestamp outside the freshness window.
def allowed (full covered same quarantined timely : Bool) : Bool :=
  !(!full || !covered || !same || quarantined || !timely)

def call (a b c d e : Bool) : Query :=
  { args := [.bool a, .bool b, .bool c, .bool d, .bool e] }

def result (a b c d e : Bool) : TerminalOut :=
  .returned ⟨.bool (allowed a b c d e), ⟨[]⟩⟩

noncomputable def correct (program : Program) (a b c d e : Bool) : Prop :=
  let entry := entryProgForBody program 0
  let q := call a b c d e
  let expected := result a b c d e
  SatisfiesPost entry q (fun out => out = expected) ∧
    (¬ Diverges entry q) ∧ Behavior entry q expected

noncomputable def specs : Specs :=
  ⟨fun _ _ => True, fun p => ∀ a b c d e, correct p a b c d e⟩

end Spec
end
