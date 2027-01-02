/**
 * Marks an English text for translation and returns it as it is. Show it with `t(constant)`.
 *
 * For a constant that is also data, and for code that runs outside the editor's page: the workers
 * and the Node bundle import this file only, since the catalogs and React stay out of them.
 */
export const msg = (english: string): string => english;
