import {
  CheckConcurrency,
  CheckCpus,
  CheckMemoryMb,
  CheckPidsLimit,
  CheckQueueLimit,
} from './checks.js';
import {
  Email,
  Hostname,
  HttpUrl,
  Port,
  PublicUrl,
  RoutableServiceName,
  Timestamp,
} from './common.js';
import { AppId, NodeId } from './ids.js';
import { z } from './zod.js';

/** Request URI sent to a forward-auth target: an absolute path with an optional query. */
export const ForwardAuthUri = z
  .string()
  .max(2048)
  .regex(
    /^\/[^\s"'`{}#\\]*$/,
    'Must be an absolute path such as /oauth2/auth (no spaces or braces)',
  )
  .openapi({ example: '/oauth2/auth' });

/**
 * Forward-auth gate run as a service of a Launchway app. The edge reaches it by its network alias
 * (`<slug>-<service>`) on the proxy network: `http://<alias>:<port>` with `uri`.
 */
export const ForwardAuthTarget = z
  .strictObject({
    appId: AppId,
    service: RoutableServiceName,
    port: Port,
    uri: ForwardAuthUri.default('/'),
  })
  .openapi('ForwardAuthTarget', {
    description: 'A service of a Launchway app that answers forward-auth requests',
  });
export type ForwardAuthTarget = z.infer<typeof ForwardAuthTarget>;

/** Upper bound of open previews (per app or in total); 0 turns previews off. */
export const PreviewLimit = z.number().int().min(0).max(100);

/** ntfy topic URL (`https://ntfy.example.com/launchway`): no credentials or fragment. */
export const NotifyUrl = HttpUrl.regex(
  /^https?:\/\/[^/?#@\s]+(?::\d+)?\/[^?#\s]+$/,
  'Must be a topic URL such as https://ntfy.example.com/launchway (no credentials, query or fragment)',
).max(2048);

/** Access token of the ntfy server; write-only. */
export const NotifyToken = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\x21-\x7e]+$/, 'Must be printable ASCII without spaces (it travels in a header)');

/** Largest image keep count per app that the platform accepts. */
export const MAX_IMAGE_KEEP_PER_APP = 10;
/** Image keep count per app when the setting was never changed. */
export const DEFAULT_IMAGE_KEEP_PER_APP = 2;

/** How many of an app's newest successful production deployments the image cleanup spares on a node. */
export const ImageKeepPerApp = z.number().int().min(1).max(MAX_IMAGE_KEEP_PER_APP).openapi({
  description:
    "How many of an app's newest successful production deployments the image cleanup spares on a node; it removes the images it built for older ones (after a deployment; before a build it spares one more). The engine may remove a replaced image by itself sooner. Previews are not counted; their images are removed when they close. Needs agents of this version",
  example: DEFAULT_IMAGE_KEEP_PER_APP,
});
export type ImageKeepPerApp = z.infer<typeof ImageKeepPerApp>;

/** Platform settings (a single record). */
export const Settings = z
  .object({
    publicUrl: PublicUrl.nullable().openapi({ description: 'Origin of the platform UI/API' }),
    effectivePublicUrl: PublicUrl.nullable().openapi({
      description: 'publicUrl after applying the LAUNCHWAY_PUBLIC_URL override (read-only)',
    }),
    acmeEmail: Email.nullable().openapi({ description: "Let's Encrypt account e-mail" }),
    anchorHostname: Hostname.nullable().openapi({
      description: 'Host name whose A record tracks the public IPv4 (dynamic DNS)',
    }),
    dynamicDnsEnabled: z.boolean(),
    publicIpv4: z
      .ipv4()
      .nullable()
      .openapi({ description: 'Last detected public IPv4 (read-only)' }),
    publicIpv4CheckedAt: Timestamp.nullable(),
    forwardAuthUrl: HttpUrl.nullable().openapi({
      description:
        'External forward-auth endpoint used by protected routes (Caddy forward_auth). At most one of forwardAuthUrl and forwardAuthTarget is set.',
      example: 'http://gate-proxy:4180/oauth2/auth',
    }),
    forwardAuthTarget: ForwardAuthTarget.nullable().openapi({
      description:
        'Forward-auth gate run as a Launchway app service. At most one of forwardAuthUrl and forwardAuthTarget is set.',
    }),
    edgeNodeId: NodeId.nullable().openapi({ description: 'Node that runs Caddy' }),
    previewBaseDomain: Hostname.nullable().openapi({
      description:
        'Domain below which previews get their host names ({base} of the host template); must lie in a managed DNS zone',
      example: 'preview.example.com',
    }),
    previewMaxPerApp: PreviewLimit.openapi({ description: 'Open previews allowed per app' }),
    previewMaxTotal: PreviewLimit.openapi({ description: 'Open previews allowed in total' }),
    checkMemoryMb: CheckMemoryMb,
    checkCpus: CheckCpus,
    checkPidsLimit: CheckPidsLimit,
    checkConcurrency: CheckConcurrency,
    checkMaxQueuedPerApp: CheckQueueLimit.openapi({
      description:
        'Queued check runs an app may hold; runs beyond it end at once with error, reason queue-full',
      example: 30,
    }),
    checkMaxQueuedPerNode: CheckQueueLimit.openapi({
      description:
        'Queued check runs a node may hold, all apps together; runs beyond it end at once with error, reason queue-full',
      example: 100,
    }),
    imageKeepPerApp: ImageKeepPerApp,
    notifyUrlSet: z.boolean().openapi({
      description:
        'Whether an ntfy topic URL is stored; the URL is write-only because the topic name can be the secret (read-only)',
    }),
    notifyTokenSet: z.boolean().openapi({
      description: 'Whether an ntfy access token is stored; the token is write-only (read-only)',
    }),
    updatedAt: Timestamp,
  })
  .openapi('Settings');
export type Settings = z.infer<typeof Settings>;

/** Partial update; `null` clears a value. Read-only fields are rejected. */
export const UpdateSettingsInput = z
  .strictObject({
    publicUrl: PublicUrl.nullable().optional(),
    acmeEmail: Email.nullable().optional(),
    anchorHostname: Hostname.nullable().optional(),
    dynamicDnsEnabled: z.boolean().optional(),
    forwardAuthUrl: HttpUrl.nullable().optional(),
    forwardAuthTarget: ForwardAuthTarget.nullable().optional(),
    edgeNodeId: NodeId.nullable().optional(),
    previewBaseDomain: Hostname.nullable().optional(),
    previewMaxPerApp: PreviewLimit.optional(),
    previewMaxTotal: PreviewLimit.optional(),
    checkMemoryMb: CheckMemoryMb.optional(),
    checkCpus: CheckCpus.optional(),
    checkPidsLimit: CheckPidsLimit.optional(),
    checkConcurrency: CheckConcurrency.optional(),
    checkMaxQueuedPerApp: CheckQueueLimit.optional(),
    checkMaxQueuedPerNode: CheckQueueLimit.optional(),
    imageKeepPerApp: ImageKeepPerApp.optional(),
    notifyUrl: NotifyUrl.nullable().optional(),
    notifyToken: NotifyToken.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one setting')
  .refine((v) => !(v.notifyToken && v.notifyUrl?.startsWith('http:')), {
    message: 'A token needs an https notifyUrl',
    path: ['notifyUrl'],
  })
  .refine((v) => !(v.forwardAuthUrl && v.forwardAuthTarget), {
    message: 'Set either forwardAuthUrl or forwardAuthTarget, not both',
    path: ['forwardAuthTarget'],
  })
  .openapi('UpdateSettingsInput');
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsInput>;

export const SETTINGS_HINT_CODES = ['redeploy-required', 'gate-unreachable'] as const;

/** Follow-up the caller has to take after a settings change. */
export const SettingsHint = z
  .object({
    code: z.enum(SETTINGS_HINT_CODES).openapi({
      description:
        'redeploy-required: the app must be (re)deployed before the edge can reach the gate service; gate-unreachable: the edge cannot reach the gate as configured',
    }),
    appId: AppId.nullable(),
    message: z.string(),
  })
  .openapi('SettingsHint');
export type SettingsHint = z.infer<typeof SettingsHint>;

/** `PATCH /settings` answer: the settings plus follow-up hints. */
export const UpdateSettingsResult = Settings.extend({
  hints: z.array(SettingsHint),
}).openapi('UpdateSettingsResult');
export type UpdateSettingsResult = z.infer<typeof UpdateSettingsResult>;
