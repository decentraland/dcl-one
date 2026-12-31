// storage interface
export interface Storage {
  readFile(path: string): Promise<Buffer>;
  /** Up to `length` bytes from `offset`, fewer when the file ends first. */
  readFileRange?(path: string, offset: number, length: number): Promise<Buffer>;
  writeFile(path: string, content: Buffer): Promise<void>;
  exists(path: string): Promise<boolean>;
  delete(path: string): Promise<void>;
  rmdir(path: string): Promise<void>;
  list(path: string): Promise<{ name: string; isDirectory: boolean }[]>;
  /** `changedAt`: when the contents changed last, where the host can tell. */
  stat(path: string): Promise<{ size: number; changedAt?: number }>;
  /** Moves a file or folder. Replaces a file, and refuses a folder that has something in it. */
  move(from: string, to: string): Promise<void>;
  /** Moves a file or folder to where the user can get it back, when there is such a place. */
  trash(path: string): Promise<void>;
}
