import { generateId } from '@launchway/contracts';
import { describe, expect, it } from 'vitest';
import { buildOverride, formatEnvFile, synthesizeCompose } from './compose-files.js';
import type { ComposeConfig } from './compose-policy.js';

const appId = generateId('app');
const deploymentId = generateId('dep');
const config = {
  services: {
    web: { networks: { default: null, back: null } },
    api: {},
    db: { networks: { back: null } },
  },
} as unknown as ComposeConfig;

const payload = (publishOnIp: string | null) => ({
  app: { id: appId, slug: 'trail' },
  deploymentId,
  routes: [
    { service: 'web', port: 8080, alias: 'trail-web' },
    { service: 'web', port: 9090, alias: 'trail-web' },
    { service: 'api', port: 3000, alias: 'trail-api' },
  ],
  network: { proxyNetwork: 'launchway-proxy', publishOnIp },
});

describe('buildOverride', () => {
  it('labels every service and attaches routed services to the proxy network', () => {
    const override = buildOverride(config, payload(null));
    expect(override).toEqual({
      services: {
        api: {
          labels: {
            'launchway.app': appId,
            'launchway.deployment': deploymentId,
            'launchway.service': 'api',
          },
          networks: { default: {}, 'launchway-proxy': { aliases: ['trail-api'] } },
        },
        db: {
          labels: {
            'launchway.app': appId,
            'launchway.deployment': deploymentId,
            'launchway.service': 'db',
          },
        },
        web: {
          labels: {
            'launchway.app': appId,
            'launchway.deployment': deploymentId,
            'launchway.service': 'web',
          },
          networks: { default: {}, back: {}, 'launchway-proxy': { aliases: ['trail-web'] } },
        },
      },
      networks: { 'launchway-proxy': { external: true, name: 'launchway-proxy' } },
    });
  });

  it('publishes routed ports on the LAN IP with ephemeral host ports off the edge node', () => {
    const override = buildOverride(config, payload('192.168.1.20')) as {
      services: Record<string, { ports?: unknown }>;
    };
    expect(override.services.web?.ports).toEqual([
      { target: 8080, host_ip: '192.168.1.20', protocol: 'tcp' },
      { target: 9090, host_ip: '192.168.1.20', protocol: 'tcp' },
    ]);
    expect(override.services.api?.ports).toEqual([
      { target: 3000, host_ip: '192.168.1.20', protocol: 'tcp' },
    ]);
    expect(override.services.db?.ports).toBeUndefined();
  });

  it('attaches attach-only services with their alias and never publishes them', () => {
    const override = buildOverride(config, {
      ...payload('192.168.1.20'),
      attach: [
        { service: 'web', alias: 'trail-web' },
        { service: 'db', alias: 'trail-db' },
        { service: 'missing', alias: 'trail-missing' },
      ],
    }) as { services: Record<string, { networks?: unknown; ports?: unknown }> };
    expect(override.services.db?.networks).toEqual({
      back: {},
      'launchway-proxy': { aliases: ['trail-db'] },
    });
    expect(override.services.db?.ports).toBeUndefined();
    // A routed service listed in attach too keeps one alias and its published ports.
    expect(override.services.web?.networks).toEqual({
      default: {},
      back: {},
      'launchway-proxy': { aliases: ['trail-web'] },
    });
    expect(override.services.web?.ports).toHaveLength(2);
    expect(override.services.missing).toBeUndefined();
  });

  it('labels the image of every service with a build section with app, deployment and service', () => {
    const built = {
      services: {
        web: { build: { context: '.' } },
        worker: { build: { context: './worker' }, networks: { default: null } },
      },
    } as unknown as ComposeConfig;
    const override = buildOverride(built, payload(null)) as {
      services: Record<string, { build?: unknown }>;
    };
    const imageLabels = (service: string) => ({
      'launchway.app': appId,
      'launchway.deployment': deploymentId,
      'launchway.service': service,
    });
    expect(override.services.web?.build).toEqual({ labels: imageLabels('web') });
    expect(override.services.worker?.build).toEqual({ labels: imageLabels('worker') });
  });

  it('adds no build key to a service that only has an image', () => {
    const mixed = {
      services: {
        api: { image: 'nginx:1.27' },
        web: { build: { context: '.' } },
      },
    } as unknown as ComposeConfig;
    const override = buildOverride(mixed, { ...payload(null), routes: [] }) as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(override.services.api).not.toHaveProperty('build');
    expect(override.services.api).toEqual({
      labels: {
        'launchway.app': appId,
        'launchway.deployment': deploymentId,
        'launchway.service': 'api',
      },
    });
    expect(override.services.web).toHaveProperty('build');
  });

  it('keeps the container labels as before', () => {
    const built = {
      services: { web: { build: { context: '.' } } },
    } as unknown as ComposeConfig;
    const override = buildOverride(built, payload(null)) as {
      services: Record<string, { labels: Record<string, string>; build: { labels: unknown } }>;
    };
    const web = override.services.web;
    expect(web?.labels).toEqual({
      'launchway.app': appId,
      'launchway.deployment': deploymentId,
      'launchway.service': 'web',
    });
    expect(web?.build.labels).toEqual(web?.labels);
  });
});

describe('synthesizeCompose', () => {
  it('builds one service from the Dockerfile and context', () => {
    expect(
      synthesizeCompose(
        { kind: 'dockerfile', dockerfile: 'docker/Dockerfile', context: '.' },
        '/ws/d',
      ),
    ).toEqual({
      services: {
        app: {
          build: { context: './.', dockerfile: '/ws/d/docker/Dockerfile' },
          env_file: [{ path: './.env', required: true }],
          restart: 'unless-stopped',
        },
      },
    });
  });
});

describe('formatEnvFile', () => {
  it('single-quotes plain values and escapes the rest in double quotes', () => {
    expect(
      formatEnvFile({
        PLAIN: 'p@ss $HOME "x" \\',
        QUOTE: "it's",
        MULTI: 'a\nb\r$X\\"',
        EMPTY: '',
      }),
    ).toBe(
      [
        "EMPTY=''",
        'MULTI="a\\nb\\r\\$X\\\\\\""',
        'PLAIN=\'p@ss $HOME "x" \\\'',
        'QUOTE="it\'s"',
        '',
      ].join('\n'),
    );
  });
});
