/** Credentials of the GitHub App that files feedback issues. */
export type GitHubAppCredentials = Readonly<{
    /** The App's numeric ID (string or number; env vars are strings). */
    appId: string | number;
    /**
     * The App's private key, PEM. PKCS#1 (`BEGIN RSA PRIVATE KEY`, what GitHub downloads) or
     * PKCS#8 (`BEGIN PRIVATE KEY`). Literal `\n` sequences (from env vars) are accepted.
     */
    privateKey: string;
}>;

/** `rsaEncryption`, 1.2.840.113549.1.1.1, with its NULL parameters. */
const rsaAlgorithmIdentifier = [
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

/** DER length octets: short form below 128, long form (0x80 | byte count, big-endian) above. */
export function encodeDerLength(length: number): number[] {
    if (length < 0x80) {
        return [length];
    }
    const bytes: number[] = [];
    for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) {
        bytes.unshift(rest % 256);
    }
    return [0x80 | bytes.length, ...bytes];
}

function derElement(tag: number, content: ArrayLike<number>): Uint8Array<ArrayBuffer> {
    const length = encodeDerLength(content.length);
    const element = new Uint8Array(1 + length.length + content.length);
    element[0] = tag;
    element.set(length, 1);
    element.set(content, 1 + length.length);
    return element;
}

/** Wraps a PKCS#1 `RSAPrivateKey` into a PKCS#8 `PrivateKeyInfo`, the form Web Crypto imports. */
export function wrapPkcs1InPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
    const octetString = derElement(0x04, pkcs1);
    return derElement(0x30, [0x02, 0x01, 0x00, ...rsaAlgorithmIdentifier, ...octetString]);
}

/** Reads a PEM private key (PKCS#1 or PKCS#8) into PKCS#8 DER. Throws on invalid base64. */
export function privateKeyPemToPkcs8(pem: string): Uint8Array<ArrayBuffer> {
    const normalized = pem.replaceAll('\\n', '\n');
    const isPkcs1 = normalized.includes('BEGIN RSA PRIVATE KEY');
    const base64 = normalized.replaceAll(/-----[^-]*-----/g, '').replaceAll(/\s/g, '');
    const binary = atob(base64);
    const der = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return isPkcs1 ? wrapPkcs1InPkcs8(der) : der;
}

/** Imports a GitHub App private key for RS256 signing with Web Crypto. Rejects an unreadable key. */
export async function importGitHubAppPrivateKey(pem: string): Promise<CryptoKey> {
    return await crypto.subtle.importKey(
        'pkcs8',
        privateKeyPemToPkcs8(pem),
        {
            name: 'RSASSA-PKCS1-v1_5',
            hash: 'SHA-256',
        },
        false,
        ['sign'],
    );
}

function base64Url(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '');
}

function base64UrlJson(value: unknown): string {
    return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/**
 * A GitHub App JWT (RS256): issued 60 seconds in the past against clock drift, valid for 9
 * minutes, under GitHub's 10 minute limit.
 */
export async function createGitHubAppJwt({
    appId,
    key,
    nowMs,
}: Readonly<{
    appId: string | number;
    key: CryptoKey;
    nowMs: number;
}>): Promise<string> {
    const nowSeconds = Math.floor(nowMs / 1000);
    const unsigned = `${base64UrlJson({
        alg: 'RS256',
        typ: 'JWT',
    })}.${base64UrlJson({
        iat: nowSeconds - 60,
        exp: nowSeconds + 540,
        iss: String(appId),
    })}`;
    const signature = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        key,
        new TextEncoder().encode(unsigned),
    );
    return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

export type GitHubAppTokenResult = {ok: true; token: string} | {ok: false; status: 502 | 503};

async function readJsonField(response: Response, field: string): Promise<unknown> {
    try {
        /** `null` JSON throws here and reads as missing. */
        return ((await response.json()) as Record<string, unknown>)[field];
    } catch {
        return undefined;
    }
}

/**
 * Mints a one-hour installation token for `repo`, limited to that repository and `issues: write`.
 * Platform neutral (Web Crypto and `fetch` only); nothing is cached. Fails with 503 for a key
 * that cannot be read and 502 when GitHub fails. Logs only step names, statuses and error names:
 * never the key, the JWT or the token.
 */
export async function createGitHubAppInstallationToken({
    app,
    repo,
    fetchFunction,
    userAgent,
    apiUrl = 'https://api.github.com',
    timeoutMs,
    nowMs,
    logError,
}: Readonly<{
    app: GitHubAppCredentials;
    /** `owner/name`. */
    repo: string;
    fetchFunction: typeof fetch;
    userAgent: string;
    apiUrl?: string | undefined;
    timeoutMs: number;
    nowMs: number;
    logError: (...values: unknown[]) => void;
}>): Promise<GitHubAppTokenResult> {
    let jwt: string;
    try {
        const key = await importGitHubAppPrivateKey(app.privateKey);
        jwt = await createGitHubAppJwt({
            appId: app.appId,
            key,
            nowMs,
        });
    } catch {
        logError('GitHub App private key could not be read');
        return {
            ok: false,
            status: 503,
        };
    }
    const baseUrl = apiUrl.replace(/\/$/, '');
    const headers = {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': userAgent,
    };
    const failed = {
        ok: false,
        status: 502,
    } as const;

    let installation: Response;
    try {
        installation = await fetchFunction(`${baseUrl}/repos/${repo}/installation`, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        logError('GitHub App installation lookup failed:', (error as Error).name);
        return failed;
    }
    if (!installation.ok) {
        logError('GitHub App installation lookup failed with status', installation.status);
        return failed;
    }
    const installationId = await readJsonField(installation, 'id');
    if (typeof installationId !== 'number') {
        logError('GitHub App installation lookup returned no id');
        return failed;
    }

    let tokenResponse: Response;
    try {
        tokenResponse = await fetchFunction(
            `${baseUrl}/app/installations/${installationId}/access_tokens`,
            {
                method: 'POST',
                headers: {
                    ...headers,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    repositories: [repo.slice(repo.lastIndexOf('/') + 1)],
                    permissions: {
                        issues: 'write',
                    },
                }),
                signal: AbortSignal.timeout(timeoutMs),
            },
        );
    } catch (error) {
        logError('GitHub App token request failed:', (error as Error).name);
        return failed;
    }
    if (tokenResponse.status !== 201) {
        logError('GitHub App token request failed with status', tokenResponse.status);
        return failed;
    }
    const token = await readJsonField(tokenResponse, 'token');
    if (typeof token !== 'string' || !token) {
        logError('GitHub App token request returned no token');
        return failed;
    }
    return {
        ok: true,
        token,
    };
}
