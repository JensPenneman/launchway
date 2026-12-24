import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertRelativePath,
  isInsideReal,
  isWithin,
  MissingFileError,
  PolicyError,
  Workspace,
  writeFileReplacing,
} from './workspace.js';

let root: string;
let workspace: Workspace;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'launchway-ws-'));
  workspace = new Workspace(root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('paths', () => {
  it('checks containment lexically', () => {
    expect(isWithin('/a/b', '/a/b')).toBe(true);
    expect(isWithin('/a/b', '/a/b/c/d')).toBe(true);
    expect(isWithin('/a/b', '/a/bc')).toBe(false);
    expect(isWithin('/a/b', '/a')).toBe(false);
    expect(isWithin('/a/b', '/a/b/../c')).toBe(false);
  });

  it('follows symlinks, also for paths that do not exist yet', async () => {
    const repo = join(root, 'repo');
    await mkdir(join(repo, 'sub'), { recursive: true });
    await symlink('/', join(repo, 'escape'));
    expect(isInsideReal(repo, join(repo, 'sub', 'missing', 'file'))).toBe(true);
    expect(isInsideReal(repo, join(repo, 'escape', 'etc'))).toBe(false);
    expect(isInsideReal(repo, join(repo, 'escape'))).toBe(false);
  });

  it.each(['compose.yaml', 'deploy/compose.prod.yaml', '.'])(
    'accepts the relative path %s',
    (path) => {
      expect(() => assertRelativePath(path)).not.toThrow();
    },
  );

  it.each(['/etc/passwd', '../x', 'a/../../x', '-f', 'a b'])('rejects the path %j', (path) => {
    expect(() => assertRelativePath(path)).toThrow(PolicyError);
  });
});

describe('Workspace', () => {
  it('resolves compose files and their project directory', async () => {
    const dir = join(root, 'checkout');
    await mkdir(join(dir, 'deploy'), { recursive: true });
    await writeFile(join(dir, 'deploy', 'compose.yaml'), 'services: {}');
    await writeFile(join(dir, 'compose.override.yaml'), 'services: {}');
    const source = await workspace.resolveSource(
      dir,
      { kind: 'compose', composeFiles: ['deploy/compose.yaml', 'compose.override.yaml'] },
      'synth.yaml',
    );
    expect(source.files.map((file) => file.slice(source.root.length))).toEqual([
      '/deploy/compose.yaml',
      '/compose.override.yaml',
    ]);
    expect(source.projectDir).toBe(join(source.root, 'deploy'));
  });

  it('rejects missing files, directories and symlinks leaving the repository', async () => {
    const dir = join(root, 'checkout');
    await mkdir(join(dir, 'folder'), { recursive: true });
    await symlink('/etc/hosts', join(dir, 'compose.yaml'));
    const resolve = (file: string) =>
      workspace.resolveSource(dir, { kind: 'compose', composeFiles: [file] }, 'synth.yaml');
    await expect(resolve('missing.yaml')).rejects.toThrow(/does not exist/);
    await expect(resolve('compose.yaml')).rejects.toThrow(/outside the repository/);
    await expect(resolve('folder')).rejects.toThrow(/not a file/);
    // Missing files are PolicyErrors for deployments; checks report them as build failures.
    await expect(resolve('missing.yaml')).rejects.toThrow(MissingFileError);
    await expect(resolve('folder')).rejects.toThrow(MissingFileError);
    await expect(resolve('compose.yaml')).rejects.toThrow(PolicyError);
    await expect(resolve('compose.yaml')).rejects.not.toThrow(MissingFileError);
    await expect(resolve('missing.yaml')).rejects.toThrow(PolicyError);
  });

  it('resolves the Compose files of a check run', async () => {
    const dir = join(root, 'run', 'src');
    await mkdir(join(dir, '.devcontainer'), { recursive: true });
    await writeFile(join(dir, '.devcontainer', 'compose.yaml'), 'services: {}');
    const source = await workspace.resolveComposeFiles(dir, ['.devcontainer/compose.yaml']);
    expect(source.files).toEqual([join(source.root, '.devcontainer', 'compose.yaml')]);
    expect(source.projectDir).toBe(join(source.root, '.devcontainer'));
    await expect(workspace.resolveComposeFiles(dir, ['-f'])).rejects.toThrow(PolicyError);
  });

  it('lays out check run directories and removes only the directory of the run', async () => {
    const dir = await workspace.prepareCheckRunDir('app_1', 'chk_1');
    expect(dir).toBe(join(root, 'checks', 'app_1', 'chk_1'));
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    await writeFile(join(dir, 'leftover'), 'x');
    expect(await readdir(await workspace.prepareCheckRunDir('app_1', 'chk_1'))).toEqual([]);
    await workspace.prepareCheckRunDir('app_1', 'chk_2');
    await workspace.removeCheckRunDir('app_1', 'chk_1');
    expect(await readdir(join(root, 'checks', 'app_1'))).toEqual(['chk_2']);
    await workspace.removeCheckRunDir('app_1', 'chk_2');
    // The app's directory stays: removing it would race with the next run of the app.
    expect(await readdir(join(root, 'checks', 'app_1'))).toEqual([]);
    await workspace.prepareCheckRunDir('app_2', 'chk_3');
    await workspace.removeChecks();
    await expect(stat(workspace.checksDir())).rejects.toThrow();
  });

  it('resolves Dockerfile sources to the synthesized file', async () => {
    const dir = join(root, 'checkout');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'Dockerfile'), 'FROM scratch');
    const source = await workspace.resolveSource(
      dir,
      { kind: 'dockerfile', dockerfile: 'Dockerfile', context: '.' },
      'synth.yaml',
    );
    expect(source.files).toEqual([join(source.root, 'synth.yaml')]);
    await expect(
      workspace.resolveSource(
        dir,
        { kind: 'dockerfile', dockerfile: 'nope/Dockerfile', context: '.' },
        'synth.yaml',
      ),
    ).rejects.toThrow(PolicyError);
  });

  it('keeps the newest checkouts per app and protects the current one', async () => {
    const ids = ['dep_01a', 'dep_01b', 'dep_01c', 'dep_01d'];
    for (const id of ids) await mkdir(workspace.deploymentDir('app_1', id), { recursive: true });
    expect(await workspace.prune('app_1', 2, ['dep_01a'])).toEqual(['dep_01b']);
    expect((await readdir(workspace.appDir('app_1'))).sort()).toEqual([
      'dep_01a',
      'dep_01c',
      'dep_01d',
    ]);
    expect(await workspace.prune('missing', 2)).toEqual([]);
    await workspace.removeApp('app_1');
    await expect(stat(workspace.appDir('app_1'))).rejects.toThrow();
  });

  it('prune leaves the record file in place', async () => {
    for (const id of ['dep_01a', 'dep_01b', 'dep_01c']) {
      await mkdir(workspace.deploymentDir('app_1', id), { recursive: true });
    }
    await writeFile(workspace.imageRecordPath('app_1'), '{"version":1,"entries":[]}');
    expect(workspace.imageRecordPath('app_1')).toBe(join(workspace.appDir('app_1'), 'images.json'));
    expect(await workspace.prune('app_1', 1)).toEqual(['dep_01a', 'dep_01b']);
    expect((await readdir(workspace.appDir('app_1'))).sort()).toEqual(['dep_01c', 'images.json']);
  });

  it('replaces files instead of writing through symlinks, with the given mode', async () => {
    const target = join(root, 'target');
    await writeFile(target, 'original');
    const link = join(root, '.env');
    await symlink(target, link);
    await writeFileReplacing(link, 'A=1\n', 0o600);
    expect((await stat(link)).mode & 0o777).toBe(0o600);
    expect((await stat(link)).isFile()).toBe(true);
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(target, 'utf8')).toBe('original');
  });
});
