import fs from 'node:fs/promises';
import path from 'node:path';
import { type PackageJson } from '/shared/types/pkg';

export async function getPackageJson(
  _path: string,
  moduleName?: string | null,
): Promise<PackageJson> {
  const packageJsonPath = moduleName
    ? path.join(_path, './node_modules', moduleName, 'package.json')
    : path.join(_path, 'package.json');
  try {
    const file = await fs.readFile(packageJsonPath, 'utf8');
    return JSON.parse(file);
  } catch (error: any) {
    throw new Error(`Could not get package.json for module "${moduleName}": ${error.message}`);
  }
}

export async function getPackageVersion(_path: string, moduleName?: string) {
  try {
    const pkg = await getPackageJson(_path, moduleName);
    return pkg.version;
  } catch (_) {
    return null;
  }
}

export async function hasDependency(_path: string, moduleName: string) {
  const pkg = await getPackageJson(_path, undefined);
  const isDependency = !!pkg.dependencies && moduleName in pkg.dependencies;
  const isDevDependency = !!pkg.devDependencies && moduleName in pkg.devDependencies;
  return isDependency || isDevDependency;
}
