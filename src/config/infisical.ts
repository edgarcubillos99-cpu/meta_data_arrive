import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import * as tls from 'tls';
import { Logger } from '@nestjs/common';
import { InfisicalSDK } from '@infisical/sdk';
import * as dotenv from 'dotenv';

const DEFAULT_SECRET_PATH = '/';
const DEFAULT_TIMEOUT_SECONDS = 15;
const TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSE_VALUES = new Set(['false', '0', 'no', 'off']);
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InfisicalBootstrapConfig {
  clientId: string;
  clientSecret: string;
  projectId: string;
  projectIdentifierType: 'id' | 'slug';
  environment: string;
  secretPath: string;
  siteUrl: string;
  recursive: boolean;
  overrideEnv: boolean;
  timeoutSeconds: number;
  caCertPem?: string;
}

export interface InfisicalBootstrapMetadata {
  site_url: string;
  environment: string;
  secret_path: string;
  loaded: number;
  applied: number;
  skipped: number;
}

export interface InfisicalSecretItem {
  secretKey: string;
  secretValue: string;
}

export interface InfisicalLoggerLike {
  log(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface InfisicalBootstrapOptions {
  env?: NodeJS.ProcessEnv;
  loadDotEnv?: boolean;
  dotEnvPath?: string;
  logger?: InfisicalLoggerLike;
}

function readTrimmedEnv(
  env: NodeJS.ProcessEnv,
  ...keys: string[]
): { key: string; value: string } | undefined {
  for (const key of keys) {
    const raw = env[key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return { key, value: raw.trim() };
    }
  }
  return undefined;
}

function parseStrictBoolean(
  rawValue: string | undefined,
  varName: string,
  defaultValue: boolean,
): boolean {
  if (rawValue === undefined || rawValue.trim() === '') {
    return defaultValue;
  }

  const normalized = rawValue.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) {
    return true;
  }
  if (FALSE_VALUES.has(normalized)) {
    return false;
  }

  throw new Error(
    `Invalid boolean value for ${varName}: "${rawValue}". Expected true/false.`,
  );
}

function parsePositiveNumber(
  rawValue: string | undefined,
  varName: string,
  defaultValue: number,
): number {
  if (rawValue === undefined || rawValue.trim() === '') {
    return defaultValue;
  }

  const parsed = Number(rawValue.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid positive number for ${varName}: "${rawValue}". Expected a number greater than 0.`,
    );
  }

  return parsed;
}

function normalizeSiteUrl(rawDomain: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawDomain);
  } catch {
    throw new Error(
      `Invalid INFISICAL_DOMAIN URL: "${rawDomain}". Expected a valid http:// or https:// URL.`,
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid INFISICAL_DOMAIN protocol "${parsed.protocol}". Expected http:// or https://.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error('INFISICAL_DOMAIN must not contain embedded credentials.');
  }

  let normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (normalizedPath.endsWith('/api')) {
    normalizedPath = normalizedPath.slice(0, -'/api'.length);
  }

  return `${parsed.origin}${normalizedPath}`;
}

function normalizeSecretPath(rawPath: string | undefined): string {
  if (!rawPath || rawPath.trim() === '') {
    return DEFAULT_SECRET_PATH;
  }

  const trimmed = rawPath.trim();
  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (withLeadingSlash.length > 1) {
    return withLeadingSlash.replace(/\/+$/, '');
  }
  return withLeadingSlash;
}

function loadCustomCaCerts(env: NodeJS.ProcessEnv): string | undefined {
  const certs: string[] = [];

  const certPath = readTrimmedEnv(env, 'INFISICAL_CA_CERT_PATH')?.value;
  if (certPath) {
    let fileContent: string;
    try {
      fileContent = fs.readFileSync(certPath, 'utf8').trim();
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to read INFISICAL_CA_CERT_PATH (${certPath}): ${reason}`,
      );
    }

    if (!fileContent.includes('-----BEGIN CERTIFICATE-----')) {
      throw new Error(
        `Invalid PEM certificate in INFISICAL_CA_CERT_PATH (${certPath}).`,
      );
    }
    certs.push(fileContent);
  }

  const inlineCertRaw = readTrimmedEnv(env, 'INFISICAL_CA_CERT')?.value;
  if (inlineCertRaw) {
    const normalizedInline = inlineCertRaw.replace(/\\n/g, '\n').trim();
    if (!normalizedInline.includes('-----BEGIN CERTIFICATE-----')) {
      throw new Error(
        'Invalid PEM certificate in INFISICAL_CA_CERT. Expected PEM format.',
      );
    }
    certs.push(normalizedInline);
  }

  return certs.length > 0 ? certs.join('\n') : undefined;
}

export function resolveInfisicalConfig(
  env: NodeJS.ProcessEnv = process.env,
): InfisicalBootstrapConfig {
  const enabledRaw = env.INFISICAL_ENABLED;
  if (enabledRaw !== undefined && enabledRaw.trim() !== '') {
    const normalized = enabledRaw.trim().toLowerCase();
    if (FALSE_VALUES.has(normalized)) {
      throw new Error(
        `Infisical is mandatory and cannot be disabled (INFISICAL_ENABLED=${enabledRaw.trim()}). Remove INFISICAL_ENABLED=false and provide valid INFISICAL_* credentials.`,
      );
    }
    if (!TRUE_VALUES.has(normalized)) {
      throw new Error(
        `Invalid INFISICAL_ENABLED value "${enabledRaw.trim()}". Infisical is mandatory and cannot be disabled.`,
      );
    }
  }

  const clientIdEntry = readTrimmedEnv(env, 'INFISICAL_CLIENT_ID');
  const clientSecretEntry = readTrimmedEnv(env, 'INFISICAL_CLIENT_SECRET');
  const projectEntry = readTrimmedEnv(
    env,
    'INFISICAL_PROJECT_ID',
    'INFISICAL_PROJECT_SLUG',
  );
  const envEntry = readTrimmedEnv(
    env,
    'INFISICAL_ENV',
    'INFISICAL_ENVIRONMENT',
  );
  const domainEntry = readTrimmedEnv(env, 'INFISICAL_DOMAIN');

  const missing: string[] = [];
  if (!clientIdEntry) missing.push('INFISICAL_CLIENT_ID');
  if (!clientSecretEntry) missing.push('INFISICAL_CLIENT_SECRET');
  if (!projectEntry) {
    missing.push('INFISICAL_PROJECT_ID (or INFISICAL_PROJECT_SLUG)');
  }
  if (!envEntry) missing.push('INFISICAL_ENV (or INFISICAL_ENVIRONMENT)');
  if (!domainEntry) missing.push('INFISICAL_DOMAIN');

  if (missing.length > 0) {
    throw new Error(
      `Missing mandatory Infisical bootstrap variable(s): ${missing.join(', ')}. Infisical is mandatory and cannot fall back to .env.`,
    );
  }

  const secretPathEntry = readTrimmedEnv(
    env,
    'INFISICAL_PATH',
    'INFISICAL_SECRET_PATH',
  );

  const siteUrl = normalizeSiteUrl(domainEntry!.value);
  const secretPath = normalizeSecretPath(secretPathEntry?.value);
  const recursive = parseStrictBoolean(
    env.INFISICAL_RECURSIVE,
    'INFISICAL_RECURSIVE',
    false,
  );
  const overrideEnv = parseStrictBoolean(
    env.INFISICAL_OVERRIDE_ENV,
    'INFISICAL_OVERRIDE_ENV',
    true,
  );
  const timeoutSeconds = parsePositiveNumber(
    env.INFISICAL_TIMEOUT_SECONDS,
    'INFISICAL_TIMEOUT_SECONDS',
    DEFAULT_TIMEOUT_SECONDS,
  );
  const caCertPem = loadCustomCaCerts(env);

  const projectIdentifierType: 'id' | 'slug' =
    projectEntry!.key === 'INFISICAL_PROJECT_SLUG' &&
    !UUID_REGEX.test(projectEntry!.value)
      ? 'slug'
      : 'id';

  return {
    clientId: clientIdEntry!.value,
    clientSecret: clientSecretEntry!.value,
    projectId: projectEntry!.value,
    projectIdentifierType,
    environment: envEntry!.value,
    secretPath,
    siteUrl,
    recursive,
    overrideEnv,
    timeoutSeconds,
    caCertPem,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sanitizeInfisicalError(
  error: unknown,
  secretsToRedact: string[] = [],
): Error {
  let message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Unknown Infisical error';

  // Redact explicit sensitive values
  for (const secret of secretsToRedact) {
    if (secret && secret.length > 0) {
      message = message.replace(
        new RegExp(escapeRegExp(secret), 'g'),
        '[REDACTED]',
      );
    }
  }

  // Redact bearer tokens, JWTs, and serialized clientSecret/accessToken fields
  message = message
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      '[REDACTED]',
    )
    .replace(
      /("?(?:clientSecret|client_secret|accessToken|access_token)"?\s*[:=]\s*"?)([^",\s}]+)("?)/gi,
      '$1[REDACTED]$3',
    );

  return new Error(message);
}

export function applyInfisicalSecrets(
  secrets: InfisicalSecretItem[],
  targetEnv: NodeJS.ProcessEnv,
  overrideEnv: boolean,
): { loaded: number; applied: number; skipped: number } {
  const loaded = secrets.length;
  let applied = 0;
  let skipped = 0;

  for (const item of secrets) {
    const key = item.secretKey;
    const value = item.secretValue ?? '';

    // Never overwrite INFISICAL_* bootstrap keys
    if (!key || key.startsWith('INFISICAL_')) {
      skipped += 1;
      continue;
    }

    const existing = targetEnv[key];
    const hasExistingValue = existing !== undefined && existing !== '';
    const isIncomingEmpty = value === '';

    // Never overwrite an existing variable with an empty value from Infisical
    if (isIncomingEmpty && existing !== undefined) {
      skipped += 1;
      continue;
    }

    // With overrideEnv=false, preserve existing non-empty local overrides
    if (!overrideEnv && hasExistingValue) {
      skipped += 1;
      continue;
    }

    targetEnv[key] = value;
    applied += 1;
  }

  return { loaded, applied, skipped };
}

function mergeSecretsAndImports(
  secrets: InfisicalSecretItem[] = [],
  imports: Array<{ secrets?: InfisicalSecretItem[] }> = [],
): InfisicalSecretItem[] {
  const merged = new Map<string, string>();

  // Direct secrets take highest precedence
  for (const secret of secrets) {
    if (secret.secretKey && !merged.has(secret.secretKey)) {
      merged.set(secret.secretKey, secret.secretValue ?? '');
    }
  }

  // Imported secrets fill remaining keys without overriding direct secrets
  for (const importedGroup of imports) {
    for (const secret of importedGroup.secrets ?? []) {
      if (secret.secretKey && !merged.has(secret.secretKey)) {
        merged.set(secret.secretKey, secret.secretValue ?? '');
      }
    }
  }

  return Array.from(merged.entries()).map(([secretKey, secretValue]) => ({
    secretKey,
    secretValue,
  }));
}

function headersInitToRecord(
  headersInit: HeadersInit | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headersInit) return result;

  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }

  if (Array.isArray(headersInit)) {
    for (const [key, value] of headersInit) {
      result[key] = value;
    }
    return result;
  }

  for (const [key, value] of Object.entries(headersInit)) {
    if (value !== undefined) {
      result[key] = String(value);
    }
  }
  return result;
}

async function fetchWithCustomCa(
  url: URL,
  init: RequestInit | undefined,
  caCertPem: string,
  signal: AbortSignal,
): Promise<Response> {
  const isHttps = url.protocol === 'https:';
  const headers = headersInitToRecord(init?.headers);
  const method = init?.method ?? 'GET';

  let bodyBuffer: Buffer | undefined;
  if (typeof init?.body === 'string') {
    bodyBuffer = Buffer.from(init.body, 'utf8');
  } else if (init?.body instanceof Uint8Array) {
    bodyBuffer = Buffer.from(init.body);
  } else if (init?.body instanceof URLSearchParams) {
    bodyBuffer = Buffer.from(init.body.toString(), 'utf8');
  }

  if (bodyBuffer && !headers['Content-Length'] && !headers['content-length']) {
    headers['Content-Length'] = String(bodyBuffer.byteLength);
  }

  const ca = [...tls.rootCertificates, caCertPem];

  return await new Promise<Response>((resolve, reject) => {
    const requestOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      ...(isHttps ? { ca, rejectUnauthorized: true } : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(requestOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(
          typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk,
        );
      });
      res.on('end', () => {
        cleanupAbort();
        const responseHeaders = new Headers();
        for (const [headerKey, headerVal] of Object.entries(res.headers)) {
          if (Array.isArray(headerVal)) {
            for (const item of headerVal) {
              responseHeaders.append(headerKey, item);
            }
          } else if (headerVal !== undefined) {
            responseHeaders.set(headerKey, headerVal);
          }
        }
        const status = res.statusCode ?? 500;
        const body = Buffer.concat(chunks);
        resolve(
          new Response(status === 204 ? null : body, {
            status,
            statusText: res.statusMessage ?? '',
            headers: responseHeaders,
          }),
        );
      });
      res.on('error', (err) => {
        cleanupAbort();
        reject(err);
      });
    });

    const onAbort = () => {
      req.destroy(new Error('Infisical request aborted'));
    };

    const cleanupAbort = () => {
      signal.removeEventListener('abort', onAbort);
    };

    if (signal.aborted) {
      req.destroy(new Error('Infisical request aborted'));
      reject(new Error('Infisical request aborted'));
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });

    req.on('error', (err) => {
      cleanupAbort();
      reject(err);
    });

    if (bodyBuffer) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

function createScopedFetch(
  originalFetch: typeof globalThis.fetch,
  config: InfisicalBootstrapConfig,
  overallController: AbortController,
): typeof globalThis.fetch {
  const siteOrigin = new URL(config.siteUrl).origin;

  return async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const targetUrl = new URL(rawUrl);
    if (targetUrl.origin !== siteOrigin) {
      return originalFetch(input, init);
    }

    // If overall timeout already fired, return HTTP 408 immediately so SDK retry loop stops with zero sleep timers
    if (overallController.signal.aborted) {
      return new Response(JSON.stringify({ message: 'Request timed out' }), {
        status: 408,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Support INFISICAL_PROJECT_SLUG when a non-UUID project slug is provided
    if (
      config.projectIdentifierType === 'slug' &&
      targetUrl.pathname.endsWith('/api/v3/secrets/raw') &&
      targetUrl.searchParams.get('workspaceId') === config.projectId
    ) {
      targetUrl.searchParams.delete('workspaceId');
      targetUrl.searchParams.set('workspaceSlug', config.projectId);
    }

    const requestController = new AbortController();
    const forwardOverallAbort = () => requestController.abort();
    const forwardInitAbort = () => requestController.abort();

    overallController.signal.addEventListener('abort', forwardOverallAbort, {
      once: true,
    });
    if (init?.signal) {
      if (init.signal.aborted) {
        requestController.abort();
      } else {
        init.signal.addEventListener('abort', forwardInitAbort, { once: true });
      }
    }

    try {
      if (config.caCertPem) {
        return await fetchWithCustomCa(
          targetUrl,
          init,
          config.caCertPem,
          requestController.signal,
        );
      }

      return await originalFetch(targetUrl.toString(), {
        ...init,
        signal: requestController.signal,
      });
    } catch (error: unknown) {
      if (overallController.signal.aborted) {
        return new Response(JSON.stringify({ message: 'Request timed out' }), {
          status: 408,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw error;
    } finally {
      overallController.signal.removeEventListener(
        'abort',
        forwardOverallAbort,
      );
      if (init?.signal) {
        init.signal.removeEventListener('abort', forwardInitAbort);
      }
    }
  };
}

export async function bootstrapInfisical(
  options: InfisicalBootstrapOptions = {},
): Promise<InfisicalBootstrapMetadata> {
  const targetEnv = options.env ?? process.env;
  const loadDotEnv = options.loadDotEnv ?? true;
  const logger = options.logger ?? new Logger('InfisicalBootstrap');

  if (loadDotEnv) {
    const dotEnvPath =
      options.dotEnvPath ?? path.resolve(process.cwd(), '.env');
    if (fs.existsSync(dotEnvPath)) {
      const parsed = dotenv.parse(fs.readFileSync(dotEnvPath, 'utf8'));
      for (const [key, value] of Object.entries(parsed)) {
        if (targetEnv[key] === undefined) {
          targetEnv[key] = value;
        }
      }
    }
  }

  const config = resolveInfisicalConfig(targetEnv);
  const secretsToRedact = [config.clientSecret];

  const overallController = new AbortController();
  let timedOut = false;
  let timeoutHandle: NodeJS.Timeout | undefined;
  const originalFetch = globalThis.fetch;

  const timeoutMs = Math.max(1, Math.round(config.timeoutSeconds * 1000));

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      overallController.abort();
      reject(
        new Error(
          `Infisical bootstrap timed out after ${config.timeoutSeconds}s while contacting ${config.siteUrl}`,
        ),
      );
    }, timeoutMs);
    if (typeof timeoutHandle.unref === 'function') {
      timeoutHandle.unref();
    }
  });

  globalThis.fetch = createScopedFetch(
    originalFetch,
    config,
    overallController,
  );

  const sdkWork = async (): Promise<InfisicalSecretItem[]> => {
    const client = new InfisicalSDK({ siteUrl: config.siteUrl });

    await client.auth().universalAuth.login({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
    });

    const accessToken = client.auth().getAccessToken();
    if (accessToken) {
      secretsToRedact.push(accessToken);
    }

    const response = await client.secrets().listSecrets({
      environment: config.environment,
      projectId: config.projectId,
      secretPath: config.secretPath,
      recursive: config.recursive,
      expandSecretReferences: true,
      includeImports: true,
      attachToProcessEnv: false,
    });

    return mergeSecretsAndImports(response.secrets, response.imports);
  };

  const sdkPromise = sdkWork();
  // Prevent unhandled rejection if timeoutPromise wins the race
  sdkPromise.catch(() => undefined);

  let resolvedSecrets: InfisicalSecretItem[];
  try {
    resolvedSecrets = await Promise.race([sdkPromise, timeoutPromise]);
  } catch (error: unknown) {
    if (timedOut) {
      throw new Error(
        `Infisical bootstrap timed out after ${config.timeoutSeconds}s while contacting ${config.siteUrl}`,
      );
    }
    throw sanitizeInfisicalError(
      new Error(
        `Failed to load secrets from Infisical (${config.siteUrl}, env=${config.environment}, path=${config.secretPath}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
      secretsToRedact,
    );
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    globalThis.fetch = originalFetch;
  }

  const { loaded, applied, skipped } = applyInfisicalSecrets(
    resolvedSecrets,
    targetEnv,
    config.overrideEnv,
  );

  const metadata: InfisicalBootstrapMetadata = {
    site_url: config.siteUrl,
    environment: config.environment,
    secret_path: config.secretPath,
    loaded,
    applied,
    skipped,
  };

  logger.log(
    `Infisical secrets loaded: site_url=${metadata.site_url} environment=${metadata.environment} secret_path=${metadata.secret_path} loaded=${metadata.loaded} applied=${metadata.applied} skipped=${metadata.skipped}`,
  );

  return metadata;
}
