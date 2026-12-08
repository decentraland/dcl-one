export type ErrorAsValue = {
  name: string;
  message: string;
};

export async function tryCatch<T, E = Error>(promise: Promise<T>): Promise<[null, T] | [E, null]> {
  try {
    const data = await promise;
    return [null, data];
  } catch (error) {
    return [error as E, null];
  }
}

export async function tryCatchAsValue<T>(
  promise: Promise<T>,
): Promise<[null, T] | [ErrorAsValue, null]> {
  const [error, data] = await tryCatch(promise);
  if (error) return [{ name: error.name, message: error.message }, null];
  return [null, data];
}
