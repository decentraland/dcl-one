module
prelude
public import Trusted.MirSemantics

@[expose] public section
namespace Spec
open Trusted.MirAst Trusted.MirSemantics

-- Reject collisions permanently. Otherwise remove only exact repeats.
def transition (failed same identical : Bool) : Nat :=
  if failed then 2 else if identical then 1 else if same then 2 else 0

def call (a b c : Bool) : Query :=
  { args := [.bool a, .bool b, .bool c] }

def result (a b c : Bool) : TerminalOut :=
  .returned ⟨.scalar ⟨.i8, false, BitVec.ofNat 128 (transition a b c)⟩, ⟨[]⟩⟩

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
