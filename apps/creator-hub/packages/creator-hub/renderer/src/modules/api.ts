export const formatQueryParams = (params: Record<string, any>): string => {
  return new URLSearchParams(
    Object.entries(params || {})
      .filter(([_, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, value?.toString()]),
  ).toString();
};

export function fromSnakeToCamel(obj: Record<string, any>): any {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(item => fromSnakeToCamel(item));

  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, char) => char.toUpperCase()),
      fromSnakeToCamel(value),
    ]),
  );
}

export function fromCamelToSnake(obj: Record<string, any>): any {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(item => fromCamelToSnake(item));

  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => [
      key.replace(/([A-Z])/g, (_, char, offset) => (offset > 0 ? '_' : '') + char.toLowerCase()),
      fromCamelToSnake(value),
    ]),
  );
}
