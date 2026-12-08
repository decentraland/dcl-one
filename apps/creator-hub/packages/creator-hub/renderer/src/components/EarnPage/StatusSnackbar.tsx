import styles from './StatusSnackbar.module.css';

export function StatusSnackbar({
  tone,
  role,
  icon,
  message,
  children,
}: {
  tone: 'danger' | 'neutral';
  role: 'status' | 'alert';
  icon: React.ReactNode;
  message: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={styles.snackbar}
      data-tone={tone}
      role={role}
    >
      <p className={styles.message}>
        {icon}
        {message}
      </p>
      {children}
    </div>
  );
}

export function SnackbarAction({
  emphasis = 'default',
  onClick,
  children,
}: {
  emphasis?: 'default' | 'muted' | 'primary';
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      className={styles.action}
      type="button"
      data-emphasis={emphasis}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
