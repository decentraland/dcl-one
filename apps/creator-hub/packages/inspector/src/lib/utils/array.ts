export function move<T>(list: T[], from: number, to: number) {
  list.splice(to, 0, list.splice(from, 1)[0]);
}

export function cleanPush<T extends number | string>(list: readonly T[], value: T): T[] {
  return Array.from(new Set(list).add(value));
}

export function intersection<T>(arrays: T[][]): T[] {
  if (arrays.length === 0) return [];
  if (arrays.length === 1) return [...arrays[0]];

  const sortedByLength = [...arrays].sort((a, b) => a.length - b.length);
  const smallest = sortedByLength[0];
  const otherSets = sortedByLength.slice(1).map(arr => new Set(arr));

  return smallest.filter(item => otherSets.every(set => set.has(item)));
}

export function union<T>(arrays: T[][]): T[] {
  return [...new Set(arrays.flat())];
}

/** `common` holds the elements in every array, `partial` those in some but not all. */
export function partitionByFrequency<T>(
  arrays: T[][],
  frequency: number,
): { common: T[]; partial: T[] } {
  const frequencyMap = new Map<T, number>();

  arrays.forEach(arr => {
    arr.forEach(item => {
      frequencyMap.set(item, (frequencyMap.get(item) ?? 0) + 1);
    });
  });

  const common: T[] = [];
  const partial: T[] = [];

  frequencyMap.forEach((count, item) => {
    if (count === frequency) {
      common.push(item);
    } else {
      partial.push(item);
    }
  });

  return { common, partial };
}

export function allEqual<T, V>(array: T[], selector: (item: T) => V): boolean {
  if (array.length <= 1) return true;
  const firstValue = selector(array[0]);
  return array.every(item => selector(item) === firstValue);
}

export function allEqualTo<T, V>(array: T[], selector: (item: T) => V, value: V): boolean {
  return array.every(item => selector(item) === value);
}
