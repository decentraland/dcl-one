import { useCallback, useEffect, useState } from 'react';
import { recursiveCheck } from '../lib/utils/deep-equal';

// `T` is always a plain data object here, so a function is unambiguously a producer.
export type ItemUpdate<T> = T | ((prev: T) => T);

export function useArrayState<T>(initialArray: T[] = []) {
  const [array, setArray] = useState<T[]>([...initialArray]);

  useEffect(() => {
    if (!recursiveCheck(initialArray, array, 2)) return;
    setArray([...initialArray]);
  }, [initialArray]);

  const addItem = useCallback(
    (item: T, callback?: (updatedArray: T[]) => void) => {
      setArray(prevArray => {
        const newArray = [...prevArray, item];
        if (callback) {
          setTimeout(() => callback(newArray), 0);
        }
        return newArray;
      });
    },
    [setArray],
  );

  // Modify by index. Pass a `(prev) => next` producer when several edits land before a re-render;
  // a plain value would overwrite the queued edit.
  const modifyItem = useCallback(
    (index: number, update: ItemUpdate<T>, callback?: (updatedArray: T[]) => void) => {
      setArray(prevArray => {
        const newArray = [...prevArray];
        newArray[index] =
          typeof update === 'function' ? (update as (prev: T) => T)(prevArray[index]) : update;
        if (callback) {
          setTimeout(() => callback(newArray), 0);
        }
        return newArray;
      });
    },
    [setArray],
  );

  const removeItem = useCallback(
    (index: number, callback?: (updatedArray: T[]) => void) => {
      setArray(prevArray => {
        const newArray = [...prevArray];
        newArray.splice(index, 1);
        if (callback) {
          setTimeout(() => callback(newArray), 0);
        }
        return newArray;
      });
    },
    [setArray],
  );

  return [array, addItem, modifyItem, removeItem, setArray] as const;
}
