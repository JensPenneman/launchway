import { describe, expect, it } from 'vitest';
import type { ComposeConfig } from './compose-policy.js';
import { buildNames, printedName, repositoryOf } from './image-names.js';

const config = (services: ComposeConfig['services']): ComposeConfig => ({ services });

describe('printedName', () => {
  it('writes a reference as the engine prints it', () => {
    expect(printedName('web')).toBe('web:latest');
    expect(printedName('docker.io/library/web:1')).toBe('web:1');
    expect(printedName('library/web')).toBe('web:latest');
    expect(printedName('index.docker.io/acme/web')).toBe('acme/web:latest');
    expect(printedName('acme/web:1')).toBe('acme/web:1');
    expect(printedName('localhost:5000/web')).toBe('localhost:5000/web:latest');
    expect(printedName('ghcr.io/acme/web:1')).toBe('ghcr.io/acme/web:1');
    expect(printedName(`web@sha256:${'a'.repeat(64)}`)).toBeUndefined();
  });
});

describe('buildNames', () => {
  it('takes the image name or the default name, and every build tag', () => {
    const built = buildNames(
      config({
        web: { build: { context: '.' } },
        api: { image: 'ghcr.io/acme/api:1', build: { tags: ['acme/api:edge'] } },
      }),
      'launchway-trail',
    );
    expect([...built]).toEqual([
      'launchway-trail-web:latest',
      'ghcr.io/acme/api:1',
      'acme/api:edge',
    ]);
  });

  it('leaves out services without a build', () => {
    const built = buildNames(config({ db: { image: 'postgres' } }), 'launchway-trail');
    expect([...built]).toEqual([]);
  });
});

describe('repositoryOf', () => {
  it('reads the repository of a tag, a digest reference and a registry with a port', () => {
    expect(repositoryOf('app-web:latest')).toBe('app-web');
    expect(repositoryOf(`acme/web@sha256:${'a'.repeat(64)}`)).toBe('acme/web');
    expect(repositoryOf('localhost:5000/web')).toBe('localhost:5000/web');
    expect(repositoryOf('localhost:5000/web:1')).toBe('localhost:5000/web');
  });
});
