import { describe, expect, it } from 'vitest';
import { createTestDeps, fixedAuth, testPrincipal } from '../../../test/support/deps.js';
import { createApp } from '../../app.js';

const patch = (body: unknown) => ({
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('settings routes (authorization and validation)', () => {
  it('rejects anonymous callers with 401', async () => {
    const app = createApp(createTestDeps());
    const res = await app.request('/api/v1/settings');
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: 'unauthorized' });
  });

  it('rejects viewers and members on update with 403', async () => {
    for (const role of ['viewer', 'member'] as const) {
      const app = createApp(createTestDeps({ auth: fixedAuth(testPrincipal(role)) }));
      const res = await app.request('/api/v1/settings', patch({ dynamicDnsEnabled: true }));
      expect(res.status).toBe(403);
    }
  });

  it('caps API tokens by scope: a read token of an owner cannot update', async () => {
    const owner = testPrincipal('owner');
    const token = {
      kind: 'token' as const,
      user: owner.user,
      tokenId: 'tok_01ja53wvjvfk1sp7hz5965tvkz' as const,
      scopes: ['read' as const],
    };
    const app = createApp(createTestDeps({ auth: fixedAuth(token) }));
    expect((await app.request('/api/v1/settings', patch({ dynamicDnsEnabled: true }))).status).toBe(
      403,
    );
  });

  it('answers 403 to an API token of any scope that writes the notification target', async () => {
    const owner = testPrincipal('owner');
    const token = {
      kind: 'token' as const,
      user: owner.user,
      tokenId: 'tok_01ja53wvjvfk1sp7hz5965tvkz' as const,
      scopes: ['read' as const, 'write' as const, 'admin' as const],
    };
    const app = createApp(createTestDeps({ auth: fixedAuth(token) }));
    for (const body of [
      { notifyToken: 'tk_x' },
      { notifyUrl: 'https://ntfy.example.com/launchway' },
      { notifyToken: null },
    ]) {
      expect((await app.request('/api/v1/settings', patch(body))).status).toBe(403);
    }
  });

  it('answers 403 to a password session that writes the notification target', async () => {
    const app = createApp(createTestDeps({ auth: fixedAuth(testPrincipal('owner', 'password')) }));
    expect((await app.request('/api/v1/settings', patch({ notifyToken: 'tk_x' }))).status).toBe(
      403,
    );
  });

  it('validates the ntfy target: a topic URL without credentials, a token without whitespace', async () => {
    const app = createApp(createTestDeps({ auth: fixedAuth(testPrincipal('admin')) }));
    for (const body of [
      { notifyUrl: 'https://user:pw@ntfy.example.com/t' },
      { notifyUrl: 'https://ntfy.example.com' },
      { notifyUrl: 'https://ntfy.example.com/t?auth=x' },
      { notifyToken: 'two words' },
      { notifyToken: 'tökén' },
      { notifyUrl: 'http://ntfy.example.com/t', notifyToken: 'tk_x' },
      { notifyToken: '' },
    ]) {
      expect((await app.request('/api/v1/settings', patch(body))).status).toBe(400);
    }
  });

  it('validates the body for admins before touching the database', async () => {
    const app = createApp(createTestDeps({ auth: fixedAuth(testPrincipal('admin')) }));
    const res = await app.request(
      '/api/v1/settings',
      patch({ publicUrl: 'ftp://x', publicIpv4: '1.2.3.4' }),
    );
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { type: string; errors: { path: string }[] };
    expect(problem.type).toBe('validation-failed');
    expect(problem.errors.map((e) => e.path)).toEqual(expect.arrayContaining(['body.publicUrl']));
  });

  it('takes 1 to 8 checks at once per node', async () => {
    const app = createApp(createTestDeps({ auth: fixedAuth(testPrincipal('admin')) }));
    for (const checkConcurrency of [0, 9, 1.5, '2']) {
      const res = await app.request('/api/v1/settings', patch({ checkConcurrency }));
      expect(res.status).toBe(400);
      const problem = (await res.json()) as { errors: { path: string }[] };
      expect(problem.errors.map((e) => e.path)).toEqual(['body.checkConcurrency']);
    }
  });

  it('rejects malformed JSON with a problem document', async () => {
    const app = createApp(createTestDeps({ auth: fixedAuth(testPrincipal('admin')) }));
    const res = await app.request('/api/v1/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ status: 400 });
  });

  it('rejects an imageKeepPerApp of 0 and 11', async () => {
    const app = createApp(createTestDeps({ auth: fixedAuth(testPrincipal('admin')) }));
    for (const imageKeepPerApp of [0, 11]) {
      const res = await app.request('/api/v1/settings', patch({ imageKeepPerApp }));
      expect(res.status).toBe(400);
      const problem = (await res.json()) as { errors: { path: string }[] };
      expect(problem.errors.map((e) => e.path)).toEqual(['body.imageKeepPerApp']);
    }
  });

  it('accepts only one forward-auth form per request and validates the target', async () => {
    const app = createApp(createTestDeps({ auth: fixedAuth(testPrincipal('admin')) }));
    const target = {
      appId: 'app_01jbh8m4x2f8k9z0a1b2c3d4ea',
      service: 'oauth2-proxy',
      port: 4180,
      uri: '/oauth2/auth',
    };
    const both = await app.request(
      '/api/v1/settings',
      patch({ forwardAuthUrl: 'http://gate:4180/', forwardAuthTarget: target }),
    );
    expect(both.status).toBe(400);
    expect(await both.json()).toMatchObject({
      errors: [{ path: 'body.forwardAuthTarget', message: expect.stringMatching(/not both/) }],
    });
    const bad = await app.request(
      '/api/v1/settings',
      patch({ forwardAuthTarget: { ...target, service: 'caddy', uri: 'oauth2/auth' } }),
    );
    expect(bad.status).toBe(400);
    const problem = (await bad.json()) as { errors: { path: string }[] };
    expect(problem.errors.map((e) => e.path).sort()).toEqual([
      'body.forwardAuthTarget.service',
      'body.forwardAuthTarget.uri',
    ]);
  });
});
