import type { ComposeConfig } from './compose-policy.js';

/**
 * The names a Compose build gives its images, written as the engine prints them (Compose names a
 * build after `image`, else `<project>-<service>`, plus every `build.tags` entry).
 */

/** A reference in the engine's printed form; undefined for one that no build can be named by. */
export function printedName(reference: string): string | undefined {
  const text = reference.trim();
  if (text === '' || /[\s@]/.test(text)) return undefined;
  const slash = text.indexOf('/');
  const first = slash === -1 ? '' : text.slice(0, slash);
  const hasRegistry = /[.:A-Z]/.test(first) || first === 'localhost';
  const registry = hasRegistry && first !== 'index.docker.io' ? first : 'docker.io';
  let path = hasRegistry ? text.slice(slash + 1) : text;
  let tag = 'latest';
  const colon = path.lastIndexOf(':');
  if (colon > path.lastIndexOf('/')) {
    tag = path.slice(colon + 1);
    path = path.slice(0, colon);
  }
  if (registry !== 'docker.io') return `${registry}/${path}:${tag}`;
  const parts = path.split('/');
  if (parts.length === 2 && parts[0] === 'library') path = parts[1] ?? path;
  return `${path}:${tag}`;
}

/** The repository of a tag or a digest reference: without the digest and the tag. */
export function repositoryOf(name: string): string {
  const at = name.indexOf('@');
  const reference = at === -1 ? name : name.slice(0, at);
  const colon = reference.lastIndexOf(':');
  return colon > reference.lastIndexOf('/') ? reference.slice(0, colon) : reference;
}

/** Every name the builds of the project give. */
export function buildNames(config: ComposeConfig, project: string): Set<string> {
  const names = Object.entries(config.services).flatMap(([service, { build, image }]) =>
    build ? [image || `${project}-${service}`, ...(build.tags ?? [])] : [],
  );
  return new Set(names.flatMap((reference) => printedName(reference) ?? []));
}
