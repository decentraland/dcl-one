export function joinPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** Resolves `.` and `..` segments, keeping the ones that climb above the start (`../x`). */
export function normalizePath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split(/[\\/]/)) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

/** Common directory prefix of the resource paths: the asset base path for relative resolution. */
export function getResourcesBasePath(resources: string[]): string {
  if (resources.length === 0) return '';

  const pathParts = resources.map(path => path.split('/'));
  const minLength = Math.min(...pathParts.map(parts => parts.length));

  const commonParts: string[] = [];
  for (let i = 0; i < minLength - 1; i++) {
    const segment = pathParts[0][i];
    if (pathParts.every(parts => parts[i] === segment)) {
      commonParts.push(segment);
    } else {
      break;
    }
  }

  return commonParts.join('/');
}

/** Path relative to `base`; falls back to the bare filename when `path` is not under `base`. */
export function getRelativeResourcePath(fullPath: string, basePath: string): string {
  if (!basePath) {
    return fullPath.split('/').pop() || fullPath;
  }

  const normalizedBase = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
  if (fullPath === normalizedBase || fullPath.startsWith(normalizedBase + '/')) {
    const relative = fullPath.slice(normalizedBase.length);
    return relative.startsWith('/') ? relative.slice(1) : relative;
  }

  return fullPath.split('/').pop() || fullPath;
}
