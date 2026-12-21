module
prelude
public import Trusted.MirSemantics

@[expose] public section
namespace Spec
open Trusted.MirAst Trusted.MirSemantics

-- Lexicographic order of consecutive log positions.
def allowed (later_block same_block later_index : Bool) : Bool :=
  !(!later_block && (!same_block || !later_index))

def call (a b c : Bool) : Query :=
  { args := [.bool a, .bool b, .bool c] }

def result (a b c : Bool) : TerminalOut :=
  .returned ⟨.bool (allowed a b c), ⟨[]⟩⟩

noncomputable def correct (program : Program) (a b c : Bool) : Prop :=
  let entry := entryProgForBody program 0
  let q := call a b c
  let expected := result a b c
  SatisfiesPost entry q (fun out => out = expected) ∧
    (¬ Diverges entry q) ∧ Behavior entry q expected

noncomputable def specs : Specs :=
  ⟨fun _ _ => True, fun p => ∀ a b c, correct p a b c⟩

end Spec
end
