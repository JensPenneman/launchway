import { describe, expect, it } from 'vitest';
import { generateId } from '../ids.js';
import {
  AGENT_TO_SERVER_TYPES,
  DeployMessage,
  DeployRetention,
  parseAgentToServerMessage,
  parseServerToAgentMessage,
  RemovePayload,
  SERVER_TO_AGENT_TYPES,
} from './messages.js';
import { AGENT_PROTOCOL_VERSION, isSupportedProtocolVersion } from './protocol.js';

const hello = {
  id: 'm-1',
  type: 'hello',
  payload: {
    protocolVersion: AGENT_PROTOCOL_VERSION,
    agentVersion: '0.1.0',
    hostname: 'nuc',
    platform: { os: 'linux', arch: 'arm64' },
    lanIp: '192.168.1.20',
    docker: null,
    dockerError: 'connect ENOENT /var/run/docker.sock',
  },
};

describe('agent protocol', () => {
  it('lists the message types of the specification (plus error, deployment.cancel and checks)', () => {
    expect([...AGENT_TO_SERVER_TYPES].sort()).toEqual(
      [
        'hello',
        'heartbeat',
        'deployment.progress',
        'deployment.log',
        'deployment.result',
        'app.status',
        'logs.chunk',
        'logs.end',
        'check.log',
        'check.result',
        'error',
      ].sort(),
    );
    expect([...SERVER_TO_AGENT_TYPES].sort()).toEqual(
      [
        'hello.ok',
        'deploy',
        'deployment.cancel',
        'stop',
        'remove',
        'status',
        'logs.start',
        'logs.stop',
        'check.run',
        'check.cancel',
        'error',
      ].sort(),
    );
  });

  it('parses a valid hello', () => {
    const result = parseAgentToServerMessage(JSON.stringify(hello));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message.type).toBe('hello');
  });

  it('accepts a hello without a LAN address (an agent that cannot detect one)', () => {
    const noLanIp = { ...hello, payload: { ...hello.payload, lanIp: null } };
    expect(parseAgentToServerMessage(JSON.stringify(noLanIp)).ok).toBe(true);
  });

  it('reports invalid JSON, envelopes and payloads with the request id when known', () => {
    expect(parseAgentToServerMessage('{nope')).toMatchObject({ ok: false, reason: 'invalid-json' });
    expect(parseAgentToServerMessage(JSON.stringify({ type: 'hello' }))).toMatchObject({
      ok: false,
      reason: 'invalid-envelope',
    });
    expect(
      parseAgentToServerMessage(
        JSON.stringify({ ...hello, payload: { ...hello.payload, protocolVersion: 0 } }),
      ),
    ).toMatchObject({ ok: false, reason: 'invalid-payload', id: 'm-1', type: 'hello' });
  });

  it('flags unknown types separately so they can be ignored (forward compatibility)', () => {
    expect(
      parseServerToAgentMessage(JSON.stringify({ id: 'x', type: 'future.thing', payload: {} })),
    ).toMatchObject({
      ok: false,
      reason: 'unknown-type',
      id: 'x',
      type: 'future.thing',
    });
  });

  it('accepts a complete deploy request and rejects unsafe refs', () => {
    const deploy = {
      id: 'req-1',
      type: 'deploy',
      payload: {
        deploymentId: generateId('dep'),
        app: { id: generateId('app'), slug: 'trail' },
        source: {
          cloneUrl: 'https://github.com/jenspenneman/trail.git',
          ref: 'v1.2.0',
          commitSha: '3f786850e387550fdab836ed7e6dc881de23001b',
          authorization: 'basic eC1hY2Nlc3MtdG9rZW46dG9rZW4=',
        },
        build: { kind: 'compose', composeFiles: ['compose.yaml'] },
        env: { DATABASE_URL: 'postgres://example' },
        routes: [{ service: 'web', port: 8080, alias: 'trail-web' }],
        network: { proxyNetwork: 'launchway-proxy', publishOnIp: null },
      },
    };
    expect(parseServerToAgentMessage(JSON.stringify(deploy)).ok).toBe(true);
    const unsafe = {
      ...deploy,
      payload: { ...deploy.payload, source: { ...deploy.payload.source, ref: '--upload-pack=x' } },
    };
    expect(DeployMessage.safeParse(unsafe).success).toBe(false);
    const insecure = {
      ...deploy,
      payload: {
        ...deploy.payload,
        source: { ...deploy.payload.source, cloneUrl: 'http://github.com/a/b.git' },
      },
    };
    expect(DeployMessage.safeParse(insecure).success).toBe(false);
  });

  it('defaults attach for older servers and carries platform variables in env', () => {
    const payload = {
      deploymentId: generateId('dep'),
      app: { id: generateId('app'), slug: 'login' },
      source: {
        cloneUrl: 'https://github.com/example/login.git',
        ref: 'v0.1.0',
        commitSha: '3f786850e387550fdab836ed7e6dc881de23001b',
        authorization: null,
      },
      build: { kind: 'compose', composeFiles: ['compose.yaml'] },
      env: { LAUNCHWAY_APP: 'login' },
      routes: [],
      network: { proxyNetwork: 'launchway-proxy', publishOnIp: null },
    };
    const legacy = DeployMessage.parse({ id: 'req-2', type: 'deploy', payload });
    expect(legacy.payload.attach).toEqual([]);
    expect(legacy.payload.env).toEqual({ LAUNCHWAY_APP: 'login' });
    const attached = DeployMessage.parse({
      id: 'req-3',
      type: 'deploy',
      payload: { ...payload, attach: [{ service: 'oauth2-proxy', alias: 'login-oauth2-proxy' }] },
    });
    expect(attached.payload.attach).toEqual([
      { service: 'oauth2-proxy', alias: 'login-oauth2-proxy' },
    ]);
    expect(
      DeployMessage.safeParse({
        id: 'req-4',
        type: 'deploy',
        payload: { ...payload, attach: [{ service: 'caddy', alias: 'login-caddy' }] },
      }).success,
    ).toBe(false);
  });

  it('checks protocol compatibility', () => {
    expect(isSupportedProtocolVersion(AGENT_PROTOCOL_VERSION)).toBe(true);
    expect(isSupportedProtocolVersion(AGENT_PROTOCOL_VERSION + 1)).toBe(false);
  });
});

describe('deployment.result failure reasons', () => {
  const failed = {
    id: 'req-1',
    type: 'deployment.result',
    payload: {
      deploymentId: generateId('dep'),
      outcome: 'failed',
      error: { code: 'internal-error', message: 'manifest unknown', retryable: true },
    },
  };

  it('accepts a classified reason and its absence (older agents)', () => {
    const withReason = parseAgentToServerMessage(
      JSON.stringify({ ...failed, payload: { ...failed.payload, reason: 'image-not-found' } }),
    );
    expect(withReason.ok && withReason.message.payload).toMatchObject({
      reason: 'image-not-found',
    });
    const without = parseAgentToServerMessage(JSON.stringify(failed));
    expect(without.ok).toBe(true);
  });

  it('rejects unknown reasons', () => {
    const parsed = parseAgentToServerMessage(
      JSON.stringify({ ...failed, payload: { ...failed.payload, reason: 'flaky' } }),
    );
    expect(parsed).toMatchObject({ ok: false, reason: 'invalid-payload' });
  });
});

describe('image retention parts of agent messages', () => {
  const deployPayload = {
    deploymentId: generateId('dep'),
    app: { id: generateId('app'), slug: 'trail' },
    source: {
      cloneUrl: 'https://github.com/jenspenneman/trail.git',
      ref: 'v1.2.0',
      commitSha: '3f786850e387550fdab836ed7e6dc881de23001b',
      authorization: null,
    },
    build: { kind: 'compose', composeFiles: ['compose.yaml'] },
    env: {},
    routes: [],
    network: { proxyNetwork: 'launchway-proxy', publishOnIp: null },
  };

  it('DeployRetention accepts a list up to keep and rejects a longer one, duplicates and wrong prefixes', () => {
    const keepDeploymentIds = [generateId('dep'), generateId('dep')];
    expect(DeployRetention.safeParse({ keep: 2, keepDeploymentIds }).success).toBe(true);
    expect(DeployRetention.safeParse({ keep: 1, keepDeploymentIds }).success).toBe(false);
    expect(
      DeployRetention.safeParse({
        keep: 2,
        keepDeploymentIds: [keepDeploymentIds[0], keepDeploymentIds[0]],
      }).success,
    ).toBe(false);
    expect(
      DeployRetention.safeParse({ keep: 2, keepDeploymentIds: [generateId('app')] }).success,
    ).toBe(false);
    expect(DeployRetention.safeParse({ keep: 2, keepDeploymentIds, extra: true }).success).toBe(
      false,
    );
  });

  it('a deploy payload without retention parses', () => {
    expect(
      DeployMessage.safeParse({ id: 'req-5', type: 'deploy', payload: deployPayload }).success,
    ).toBe(true);
  });

  it('a deploy payload with any retention value still parses', () => {
    for (const retention of [null, 'keep', 42, { keep: 0 }, { keep: 2, keepDeploymentIds: 'x' }]) {
      expect(
        DeployMessage.safeParse({
          id: 'req-6',
          type: 'deploy',
          payload: { ...deployPayload, retention },
        }).success,
      ).toBe(true);
    }
  });

  it('unknown top-level keys of a deploy payload are stripped', () => {
    const parsed = DeployMessage.parse({
      id: 'req-7',
      type: 'deploy',
      payload: { ...deployPayload, somethingNew: 1 },
    });
    expect(parsed.payload).not.toHaveProperty('somethingNew');
  });

  it('a remove payload with or without removeImages parses', () => {
    const remove = { appId: generateId('app'), slug: 'trail', removeVolumes: false };
    expect(RemovePayload.safeParse(remove).success).toBe(true);
    expect(RemovePayload.safeParse({ ...remove, removeImages: true }).success).toBe(true);
  });
});
