import type { UndoRedo } from '../undo-redo-provider';

const ONE_MB_IN_BYTES = 1_048_576;
const ONE_GB_IN_BYTES = ONE_MB_IN_BYTES * 1024;

/** The undo history's default size cap, in bytes of file content. */
export const DEFAULT_UNDO_MAX_SIZE = ONE_MB_IN_BYTES * 100;

export function UndoRedoArray(maxEntries: number, maxSize: number = ONE_GB_IN_BYTES) {
  const valueList: UndoRedo[] = [];
  let memorySize: number = 0;

  function valueSize(val?: UndoRedo) {
    let fileSize: number = 0;
    if (val?.$case === 'file') {
      for (const operation of val.operations) {
        fileSize += operation.newValue?.length ?? 0;
        fileSize += operation.prevValue?.length ?? 0;
      }
    } else if (val?.$case === 'composite') {
      for (const operation of val.fileOperations) {
        fileSize += operation.newValue?.length ?? 0;
        fileSize += operation.prevValue?.length ?? 0;
      }
    }
    return fileSize;
  }

  return {
    push(value: UndoRedo) {
      if (valueSize(value) >= maxSize) return undefined;

      while (valueList.length >= maxEntries) {
        const valToRemove = valueList.shift();
        memorySize -= valueSize(valToRemove);
      }

      const currentSize = valueSize(value);
      memorySize += currentSize;

      valueList.push(value);

      while (memorySize >= maxSize) {
        for (let index = 0; index <= valueList.length - 1; index++) {
          const size = valueSize(valueList[index]);
          if (size) {
            memorySize -= size;
            valueList.splice(index, 1);
            break;
          }
        }
      }
      return valueList[valueList.length - 1] === value ? value : undefined;
    },
    pop() {
      const value = valueList.pop();
      memorySize -= valueSize(value);
      return value;
    },
    clear() {
      memorySize = 0;
      valueList.length = 0;
    },
    values() {
      return Array.from(valueList);
    },
    get memorySize() {
      return memorySize;
    },
  };
}
