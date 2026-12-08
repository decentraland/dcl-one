// A Web Lock held until the returned release, or until the page goes. Makes one tab the only one running something, such as a sale.

export function webLock(locks: LockManager | null | undefined, name: string): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    if (!locks) return resolve(null);
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => resolve(() => release()));
      })
      .catch(() => {
        resolve(null);
      });
  });
}

export function pageLocks(): LockManager | null {
  try {
    return typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null;
  } catch {
    return null;
  }
}

export function newAttemptId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
