import type { FileSystemInterface } from '../data-layer/types';
import type { Storage } from './storage/types';

function normalizePath(path: string) {
  const regex = /^\/+/g; // matches a "/" character at the beggining of a string
  return path.replace(regex, '');
}

export function createFileSystemInterface(storage: Storage): FileSystemInterface {
  // FOR DEBUGGING PROPORSES (You can inspect it in the console)
  (globalThis as any).storage = storage;

  return {
    dirname(path: string): string {
      return normalizePath(path).substring(0, path.lastIndexOf('/'));
    },
    basename(path: string): string {
      return normalizePath(path).split('/').pop() || '';
    },
    join(...paths: string[]): string {
      return paths.map($ => normalizePath($)).join('/');
    },
    async existFile(filePath: string): Promise<boolean> {
      return storage.exists(normalizePath(filePath));
    },
    async readFile(filePath: string): Promise<Buffer> {
      return storage.readFile(normalizePath(filePath));
    },
    readFileRange: storage.readFileRange
      ? (filePath: string, offset: number, length: number) =>
          storage.readFileRange!(normalizePath(filePath), offset, length)
      : undefined,
    async writeFile(filePath: string, content: Buffer): Promise<void> {
      return storage.writeFile(normalizePath(filePath), content);
    },
    async rm(filePath: string): Promise<void> {
      return storage.delete(normalizePath(filePath));
    },
    async rmdir(dirPath: string): Promise<void> {
      return storage.rmdir(normalizePath(dirPath));
    },
    async readdir(dirPath: string): Promise<{ name: string; isDirectory: boolean }[]> {
      // The dots of `./assets` or `.`, but not the one of a folder such as `.editor`.
      const resolvedDirPath = normalizePath(dirPath).replace(/^\.\/|^\.+(?=\/|$)/, '');
      return storage.list(resolvedDirPath);
    },
    async stat(filePath: string): ReturnType<Storage['stat']> {
      return storage.stat(normalizePath(filePath));
    },
    async move(from: string, to: string): Promise<void> {
      return storage.move(normalizePath(from), normalizePath(to));
    },
    async trash(path: string): Promise<void> {
      return storage.trash(normalizePath(path));
    },
    cwd(): string {
      return 'scene';
    },
  };
}
