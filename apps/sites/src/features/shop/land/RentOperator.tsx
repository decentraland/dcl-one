// The first step of an email account's rent: who will be the LAND's operator, the one who can deploy scenes to it while it
// is rented. The account by default, with the field holding its address and disabled; unticking the box lets it name
// another address, checked as it is typed (`operatorProblem`). The review that follows shows the address as it is sent.
import { CheckboxLabel, InputWebCreatorTools } from "@dcl/one-ui";
import { useId, useState } from "react";

import { DialogBody, DialogButton, DialogCtas, DialogShell } from "../checkout/components/CheckoutDialog";
import styles from "../market/components/tokenDialog.module.css";
import { operatorProblem, type OperatorProblem } from "./operatorRule";

const PROBLEM_TEXT: Record<OperatorProblem, string> = {
  invalidAddress: "Enter a valid address.",
  mistyped: "Check this address: one of its characters looks mistyped.",
  refused: "This address can't be the LAND's operator. Enter a wallet address.",
};

export const OWN_OPERATOR_HINT = "The operator can deploy scenes to this LAND while you rent it. To use another wallet, untick the box.";
export const OTHER_OPERATOR_HINT = "The operator can deploy scenes to this LAND while you rent it. Check the address: they'll have that permission, not you.";

export type RentOperatorProps = {
  account: string;
  /** What is rented, read after the title in the dialog's name. */
  subject: string;
  /** The operator chosen, in small letters, as the rent sends it. */
  onContinue(operator: string): void;
  onClose(): void;
};

export function RentOperator({ account, subject, onContinue, onClose }: RentOperatorProps) {
  const [own, setOwn] = useState(true);
  const [typed, setTyped] = useState("");
  const problem = own ? null : operatorProblem(typed, account);
  // An empty field right after unticking says nothing yet: the button waits for an address.
  const error = !own && typed.trim() !== "" && problem ? PROBLEM_TEXT[problem] : undefined;
  const ready = own || (typed.trim() !== "" && problem === null);
  // Read in full in both states: it says how to free the field while the field is disabled.
  const hintId = useId();
  return (
    <DialogShell title="Choose the operator" subject={subject} testId="shop-rent-operator" busy={false} onClose={onClose} phase="operator" status="">
      <DialogBody>
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            if (ready) onContinue(own ? account.toLowerCase() : typed.trim().toLowerCase());
          }}
        >
          <CheckboxLabel
            label="I will be the operator of this LAND"
            checked={own}
            onCheckedChange={(on) => {
              setOwn(on);
              setTyped("");
            }}
          />
          <p id={hintId} className={styles.hint} data-testid="shop-rent-operator-hint">
            {own ? OWN_OPERATOR_HINT : OTHER_OPERATOR_HINT}
          </p>
          <InputWebCreatorTools
            label="Operator address"
            value={own ? account : typed}
            disabled={own}
            onChange={(event) => setTyped(event.target.value)}
            placeholder="0x..."
            autoComplete="off"
            spellCheck={false}
            error={error}
            aria-describedby={hintId}
          />
          <DialogCtas>
            <DialogButton variant="secondary" onClick={onClose}>
              Cancel
            </DialogButton>
            <DialogButton variant="primary" type="submit" disabled={!ready}>
              Continue
            </DialogButton>
          </DialogCtas>
        </form>
      </DialogBody>
    </DialogShell>
  );
}
