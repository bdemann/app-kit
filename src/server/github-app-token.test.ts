import {assert} from '@augment-vir/assert';
import {generateKeyPairSync, verify} from 'node:crypto';
import {describe, it} from 'node:test';
import {
    createGitHubAppInstallationToken,
    createGitHubAppJwt,
    encodeDerLength,
    importGitHubAppPrivateKey,
    privateKeyPemToPkcs8,
    wrapPkcs1InPkcs8,
} from './github-app-token.js';

const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
const pkcs1Pem = privateKey.export({type: 'pkcs1', format: 'pem'}) as string;
const pkcs8Pem = privateKey.export({type: 'pkcs8', format: 'pem'}) as string;
const pkcs1Der = new Uint8Array(privateKey.export({type: 'pkcs1', format: 'der'}));
const pkcs8Der = new Uint8Array(privateKey.export({type: 'pkcs8', format: 'der'}));

const nowMs = 1_700_000_000_500;
const mintedToken = 'ghs_MINTED_SECRET';

function decodeJson(part: string): unknown {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

type Sent = {url: string; init: RequestInit};

function fakeGitHub({
    installation = () => Response.json({id: 42}),
    token = () => Response.json({token: mintedToken}, {status: 201}),
}: {
    installation?: () => Response;
    token?: () => Response;
} = {}) {
    const sent: Sent[] = [];
    const logs: unknown[][] = [];
    const fetchFunction = (async (url: string, init: RequestInit) => {
        sent.push({url, init});
        return url.endsWith('/installation') ? installation() : token();
    }) as typeof fetch;
    return {
        sent,
        logs,
        options: {
            app: {appId: 123, privateKey: pkcs1Pem},
            repo: 'owner/app',
            fetchFunction,
            userAgent: 'Test App-feedback',
            timeoutMs: 1000,
            nowMs,
            logError(...values: unknown[]) {
                logs.push(values);
            },
        },
    };
}

function assertNothingSecretLogged(logs: unknown[][], sent: Sent[]) {
    const logged = JSON.stringify(logs);
    assert.isFalse(logged.includes(mintedToken));
    assert.isFalse(logged.includes('Bearer'));
    assert.isFalse(logged.includes(pkcs8Pem.split('\n')[1] ?? 'unreachable'));
    for (const {init} of sent) {
        const authorization = (init.headers as Record<string, string>).Authorization ?? '';
        assert.isFalse(logged.includes(authorization.slice('Bearer '.length)));
    }
}

describe(encodeDerLength.name, () => {
    it('uses the short form below 128 and the long form from 128', () => {
        assert.deepEquals(encodeDerLength(0), [0]);
        assert.deepEquals(encodeDerLength(127), [127]);
        assert.deepEquals(encodeDerLength(128), [0x81, 0x80]);
        assert.deepEquals(encodeDerLength(255), [0x81, 0xff]);
        assert.deepEquals(encodeDerLength(256), [0x82, 0x01, 0x00]);
        assert.deepEquals(encodeDerLength(1190), [0x82, 0x04, 0xa6]);
        assert.deepEquals(encodeDerLength(65_536), [0x83, 0x01, 0x00, 0x00]);
    });
});

describe(wrapPkcs1InPkcs8.name, () => {
    it('wraps a short key with short-form lengths', () => {
        assert.deepEquals(
            [...wrapPkcs1InPkcs8(new Uint8Array([1, 2, 3]))],
            [
                0x30, 0x17, 0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7,
                0x0d, 0x01, 0x01, 0x01, 0x05, 0x00, 0x04, 0x03, 1, 2, 3,
            ],
        );
    });

    it('wraps a real 2048-bit key byte for byte like Node exports PKCS#8', () => {
        assert.deepEquals([...wrapPkcs1InPkcs8(pkcs1Der)], [...pkcs8Der]);
    });
});

describe(privateKeyPemToPkcs8.name, () => {
    it('reads PKCS#1 and PKCS#8, with real or literal newlines and surrounding whitespace', () => {
        assert.deepEquals([...privateKeyPemToPkcs8(pkcs8Pem)], [...pkcs8Der]);
        assert.deepEquals([...privateKeyPemToPkcs8(pkcs1Pem)], [...pkcs8Der]);
        assert.deepEquals(
            [...privateKeyPemToPkcs8(`  \n${pkcs1Pem.trim().replaceAll('\n', '\\n')}\\n  `)],
            [...pkcs8Der],
        );
        assert.deepEquals(
            [...privateKeyPemToPkcs8(pkcs8Pem.replaceAll('\n', '\r\n'))],
            [...pkcs8Der],
        );
    });
});

describe(importGitHubAppPrivateKey.name, () => {
    it('imports PKCS#1 and PKCS#8 keys for signing', async () => {
        for (const pem of [pkcs1Pem, pkcs8Pem, pkcs1Pem.replaceAll('\n', '\\n')]) {
            const key = await importGitHubAppPrivateKey(pem);
            assert.deepEquals(key.usages, ['sign']);
            assert.isFalse(key.extractable);
        }
    });

    it('rejects garbage', async () => {
        await assert.throws(() => importGitHubAppPrivateKey('not a key!'));
        await assert.throws(() => importGitHubAppPrivateKey('bm90IGEga2V5'));
    });
});

describe(createGitHubAppJwt.name, () => {
    it('signs an RS256 JWT that the public key verifies', async () => {
        const jwt = await createGitHubAppJwt({
            appId: '123',
            key: await importGitHubAppPrivateKey(pkcs1Pem),
            nowMs,
        });
        const parts = jwt.split('.');
        assert.strictEquals(parts.length, 3);
        for (const part of parts) {
            assert.isTrue(/^[A-Za-z0-9_-]+$/.test(part));
        }
        const [header = '', payload = '', signature = ''] = parts;
        assert.strictEquals(
            Buffer.from(header, 'base64url').toString('utf8'),
            '{"alg":"RS256","typ":"JWT"}',
        );
        assert.strictEquals(
            Buffer.from(payload, 'base64url').toString('utf8'),
            '{"iat":1699999940,"exp":1700000540,"iss":"123"}',
        );
        assert.isTrue(
            verify(
                'sha256',
                Buffer.from(`${header}.${payload}`),
                publicKey,
                Buffer.from(signature, 'base64url'),
            ),
        );
    });

    it('turns a numeric app id into a string issuer', async () => {
        const jwt = await createGitHubAppJwt({
            appId: 7,
            key: await importGitHubAppPrivateKey(pkcs8Pem),
            nowMs: 0,
        });
        assert.deepEquals(decodeJson(jwt.split('.')[1] ?? ''), {iat: -60, exp: 540, iss: '7'});
    });
});

describe(createGitHubAppInstallationToken.name, () => {
    it('looks up the installation and mints a token for the repo with issues: write', async () => {
        const {sent, logs, options} = fakeGitHub();
        const result = await createGitHubAppInstallationToken({
            ...options,
            apiUrl: 'https://github.example/api/',
        });
        assert.deepEquals(result, {ok: true, token: mintedToken});
        assert.isEmpty(logs);
        assert.deepEquals(
            sent.map(({url, init}) => [url, init.method]),
            [
                ['https://github.example/api/repos/owner/app/installation', 'GET'],
                ['https://github.example/api/app/installations/42/access_tokens', 'POST'],
            ],
        );
        for (const {init} of sent) {
            const headers = init.headers as Record<string, string>;
            assert.isTrue(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(headers.Authorization ?? ''));
            assert.strictEquals(headers.Accept, 'application/vnd.github+json');
            assert.strictEquals(headers['X-GitHub-Api-Version'], '2022-11-28');
            assert.strictEquals(headers['User-Agent'], 'Test App-feedback');
            assert.instanceOf(init.signal, AbortSignal);
        }
        assert.deepEquals(JSON.parse(String(sent[1]?.init.body)), {
            repositories: ['app'],
            permissions: {issues: 'write'},
        });
    });

    it('defaults to api.github.com', async () => {
        const {sent, options} = fakeGitHub();
        await createGitHubAppInstallationToken(options);
        assert.strictEquals(sent[0]?.url, 'https://api.github.com/repos/owner/app/installation');
    });

    it('answers 503 for an unreadable key without calling GitHub or logging the key', async () => {
        const {sent, logs, options} = fakeGitHub();
        const result = await createGitHubAppInstallationToken({
            ...options,
            app: {appId: 123, privateKey: 'SECRET-GARBAGE'},
        });
        assert.deepEquals(result, {ok: false, status: 503});
        assert.isEmpty(sent);
        assert.deepEquals(logs, [['GitHub App private key could not be read']]);
    });

    const failures: ReadonlyArray<{
        name: string;
        installation?: () => Response;
        token?: () => Response;
        log: unknown[];
        calls: number;
    }> = [
        {
            name: 'installation lookup 404',
            installation: () => new Response(null, {status: 404}),
            log: ['GitHub App installation lookup failed with status', 404],
            calls: 1,
        },
        {
            name: 'installation lookup throws',
            installation: () => {
                throw new TypeError(`network down ${mintedToken}`);
            },
            log: ['GitHub App installation lookup failed:', 'TypeError'],
            calls: 1,
        },
        {
            name: 'installation without an id',
            installation: () => Response.json({account: 'owner'}),
            log: ['GitHub App installation lookup returned no id'],
            calls: 1,
        },
        {
            name: 'installation answer that is not JSON',
            installation: () => new Response('nope'),
            log: ['GitHub App installation lookup returned no id'],
            calls: 1,
        },
        {
            name: 'installation answer that is JSON null',
            installation: () => Response.json(null),
            log: ['GitHub App installation lookup returned no id'],
            calls: 1,
        },
        {
            name: 'token request 422',
            token: () => Response.json({token: mintedToken}, {status: 422}),
            log: ['GitHub App token request failed with status', 422],
            calls: 2,
        },
        {
            name: 'token request throws',
            token: () => {
                throw new DOMException('timed out', 'TimeoutError');
            },
            log: ['GitHub App token request failed:', 'TimeoutError'],
            calls: 2,
        },
        {
            name: 'token answer without a token',
            token: () => Response.json({expires_at: 'later'}, {status: 201}),
            log: ['GitHub App token request returned no token'],
            calls: 2,
        },
        {
            name: 'token answer with an empty token',
            token: () => Response.json({token: ''}, {status: 201}),
            log: ['GitHub App token request returned no token'],
            calls: 2,
        },
    ];
    for (const failure of failures) {
        it(`answers 502 for ${failure.name}, logging no secrets`, async () => {
            const {sent, logs, options} = fakeGitHub(failure);
            const result = await createGitHubAppInstallationToken(options);
            assert.deepEquals(result, {ok: false, status: 502});
            assert.strictEquals(sent.length, failure.calls);
            assert.deepEquals(logs, [failure.log]);
            assertNothingSecretLogged(logs, sent);
        });
    }
});
