import VerifiedReads

def main : IO Unit := do
  for walked in [-1, 0, 3, 9] do
    for through in [-1, 0, 2, 5, 11] do
      for size in [0, 1, 2, 4, 10] do
        let xs := (List.range 9).filter fun h => walked < Int.ofNat h
        let suffix := xs.filter fun h => through < Int.ofNat h
        let wrap := xs.filter fun h => Int.ofNat h ≤ through
        let result := VerifiedReads.seek suffix wrap (size + 1)
        let rows := String.intercalate "," (result.map toString)
        IO.println s!"{walked} {through} {size + 1} [{rows}]"
