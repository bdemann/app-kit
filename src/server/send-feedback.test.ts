import {assert} from '@augment-vir/assert';
import {generateKeyPairSync} from 'node:crypto';
import {describe, it} from 'node:test';
import {feedbackFailedMessage, feedbackNotConfiguredMessage} from '../data/feedback.js';
import {handleFeedbackRequest, sendFeedback, type SendFeedbackOptions} from './send-feedback.js';

const secretToken = 'github_pat_SECRET_VALUE';

type Sent = {url: string; init: RequestInit};

function setup(answer: number | Error = 201) {
    const sent: Sent[] = [];
    const logs: unknown[][] = [];
    const options: Omit<SendFeedbackOptions, 'body'> = {
        token: secretToken,
        repo: 'owner/app',
        appName: 'Test App',
        sender: 'Ben',
        commit: 'server-commit',
        submittedAt: '2026-11-04T12:00:00.000Z',
        fetchFunction: (async (url: string, init: RequestInit) => {
            sent.push({
                url,
                init,
            });
            if (answer instanceof Error) {
                throw answer;
            }
            return new Response(null, {
                status: answer,
            });
        }) as typeof fetch,
        logError(...values: unknown[]) {
            logs.push(values);
        },
    };
    return {
        sent,
        logs,
        options,
    };
}

const validBody = {
    kind: 'idea',
    message: 'Add a dark mode',
    commit: 'browser-claimed',
};

const jsonHeaders = {'content-type': 'application/json'};

describe(sendFeedback.name, () => {
    it('files the issue with the server commit and a token header', async () => {
        const {sent, options, logs} = setup();
        const result = await sendFeedback({
            ...options,
            body: validBody,
        });
        assert.deepEquals(result, {
            status: 200,
            body: {
                ok: true,
            },
        });
        assert.strictEquals(sent.length, 1);
        const [first] = sent;
        assert.isDefined(first);
        assert.strictEquals(first.url, 'https://api.github.com/repos/owner/app/issues');
        const headers = first.init.headers as Record<string, string>;
        assert.strictEquals(headers.Authorization, `Bearer ${secretToken}`);
        assert.strictEquals(headers['User-Agent'], 'Test App-feedback');
        assert.instanceOf(first.init.signal, AbortSignal);
        const issue = JSON.parse(String(first.init.body)) as {body: string};
        assert.isTrue(issue.body.includes('server-commit'));
        assert.isFalse(issue.body.includes('browser-claimed'));
        assert.isEmpty(logs);
    });

    it('files an issue without a sender using the typed name, reply-to and custom labels', async () => {
        const {sent, options} = setup();
        const {sender: _unused, ...withoutSender} = options;
        const result = await sendFeedback({
            ...withoutSender,
            labels: {base: ['app-feedback'], byKind: {problem: ['bug']}},
            body: {kind: 'problem', message: 'Broken', name: 'Pat', email: 'pat@example.com'},
        });
        assert.strictEquals(result.status, 200);
        const issue = JSON.parse(String(sent[0]?.init.body)) as {body: string; labels: string[]};
        assert.deepEquals(issue.labels, ['app-feedback', 'bug', 'app:test-app']);
        assert.isTrue(issue.body.includes('- **From:** Pat\n- **Reply to:** pat@example.com'));
    });

    it('answers 200 for a tripped honeypot without calling GitHub or logging', async () => {
        const {sent, options, logs} = setup();
        const result = await sendFeedback({
            ...options,
            body: {...validBody, website: 'http://spam.example'},
        });
        assert.deepEquals(result, {status: 200, body: {ok: true}});
        assert.isEmpty(sent);
        assert.isEmpty(logs);
    });

    it('answers 503 without a token and sends nothing', async () => {
        const {sent, options} = setup();
        const result = await sendFeedback({
            ...options,
            token: '',
            body: validBody,
        });
        assert.deepEquals(result, {
            status: 503,
            body: {
                ok: false,
                error: feedbackNotConfiguredMessage,
            },
        });
        assert.isEmpty(sent);
    });

    it('answers 400 for an invalid body', async () => {
        const {sent, options} = setup();
        const result = await sendFeedback({
            ...options,
            body: {
                kind: 'nope',
            },
        });
        assert.strictEquals(result.status, 400);
        assert.isEmpty(sent);
    });

    it('answers 502 when GitHub rejects it, without logging the token', async () => {
        const {options, logs} = setup(500);
        const result = await sendFeedback({
            ...options,
            body: validBody,
        });
        assert.deepEquals(result, {
            status: 502,
            body: {
                ok: false,
                error: feedbackFailedMessage,
            },
        });
        assert.deepEquals(logs, [['GitHub rejected the feedback issue with status', 500]]);
    });

    it('answers 502 when the request fails, logging only the error name', async () => {
        const {options, logs} = setup(new TypeError(`network down ${secretToken}`));
        const result = await sendFeedback({
            ...options,
            body: validBody,
        });
        assert.strictEquals(result.status, 502);
        assert.deepEquals(logs, [['Feedback request to GitHub failed:', 'TypeError']]);
    });

    it('logs to console.error by default', async () => {
        const {options} = setup(500);
        const {logError: _unused, ...withoutLogger} = options;
        const original = console.error;
        const logged: unknown[][] = [];
        console.error = (...values: unknown[]) => {
            logged.push(values);
        };
        try {
            await sendFeedback({
                ...withoutLogger,
                body: validBody,
            });
        } finally {
            console.error = original;
        }
        assert.strictEquals(logged.length, 1);
    });
});

const appPrivateKey = generateKeyPairSync('rsa', {modulusLength: 2048})
    .privateKey.export({type: 'pkcs1', format: 'pem'})
    .toString();
const mintedToken = 'ghs_MINTED_SECRET';

function setupApp({
    installationStatus = 200,
    tokenStatus = 201,
}: {installationStatus?: number; tokenStatus?: number} = {}) {
    const {token: _unused, ...rest} = setup().options;
    const sent: Sent[] = [];
    const logs: unknown[][] = [];
    const options: Omit<SendFeedbackOptions, 'body'> = {
        ...rest,
        token: undefined,
        githubApp: {appId: '123', privateKey: appPrivateKey},
        nowMs: 1_700_000_000_000,
        fetchFunction: (async (url: string, init: RequestInit) => {
            sent.push({url, init});
            if (url.endsWith('/installation')) {
                return Response.json({id: 42}, {status: installationStatus});
            }
            if (url.endsWith('/access_tokens')) {
                return Response.json({token: mintedToken}, {status: tokenStatus});
            }
            return new Response(null, {status: 201});
        }) as typeof fetch,
        logError(...values: unknown[]) {
            logs.push(values);
        },
    };
    return {sent, logs, options};
}

describe('sendFeedback with a GitHub App', () => {
    it('mints an installation token and files the issue with it', async () => {
        const {sent, logs, options} = setupApp();
        const result = await sendFeedback({...options, body: validBody});
        assert.deepEquals(result, {status: 200, body: {ok: true}});
        assert.isEmpty(logs);
        assert.deepEquals(
            sent.map(({url, init}) => [url, init.method]),
            [
                ['https://api.github.com/repos/owner/app/installation', 'GET'],
                ['https://api.github.com/app/installations/42/access_tokens', 'POST'],
                ['https://api.github.com/repos/owner/app/issues', 'POST'],
            ],
        );
        const [lookup, mint, issue] = sent.map(
            ({init}) => (init.headers as Record<string, string>).Authorization,
        );
        assert.isTrue(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(lookup ?? ''));
        assert.strictEquals(mint, lookup);
        assert.strictEquals(issue, `Bearer ${mintedToken}`);
        assert.deepEquals(JSON.parse(String(sent[1]?.init.body)), {
            repositories: ['app'],
            permissions: {issues: 'write'},
        });
    });

    it('uses the current time when no clock is given', async () => {
        const {sent, options} = setupApp();
        const {nowMs: _unused, ...withoutClock} = options;
        const before = Math.floor(Date.now() / 1000);
        await sendFeedback({...withoutClock, body: validBody});
        const authorization = (sent[0]?.init.headers as Record<string, string>).Authorization;
        const payload = JSON.parse(
            Buffer.from(authorization?.split('.')[1] ?? '', 'base64url').toString('utf8'),
        ) as {iat: number};
        assert.isTrue(payload.iat >= before - 60 && payload.iat <= before);
    });

    it('prefers a token over the App', async () => {
        const {sent, options} = setupApp();
        const result = await sendFeedback({...options, token: secretToken, body: validBody});
        assert.strictEquals(result.status, 200);
        assert.strictEquals(sent.length, 1);
        assert.strictEquals(
            (sent[0]?.init.headers as Record<string, string>).Authorization,
            `Bearer ${secretToken}`,
        );
    });

    it('answers 503 for an App with an empty id or key, without calling GitHub', async () => {
        const {sent, options} = setupApp();
        for (const githubApp of [
            {appId: '', privateKey: appPrivateKey},
            {appId: 123, privateKey: ''},
        ]) {
            const result = await sendFeedback({...options, githubApp, body: validBody});
            assert.deepEquals(result, {
                status: 503,
                body: {ok: false, error: feedbackNotConfiguredMessage},
            });
        }
        assert.isEmpty(sent);
    });

    it('validates and checks the honeypot before minting', async () => {
        const {sent, options} = setupApp();
        const invalid = await sendFeedback({...options, body: {kind: 'nope'}});
        assert.strictEquals(invalid.status, 400);
        const bot = await sendFeedback({
            ...options,
            body: {...validBody, website: 'http://spam.example'},
        });
        assert.deepEquals(bot, {status: 200, body: {ok: true}});
        assert.isEmpty(sent);
    });

    it('answers 503 for an unreadable key, logging only that', async () => {
        const {sent, logs, options} = setupApp();
        const result = await sendFeedback({
            ...options,
            githubApp: {appId: 123, privateKey: 'SECRET-GARBAGE'},
            body: validBody,
        });
        assert.deepEquals(result, {
            status: 503,
            body: {ok: false, error: feedbackNotConfiguredMessage},
        });
        assert.isEmpty(sent);
        assert.deepEquals(logs, [['GitHub App private key could not be read']]);
    });

    it('answers 502 when minting fails, without filing the issue', async () => {
        for (const [failing, log] of [
            [{installationStatus: 404}, ['GitHub App installation lookup failed with status', 404]],
            [{tokenStatus: 403}, ['GitHub App token request failed with status', 403]],
        ] as const) {
            const {sent, logs, options} = setupApp(failing);
            const result = await sendFeedback({...options, body: validBody});
            assert.deepEquals(result, {
                status: 502,
                body: {ok: false, error: feedbackFailedMessage},
            });
            assert.isFalse(sent.some(({url}) => url.endsWith('/issues')));
            assert.deepEquals(logs, [[...log]]);
        }
    });

    it('works through handleFeedbackRequest', async () => {
        const {sent, options} = setupApp();
        const response = await handleFeedbackRequest(
            new Request('https://app.example/api/feedback', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify(validBody),
            }),
            options,
        );
        assert.strictEquals(response.status, 200);
        assert.strictEquals(sent.length, 3);
    });
});

describe(handleFeedbackRequest.name, () => {
    it('maps the result to a JSON response', async () => {
        const {options} = setup();
        const response = await handleFeedbackRequest(
            new Request('https://app.example/api/feedback', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify(validBody),
            }),
            options,
        );
        assert.strictEquals(response.status, 200);
        assert.deepEquals(await response.json(), {
            ok: true,
        });
    });

    it('rejects a content type that is not JSON with 415', async () => {
        const {options, sent} = setup();
        for (const init of [
            {},
            {headers: {'content-type': 'text/plain'}, body: JSON.stringify(validBody)},
        ]) {
            const response = await handleFeedbackRequest(
                new Request('https://app.example/api/feedback', {
                    method: 'POST',
                    ...init,
                }),
                options,
            );
            assert.strictEquals(response.status, 415);
        }
        assert.isEmpty(sent);
    });

    it('accepts a JSON content type with a charset', async () => {
        const {options} = setup();
        const response = await handleFeedbackRequest(
            new Request('https://app.example/api/feedback', {
                method: 'POST',
                headers: {'content-type': 'Application/JSON; charset=utf-8'},
                body: JSON.stringify(validBody),
            }),
            options,
        );
        assert.strictEquals(response.status, 200);
    });

    it('answers 400 for an oversized body, by declared length or by text', async () => {
        const {options, sent} = setup();
        const body = JSON.stringify(validBody);
        const declared = await handleFeedbackRequest(
            new Request('https://app.example/api/feedback', {
                method: 'POST',
                headers: {...jsonHeaders, 'content-length': String(body.length)},
                body,
            }),
            {...options, maxBodyChars: body.length - 1},
        );
        assert.strictEquals(declared.status, 400);
        const actual = await handleFeedbackRequest(
            new Request('https://app.example/api/feedback', {
                method: 'POST',
                headers: jsonHeaders,
                body,
            }),
            {...options, maxBodyChars: body.length - 1},
        );
        assert.strictEquals(actual.status, 400);
        assert.isEmpty(sent);
        const defaultLimit = await handleFeedbackRequest(
            new Request('https://app.example/api/feedback', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify({...validBody, message: 'x'.repeat(70_000)}),
            }),
            options,
        );
        assert.strictEquals(defaultLimit.status, 400);
    });

    it('rejects other methods with 405', async () => {
        const {options, sent} = setup();
        const response = await handleFeedbackRequest(
            new Request('https://app.example/api/feedback'),
            options,
        );
        assert.strictEquals(response.status, 405);
        assert.strictEquals(response.headers.get('Allow'), 'POST');
        assert.isEmpty(sent);
    });

    it('answers 400 for a body that is not JSON', async () => {
        const {options, sent} = setup();
        const response = await handleFeedbackRequest(
            new Request('https://app.example/api/feedback', {
                method: 'POST',
                headers: jsonHeaders,
                body: 'not json',
            }),
            options,
        );
        assert.strictEquals(response.status, 400);
        assert.isEmpty(sent);
    });
});
