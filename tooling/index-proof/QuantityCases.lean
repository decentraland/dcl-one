import Routing

def main : IO Unit := do
  for s in ["", "0", "1", "0x", "0x0", "0x1", "0x01", "0x+1", "0x-0", "0x-5",
            "0x0x1", "0X1", "+0x1", "0xffAB", "0x1g", "0x1_2", " 0x1", "0x1 ",
            "0x7fffffffffffffff", "0x8000000000000000", "0xffffffffffffffff"] do
    let result := (Routing.quantity s).map toString |>.getD "reject"
    IO.println s!"{s}\t{result}"
