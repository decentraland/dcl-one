/** The paths the engine can load, lowercased, or null when its answer is not a list. */
export type SceneFiles = ReadonlySet<string> | null;

/**
 * Has the engine fetch the scene's list of files again, and returns it. Callers share a request,
 * since each takes the engine a frame and a download, but only one that starts after they ask:
 * a file written just before is then in the answer, with its latest contents. One that is
 * already under way may have read the list before that.
 */
export function createSceneFiles(send: (cmd: string, args: string[]) => Promise<string>) {
  let current: Promise<unknown> = Promise.resolve();
  let next: Promise<SceneFiles> | null = null;
  return (): Promise<SceneFiles> => {
    next ??= current.then(() => {
      next = null;
      const request = send('scene_content', []).then(parse);
      current = request.catch(() => {});
      return request;
    });
    return next;
  };
}

function parse(reply: string): SceneFiles {
  try {
    const files: unknown = JSON.parse(reply);
    if (!Array.isArray(files)) return null;
    return new Set(files.filter(file => typeof file === 'string').map(file => file.toLowerCase()));
  } catch {
    return null;
  }
}
