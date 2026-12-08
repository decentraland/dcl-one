import { CheckboxLabel } from "@dcl/one-ui";

import styles from "./auth-request.module.css";

export function VerificationCode({ code }: { code: number }) {
  return (
    <>
      <div className={styles.codeBox}>
        <div className={styles.codeDigits}>{String(code).padStart(2, "0")}</div>
        <div className={styles.codeLabel}>Verification code</div>
      </div>
      <p className={`${styles.text} ${styles.body} ${styles.codeHint}`}>
        Only continue if this code matches the one shown on your device. If it doesn't, close this tab {"\u{2014}"}{" "}
        someone may be trying to trick you.
      </p>
    </>
  );
}

export function CodeAcknowledgment({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <Acknowledgment
      label="I confirm the code above matches the one shown on my device."
      checked={checked}
      onChange={onChange}
    />
  );
}

export function Acknowledgment({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className={styles.ack}>
      <CheckboxLabel label={label} checked={checked} disabled={disabled} onCheckedChange={onChange} size="sm" />
    </div>
  );
}

export function ApprovalFooter() {
  return (
    <p className={styles.footer}>
      This page approves a single request from a Decentraland app. Your wallet key never leaves your wallet.
    </p>
  );
}
