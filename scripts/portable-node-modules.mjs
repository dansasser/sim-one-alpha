import {
  lstatSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export function findExternalDependencyLinks(nodeModulesRoot) {
  const root = resolve(nodeModulesRoot);
  return dependencyLinks(root).filter(({ path, target }) =>
    !dependencyLinkStaysInsideRoot(path, target, root));
}

// pnpm on Windows creates directory junctions with absolute targets. Remove
// them before staging (including cross-volume copies), then recreate them in
// staging with their final targets before replacing the previous runtime.
export function stageDependencyJunctions(sourceRoot) {
  const links = dependencyLinks(sourceRoot);
  const junctions = [];
  for (const { path, target } of links) {
    if (!dependencyLinkStaysInsideRoot(path, target, sourceRoot)) {
      throw new Error(`Dependency link outside ${sourceRoot}: ${path} -> ${target}`);
    }
    if (isAbsolute(target)) {
      if (!lstatSync(target).isDirectory()) {
        throw new Error(`Expected a directory junction target: ${target}`);
      }
      junctions.push({ path: relative(sourceRoot, path), target: relative(sourceRoot, target) });
    }
  }
  for (const link of junctions) {
    unlinkSync(resolve(sourceRoot, link.path));
  }
  return (stageRoot, finalRoot) => {
    for (const link of junctions) {
      symlinkSync(resolve(finalRoot, link.target), resolve(stageRoot, link.path), 'junction');
    }
  };
}

export function removeExternalDependencyLinks(nodeModulesRoot) {
  const externalLinks = findExternalDependencyLinks(nodeModulesRoot);
  for (const link of externalLinks) {
    rmSync(link.path, { force: true });
  }
  return externalLinks;
}

export function dependencyLinkStaysInsideRoot(linkPath, target, nodeModulesRoot) {
  const root = resolve(nodeModulesRoot);
  const resolvedTarget = isAbsolute(target)
    ? resolve(target)
    : resolve(dirname(linkPath), target);
  const relativeTarget = relative(root, resolvedTarget);
  return (
    relativeTarget === '' ||
    (
      relativeTarget !== '..' &&
      !relativeTarget.startsWith(`..${sep}`) &&
      !isAbsolute(relativeTarget)
    )
  );
}

function dependencyLinks(directory, links = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = resolve(directory, entry.name);
    if (entry.isSymbolicLink()) {
      links.push({ path: entryPath, target: readlinkSync(entryPath) });
      continue;
    }

    if (entry.isDirectory() && lstatSync(entryPath).isDirectory()) {
      dependencyLinks(entryPath, links);
    }
  }
  return links;
}
