import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';
import {
  applyInfisicalSecrets,
  bootstrapInfisical,
  resolveInfisicalConfig,
  sanitizeInfisicalError,
} from './infisical';
import { validate } from './env.validation';

interface MockServerContext {
  server: http.Server;
  baseUrl: string;
  requests: Array<{
    method: string;
    url: string;
    authorization?: string;
    body?: string;
  }>;
}

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
  ) => void,
): Promise<MockServerContext> {
  const requests: MockServerContext['requests'] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        authorization: req.headers.authorization,
        body,
      });
      handler(req, res, body);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
  };
}

async function stopMockServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function buildValidEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    INFISICAL_CLIENT_ID: 'test-client-id',
    INFISICAL_CLIENT_SECRET: 'super-secret-client-credential-999',
    INFISICAL_PROJECT_ID: '11111111-2222-3333-4444-555555555555',
    INFISICAL_ENV: 'dev',
    INFISICAL_PATH: '/',
    INFISICAL_DOMAIN: 'http://127.0.0.1:8088',
    ...overrides,
  };
}

describe('Infisical Bootstrap Module', () => {
  describe('resolveInfisicalConfig', () => {
    it('fails fast when mandatory bootstrap variables are missing (no cloud fallback)', () => {
      expect(() => resolveInfisicalConfig({})).toThrow(
        /Missing mandatory Infisical bootstrap variable\(s\):.*INFISICAL_CLIENT_ID.*INFISICAL_CLIENT_SECRET.*INFISICAL_PROJECT_ID.*INFISICAL_ENV.*INFISICAL_DOMAIN/,
      );
    });

    it('rejects INFISICAL_ENABLED=false and other falsy variants explicitly', () => {
      for (const falsy of ['false', 'FALSE', '0', 'no', 'off']) {
        expect(() =>
          resolveInfisicalConfig(buildValidEnv({ INFISICAL_ENABLED: falsy })),
        ).toThrow(/Infisical is mandatory and cannot be disabled/);
      }
    });

    it('rejects invalid INFISICAL_ENABLED values', () => {
      expect(() =>
        resolveInfisicalConfig(buildValidEnv({ INFISICAL_ENABLED: 'maybe' })),
      ).toThrow(/Invalid INFISICAL_ENABLED/);
    });

    it('accepts INFISICAL_ENABLED=true and applies expected defaults', () => {
      const config = resolveInfisicalConfig(
        buildValidEnv({
          INFISICAL_ENABLED: 'true',
          INFISICAL_PATH: undefined,
        }),
      );

      expect(config.secretPath).toBe('/');
      expect(config.recursive).toBe(false);
      expect(config.overrideEnv).toBe(true);
      expect(config.timeoutSeconds).toBe(15);
      expect(config.siteUrl).toBe('http://127.0.0.1:8088');
      expect(config.projectIdentifierType).toBe('id');
    });

    it('supports standardized aliases INFISICAL_PROJECT_SLUG, INFISICAL_ENVIRONMENT, INFISICAL_SECRET_PATH', () => {
      const config = resolveInfisicalConfig({
        INFISICAL_CLIENT_ID: 'cid',
        INFISICAL_CLIENT_SECRET: 'csec',
        INFISICAL_PROJECT_SLUG: 'meta-data-arrive-slug',
        INFISICAL_ENVIRONMENT: 'prod',
        INFISICAL_SECRET_PATH: '/services/meta/',
        INFISICAL_DOMAIN: 'https://infisical.internal.example/api/',
        INFISICAL_RECURSIVE: 'true',
        INFISICAL_OVERRIDE_ENV: 'false',
        INFISICAL_TIMEOUT_SECONDS: '20',
      });

      expect(config.projectId).toBe('meta-data-arrive-slug');
      expect(config.projectIdentifierType).toBe('slug');
      expect(config.environment).toBe('prod');
      expect(config.secretPath).toBe('/services/meta');
      expect(config.siteUrl).toBe('https://infisical.internal.example');
      expect(config.recursive).toBe(true);
      expect(config.overrideEnv).toBe(false);
      expect(config.timeoutSeconds).toBe(20);
    });

    it('rejects invalid INFISICAL_DOMAIN, booleans, and timeouts', () => {
      expect(() =>
        resolveInfisicalConfig(
          buildValidEnv({ INFISICAL_DOMAIN: 'not-a-valid-url' }),
        ),
      ).toThrow(/Invalid INFISICAL_DOMAIN URL/);

      expect(() =>
        resolveInfisicalConfig(
          buildValidEnv({ INFISICAL_DOMAIN: 'ftp://infisical.internal' }),
        ),
      ).toThrow(/Invalid INFISICAL_DOMAIN protocol/);

      expect(() =>
        resolveInfisicalConfig(
          buildValidEnv({ INFISICAL_RECURSIVE: 'invalid' }),
        ),
      ).toThrow(/Invalid boolean value for INFISICAL_RECURSIVE/);

      expect(() =>
        resolveInfisicalConfig(
          buildValidEnv({ INFISICAL_TIMEOUT_SECONDS: '-5' }),
        ),
      ).toThrow(/Invalid positive number for INFISICAL_TIMEOUT_SECONDS/);
    });

    it('loads and validates INFISICAL_CA_CERT and INFISICAL_CA_CERT_PATH', () => {
      const fakePem =
        '-----BEGIN CERTIFICATE-----\\nMIIBtest\\n-----END CERTIFICATE-----';
      const configInline = resolveInfisicalConfig(
        buildValidEnv({ INFISICAL_CA_CERT: fakePem }),
      );
      expect(configInline.caCertPem).toContain('-----BEGIN CERTIFICATE-----');
      expect(configInline.caCertPem).toContain('\nMIIBtest\n');

      const tmpFile = path.join(os.tmpdir(), `infisical-ca-${Date.now()}.pem`);
      fs.writeFileSync(
        tmpFile,
        '-----BEGIN CERTIFICATE-----\nMIIBfile\n-----END CERTIFICATE-----\n',
      );
      try {
        const configPath = resolveInfisicalConfig(
          buildValidEnv({ INFISICAL_CA_CERT_PATH: tmpFile }),
        );
        expect(configPath.caCertPem).toContain('MIIBfile');
      } finally {
        fs.unlinkSync(tmpFile);
      }

      expect(() =>
        resolveInfisicalConfig(
          buildValidEnv({ INFISICAL_CA_CERT: 'not-a-pem' }),
        ),
      ).toThrow(/Invalid PEM certificate in INFISICAL_CA_CERT/);

      expect(() =>
        resolveInfisicalConfig(
          buildValidEnv({
            INFISICAL_CA_CERT_PATH: '/nonexistent/path/ca.pem',
          }),
        ),
      ).toThrow(/Failed to read INFISICAL_CA_CERT_PATH/);
    });
  });

  describe('applyInfisicalSecrets precedence', () => {
    it('overrides existing local values with non-empty Infisical values when INFISICAL_OVERRIDE_ENV=true', () => {
      const targetEnv: NodeJS.ProcessEnv = {
        PORT: '9999',
        META_VERIFY_TOKEN: 'local-placeholder',
        KEEP_LOCAL_IF_EMPTY: 'existing-value',
        INFISICAL_DOMAIN: 'http://127.0.0.1:8088',
      };

      const stats = applyInfisicalSecrets(
        [
          { secretKey: 'PORT', secretValue: '3000' },
          { secretKey: 'META_VERIFY_TOKEN', secretValue: 'from-infisical' },
          { secretKey: 'KEEP_LOCAL_IF_EMPTY', secretValue: '' },
          { secretKey: 'NEW_EMPTY_PLACEHOLDER', secretValue: '' },
          {
            secretKey: 'INFISICAL_DOMAIN',
            secretValue: 'https://evil.example',
          },
          { secretKey: 'INFISICAL_ENV', secretValue: 'hijacked' },
        ],
        targetEnv,
        true,
      );

      expect(targetEnv.PORT).toBe('3000');
      expect(targetEnv.META_VERIFY_TOKEN).toBe('from-infisical');
      expect(targetEnv.KEEP_LOCAL_IF_EMPTY).toBe('existing-value');
      expect(targetEnv.NEW_EMPTY_PLACEHOLDER).toBe('');
      expect(targetEnv.INFISICAL_DOMAIN).toBe('http://127.0.0.1:8088');
      expect(targetEnv.INFISICAL_ENV).toBeUndefined();
      expect(stats).toEqual({ loaded: 6, applied: 3, skipped: 3 });
    });

    it('preserves local non-empty overrides and fills missing/empty vars when INFISICAL_OVERRIDE_ENV=false', () => {
      const targetEnv: NodeJS.ProcessEnv = {
        PORT: '4000',
        EMPTY_LOCAL: '',
        INFISICAL_CLIENT_ID: 'keep-me',
      };

      const stats = applyInfisicalSecrets(
        [
          { secretKey: 'PORT', secretValue: '3000' },
          { secretKey: 'EMPTY_LOCAL', secretValue: 'filled-from-infisical' },
          { secretKey: 'RABBITMQ_URI', secretValue: 'amqp://broker:5672' },
          {
            secretKey: 'INFISICAL_CLIENT_ID',
            secretValue: 'overwrite-attempt',
          },
        ],
        targetEnv,
        false,
      );

      expect(targetEnv.PORT).toBe('4000');
      expect(targetEnv.EMPTY_LOCAL).toBe('filled-from-infisical');
      expect(targetEnv.RABBITMQ_URI).toBe('amqp://broker:5672');
      expect(targetEnv.INFISICAL_CLIENT_ID).toBe('keep-me');
      expect(stats).toEqual({ loaded: 4, applied: 2, skipped: 2 });
    });
  });

  describe('sanitizeInfisicalError', () => {
    it('redacts clientSecret, JWT tokens, and Bearer credentials', () => {
      const secret = 'my-ultra-secret-value-12345';
      const fakeJwt =
        'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePartHere123';
      const rawError = new Error(
        `Auth failed with clientSecret=${secret}, header Authorization: Bearer ${fakeJwt}, json {"accessToken":"tok_abc123"}`,
      );

      const sanitized = sanitizeInfisicalError(rawError, [secret, fakeJwt]);
      expect(sanitized.message).not.toContain(secret);
      expect(sanitized.message).not.toContain(fakeJwt);
      expect(sanitized.message).not.toContain('tok_abc123');
      expect(sanitized.message).toContain('[REDACTED]');
    });
  });

  describe('bootstrapInfisical against mock HTTP server', () => {
    it('authenticates via Universal Auth, fetches secrets + imports, applies precedence, and logs only safe metadata', async () => {
      const clientSecret = 'mock-universal-auth-secret-xyz';
      const accessToken =
        'eyJhbGciOiJIUzI1NiJ9.eyJ0ZXN0IjoidHJ1ZSJ9.mockSignatureValue999';

      const mock = await startMockServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (
          req.method === 'POST' &&
          reqUrl.pathname === '/api/v1/auth/universal-auth/login'
        ) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ accessToken, expiresIn: 3600 }));
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/v3/secrets/raw') {
          expect(req.headers.authorization).toBe(`Bearer ${accessToken}`);
          expect(reqUrl.searchParams.get('workspaceId')).toBe(
            '11111111-2222-3333-4444-555555555555',
          );
          expect(reqUrl.searchParams.get('environment')).toBe('dev');
          expect(reqUrl.searchParams.get('secretPath')).toBe('/app');
          expect(reqUrl.searchParams.get('expandSecretReferences')).toBe(
            'true',
          );
          expect(reqUrl.searchParams.get('include_imports')).toBe('true');
          expect(reqUrl.searchParams.get('recursive')).toBe('true');

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              secrets: [
                { secretKey: 'PORT', secretValue: '3000' },
                { secretKey: 'META_VERIFY_TOKEN', secretValue: 'direct-token' },
                { secretKey: 'INFISICAL_ENV', secretValue: 'should-ignore' },
              ],
              imports: [
                {
                  secretPath: '/shared',
                  environment: 'dev',
                  secrets: [
                    {
                      secretKey: 'META_VERIFY_TOKEN',
                      secretValue: 'imported-token-lower-priority',
                    },
                    {
                      secretKey: 'RABBITMQ_URI',
                      secretValue: 'amqp://imported:5672',
                    },
                  ],
                },
              ],
            }),
          );
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Not found' }));
      });

      const logs: string[] = [];
      const env: NodeJS.ProcessEnv = buildValidEnv({
        INFISICAL_CLIENT_SECRET: clientSecret,
        INFISICAL_DOMAIN: mock.baseUrl,
        INFISICAL_PATH: '/app',
        INFISICAL_RECURSIVE: 'true',
        PORT: '9999',
      });

      try {
        const meta = await bootstrapInfisical({
          env,
          loadDotEnv: false,
          logger: { log: (msg) => logs.push(msg) },
        });

        expect(meta).toEqual({
          site_url: mock.baseUrl,
          environment: 'dev',
          secret_path: '/app',
          loaded: 4,
          applied: 3,
          skipped: 1,
        });

        expect(env.PORT).toBe('3000');
        expect(env.META_VERIFY_TOKEN).toBe('direct-token');
        expect(env.RABBITMQ_URI).toBe('amqp://imported:5672');
        expect(env.INFISICAL_ENV).toBe('dev');

        // Verify logs contain only safe metadata and never secrets/tokens
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain(`site_url=${mock.baseUrl}`);
        expect(logs[0]).toContain('environment=dev');
        expect(logs[0]).toContain('secret_path=/app');
        expect(logs[0]).toContain('loaded=4');
        expect(logs[0]).toContain('applied=3');
        expect(logs[0]).toContain('skipped=1');
        expect(logs[0]).not.toContain(clientSecret);
        expect(logs[0]).not.toContain(accessToken);
        expect(logs[0]).not.toContain('direct-token');
        expect(logs[0]).not.toContain('amqp://imported:5672');
      } finally {
        await stopMockServer(mock.server);
      }
    });

    it('supports INFISICAL_PROJECT_SLUG by sending workspaceSlug when non-UUID slug is used', async () => {
      let seenWorkspaceSlug: string | null = null;
      let seenWorkspaceId: string | null = null;

      const mock = await startMockServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.pathname === '/api/v1/auth/universal-auth/login') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ accessToken: 'tok-slug', expiresIn: 3600 }));
          return;
        }
        if (reqUrl.pathname === '/api/v3/secrets/raw') {
          seenWorkspaceSlug = reqUrl.searchParams.get('workspaceSlug');
          seenWorkspaceId = reqUrl.searchParams.get('workspaceId');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              secrets: [{ secretKey: 'PORT', secretValue: '3100' }],
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });

      const env: NodeJS.ProcessEnv = {
        INFISICAL_CLIENT_ID: 'cid',
        INFISICAL_CLIENT_SECRET: 'csec',
        INFISICAL_PROJECT_SLUG: 'meta-data-arrive-custom',
        INFISICAL_ENVIRONMENT: 'prod',
        INFISICAL_DOMAIN: mock.baseUrl,
      };

      try {
        await bootstrapInfisical({
          env,
          loadDotEnv: false,
          logger: { log: () => undefined },
        });
        expect(seenWorkspaceSlug).toBe('meta-data-arrive-custom');
        expect(seenWorkspaceId).toBeNull();
        expect(env.PORT).toBe('3100');
      } finally {
        await stopMockServer(mock.server);
      }
    });

    it('never leaks INFISICAL_CLIENT_SECRET when Infisical returns an error echoing credentials', async () => {
      const clientSecret = 'top-secret-do-not-leak-77777';
      const mock = await startMockServer((_req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            message: `Invalid credentials for clientSecret=${clientSecret}`,
          }),
        );
      });

      const env = buildValidEnv({
        INFISICAL_CLIENT_SECRET: clientSecret,
        INFISICAL_DOMAIN: mock.baseUrl,
      });

      try {
        let caught: Error | undefined;
        try {
          await bootstrapInfisical({
            env,
            loadDotEnv: false,
            logger: { log: () => undefined },
          });
        } catch (err: unknown) {
          caught = err as Error;
        }

        expect(caught).toBeDefined();
        expect(caught?.message).not.toContain(clientSecret);
        expect(caught?.message).toContain('[REDACTED]');
      } finally {
        await stopMockServer(mock.server);
      }
    });

    it('fails fast within INFISICAL_TIMEOUT_SECONDS when Infisical server hangs', async () => {
      const openResponses: http.ServerResponse[] = [];
      const mock = await startMockServer((_req, res) => {
        openResponses.push(res);
      });

      const env = buildValidEnv({
        INFISICAL_DOMAIN: mock.baseUrl,
        INFISICAL_TIMEOUT_SECONDS: '0.2',
      });

      const started = Date.now();
      try {
        await expect(
          bootstrapInfisical({
            env,
            loadDotEnv: false,
            logger: { log: () => undefined },
          }),
        ).rejects.toThrow(/timed out after 0\.2s/);

        const elapsedMs = Date.now() - started;
        expect(elapsedMs).toBeLessThan(2000);
      } finally {
        for (const res of openResponses) {
          res.destroy();
        }
        await stopMockServer(mock.server);
      }
    });
  });

  describe('EnvironmentVariables validation', () => {
    it('requires a valid positive PORT and rejects empty or missing PORT', () => {
      expect(() =>
        validate({
          PORT: '',
          META_VERIFY_TOKEN: 'tok',
          META_APP_SECRET: 'sec',
          RABBITMQ_URI: 'amqp://localhost:5672',
        }),
      ).toThrow(/Variables de entorno inválidas/);

      expect(() =>
        validate({
          META_VERIFY_TOKEN: 'tok',
          META_APP_SECRET: 'sec',
          RABBITMQ_URI: 'amqp://localhost:5672',
        }),
      ).toThrow(/Variables de entorno inválidas/);

      const ok = validate({
        PORT: '3000',
        META_VERIFY_TOKEN: '',
        META_APP_SECRET: '',
        RABBITMQ_URI: 'amqp://localhost:5672',
      });
      expect(ok.PORT).toBe(3000);
    });
  });
});
