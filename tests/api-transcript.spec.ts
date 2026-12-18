import * as http from 'http';
import * as fs from 'fs';
import { AddressInfo } from 'net';
import { WasapiClient } from '@civitas-cerebrum/wasapi';
import { test, expect } from './fixture/StepFixture';
import { Steps } from '../src/steps/CommonSteps';
import {
    ApiTranscriptRecorder, RecordedExchange, attachApiTranscript, evaluateField, inferLinks, isDistinctive,
    transcriptEnabled, transcriptTest, API_TRANSCRIPT_SCHEMA, MAX_BODY_CHARS, PROTOCOL_HEADERS, isProtocolHeaderPath,
} from '../src/api/ApiTranscript';
import { Redactor, maskValue, capText, redactedBody, secretEnvValues, isSecretHeader, isSecretKey } from '../src/api/redact';

/**
 * The API transcript (achilles/api-transcript@1): redaction, field paths, inferred links, the
 * recorder, and the Steps that feed it. Runs against a local HTTP server with invented data.
 */

const NO_ENV: NodeJS.ProcessEnv = {};
// An invented JWT-shaped value (three base64url segments starting eyJ).
const JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJpbnZlbnRlZCJ9.c2lnbmF0dXJlLWludmVudGVk';

// ─── local server ────────────────────────────────────────────────────────────

let server: http.Server;
let base = '';

function startServer(): Promise<http.Server> {
    const srv = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const url = new URL(req.url ?? '/', 'http://x');
            const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
                res.writeHead(status, { 'content-type': 'application/json', ...headers });
                res.end(typeof body === 'string' ? body : JSON.stringify(body));
            };
            const auth = req.headers.authorization ?? '';
            if (url.pathname === '/auth/token') {
                const who = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').username;
                return send(200, { token: who === 'sam.k' ? 'tok_sam_7c20aa7c20' : 'tok_dana_a91fbba91f', user: { id: who === 'sam.k' ? 3307 : 2201 } }, { 'set-cookie': 'session=sess_invented_123456; Path=/' });
            }
            if (url.pathname === '/me/payslips') {
                if (!auth) return send(401, { error: { code: 'unauthenticated' } });
                return send(200, { employeeId: 3307, items: [{ id: 'psl_77ab0e14', employeeId: 3307 }, { id: 'psl_8f31c2d9', employeeId: 4512, gross: 4210.5 }] });
            }
            if (url.pathname === '/big') return send(200, JSON.stringify({ blob: 'x'.repeat(MAX_BODY_CHARS + 10), password: 'hunter2hunter2' }));
            if (url.pathname === '/html') {
                res.writeHead(500, { 'content-type': 'text/html' });
                return res.end(`<p>boom ${JWT}</p>`);
            }
            return send(200, { ok: true, path: url.pathname });
        });
    });
    return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

test.beforeAll(async () => {
    server = await startServer();
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
});

function exchange(callId: string, over: Partial<RecordedExchange> & { req?: Partial<RecordedExchange['request']>; res?: Partial<NonNullable<RecordedExchange['response']>> } = {}): RecordedExchange {
    const { req, res, ...rest } = over;
    return {
        callId,
        startedAt: `2026-12-18T10:00:0${callId.slice(-1)}.000Z`,
        durationMs: 10,
        request: { method: 'GET', url: 'https://api.example.test/x', path: '/x', headers: {}, ...req },
        response: { status: 200, statusText: 'OK', headers: {}, body: {}, rawBody: '{}', ...res },
        ...rest,
    };
}

// ─── redaction ───────────────────────────────────────────────────────────────

test.describe('TC_TRANSCRIPT_001: redaction', () => {
    test('maskValue keeps the last four of 8+ characters, nothing of shorter values', () => {
        expect(maskValue('abcdefgh')).toBe('••••efgh');
        expect(maskValue('abcdefg')).toBe('••••');
    });

    test('secret headers are masked by name, with the Bearer prefix kept', () => {
        const r = new Redactor(NO_ENV);
        const out = r.headers({ Authorization: 'Bearer tok_dana_a91f', Cookie: 'a=b', 'X-Session-Id': 'sess-12345678', 'x-my-api_key': 'k', Accept: 'application/json' });
        expect(out).toEqual({ Authorization: 'Bearer ••••a91f', Cookie: '••••', 'X-Session-Id': '••••5678', 'x-my-api_key': '••••', Accept: 'application/json' });
        expect(r.count).toBe(4);
        expect(isSecretHeader('proxy-authorization')).toBe(true);
        expect(isSecretHeader('content-type')).toBe(false);
    });

    test('body keys are masked whole; booleans under a secret key are kept', () => {
        const r = new Redactor(NO_ENV);
        expect(r.value({ username: 'dana.m', password: 'pw-invented-1', nested: { clientSecret: 'cs_12345678', pin: 1234, credentials: { a: 'x', b: 7 } }, tokenExpired: false, items: [{ apiKey: 'ak_000011112222' }] }))
            .toEqual({ username: 'dana.m', password: '••••ed-1', nested: { clientSecret: '••••5678', pin: 1234, credentials: { a: '••••', b: '••••' } }, tokenExpired: false, items: [{ apiKey: '••••2222' }] });
        expect(r.count).toBe(5);
        expect(isSecretKey('passwd')).toBe(true);
        expect(isSecretKey('username')).toBe(false);
    });

    test('JWT-shaped strings are masked anywhere in text', () => {
        const r = new Redactor(NO_ENV);
        expect(r.text(`token is ${JWT}.`)).toBe(`token is ${maskValue(JWT)}.`);
        expect(r.count).toBe(1);
    });

    test('env values: E2E_SECRET_ENV names and secret-looking names (6+ chars) are masked anywhere', () => {
        const env = { E2E_SECRET_ENV: 'TENANT_ID, MISSING', TENANT_ID: 'tenant-0042', ADMIN_PASSWORD: 'Sup3rS3cret', SHORT_TOKEN: 'abc', PLAIN: 'visible-value' };
        expect(secretEnvValues(env).sort()).toEqual(['Sup3rS3cret', 'tenant-0042']);
        const r = new Redactor(env);
        expect(r.text('tenant-0042 logged in with Sup3rS3cret, visible-value, abc')).toBe('••••0042 logged in with ••••cret, visible-value, abc');
        expect(r.count).toBe(2);
    });

    test('URLs: secret query parameters and env values are masked', () => {
        const r = new Redactor({ TENANT_TOKEN: 'tenant-secret-9' });
        expect(r.url('https://api.example.test/t/tenant-secret-9/items?api_key=ak_123456789&page=2#top')).toBe(`https://api.example.test/t/••••et-9/items?api_key=${encodeURIComponent('••••6789')}&page=2#top`);
        expect(r.url('https://api.example.test/plain')).toBe('https://api.example.test/plain');
    });

    test('loose text masks "key": "value" pairs by key, for bodies that are not parseable', () => {
        const r = new Redactor(NO_ENV);
        expect(r.looseText('{"user":"dana","password":"pw-invented-1","x":{"token":"tok_12345678"')).toBe('{"user":"dana","password":"••••ed-1","x":{"token":"••••5678"');
    });

    test('redactedBody parses JSON, redacts it, and caps it at 2 KB', () => {
        expect(redactedBody(JSON.stringify({ password: 'pw-invented-1' }), NO_ENV)).toBe('{"password":"••••ed-1"}');
        expect(redactedBody(`not json ${JWT}`, NO_ENV)).toBe(`not json ${maskValue(JWT)}`);
        const long = redactedBody(JSON.stringify({ blob: 'y'.repeat(5000) }), NO_ENV);
        expect(long.length).toBeLessThan(2200);
        expect(long).toMatch(/more characters not shown/);
        expect(capText('short')).toBe('short');
    });
});

// ─── field paths and links ───────────────────────────────────────────────────

test.describe('TC_TRANSCRIPT_002: field paths and inferred links', () => {
    const body = { employeeId: 3307, error: { code: 'forbidden' }, items: [{ id: 'a', employeeId: 3307, tags: ['x'] }, { id: 'b', employeeId: 4512 }] };

    test('a plain path compares with deep equality', () => {
        expect(evaluateField(body, 'error.code', 'forbidden')).toEqual({ pass: true, actual: 'forbidden' });
        expect(evaluateField(body, 'items.0.tags', ['x'])).toEqual({ pass: true, actual: ['x'] });
        expect(evaluateField(body, 'error', { code: 'nope' })).toEqual({ pass: false, actual: { code: 'forbidden' } });
        expect(evaluateField(body, 'missing.deep', 1)).toEqual({ pass: false, actual: null, message: 'no value at missing.deep' });
    });

    test('a wildcard path needs every element, and names the first one that fails', () => {
        expect(evaluateField(body, 'items.*.employeeId', 3307)).toEqual({ pass: false, actual: 4512, failAt: 'items.1.employeeId' });
        expect(evaluateField(body, 'items.*.id', 'a')).toEqual({ pass: false, actual: 'b', failAt: 'items.1.id' });
        expect(evaluateField({ items: [{ v: 1 }, { v: 1 }] }, 'items.*.v', 1)).toEqual({ pass: true, actual: 1 });
        expect(evaluateField({ items: [{ v: 1 }, {}] }, 'items.*.v', 1)).toEqual({ pass: false, actual: null, failAt: 'items.1.v', message: 'no value at items.1.v' });
        expect(evaluateField({ items: [] }, 'items.*.v', 1)).toEqual({ pass: true, actual: [], message: 'no elements at items.*.v' });
        expect(evaluateField({ byId: { a: 1, b: 2 } }, 'byId.*', 1)).toEqual({ pass: false, actual: 2, failAt: 'byId.b' });
        expect(evaluateField({ items: 'nope' }, 'items.*.v', 1)).toMatchObject({ pass: false, failAt: 'items.*.v' });
    });

    test('distinctive values: 8+ characters, not numeric, not a literal', () => {
        expect(isDistinctive('tok_12345678')).toBe(true);
        expect(isDistinctive('short')).toBe(false);
        expect(isDistinctive('12345678')).toBe(false);
        expect(isDistinctive('3022.1800')).toBe(false);
        expect(isDistinctive('FALSE')).toBe(false);
    });

    test('a value from exactly one earlier response links; a Bearer value links; shared values do not', () => {
        const links = inferLinks([
            exchange('p-1', { res: { body: { token: 'tok_dana_a91f', common: 'shared-value-1' } } }),
            exchange('p-2', { res: { body: { token: 'tok_sam_7c20', common: 'shared-value-1', id: 'ord_00000001' }, headers: { location: '/orders/ord_00000001', 'set-cookie': 'sid=cookie_abcdef12; Path=/' } } }),
            exchange('p-3', { req: { url: 'https://api.example.test/orders/ord_00000001?x=1&ref2=tok_dana_a91f', path: '/orders/ord_00000001', headers: { Authorization: 'Bearer tok_sam_7c20', Cookie: 'sid=cookie_abcdef12' }, query: { ref: 'shared-value-1' }, body: { from: 'tok_dana_a91f' } } }),
        ]);
        expect(links[0]).toEqual([]);
        expect(links[1]).toEqual([]);
        expect(links[2]).toEqual(expect.arrayContaining([
            { from: 1, fromPath: 'response.body.token', toPath: 'request.headers.authorization', value: 'tok_sam_7c20' },
            { from: 1, fromPath: 'response.headers.set-cookie', toPath: 'request.headers.cookie', value: 'cookie_abcdef12' },
            { from: 0, fromPath: 'response.body.token', toPath: 'request.body.from', value: 'tok_dana_a91f' },
            { from: 1, fromPath: 'response.body.id', toPath: 'request.path.1', value: 'ord_00000001' },
            { from: 0, fromPath: 'response.body.token', toPath: 'request.query.ref2', value: 'tok_dana_a91f' },
        ]));
        // only response → request links
        for (const l of links[2]) {
            expect(l.fromPath).toMatch(/^response\.(body|headers)\./);
            expect(l.toPath).toMatch(/^request\.(headers|body|query|path)\./);
        }
        // shared-value-1 is in two earlier responses: no link
        expect(links[2].some(l => l.value === 'shared-value-1')).toBe(false);
    });
});

// ─── recorder ────────────────────────────────────────────────────────────────

test.describe('TC_TRANSCRIPT_005: protocol headers never link', () => {
    test('a value carried only through protocol headers (either side) makes no link; the same value in a body does', () => {
        const proto = { 'content-type': 'application/vnd.invented+json', 'user-agent': 'invented-agent/1.0', etag: '"etag-invented-77"', server: 'invented-server/2.4' };
        const links = inferLinks([
            exchange('h-1', { res: { headers: { ...proto, 'x-trace-ref': 'trace-invented-001' } } }),
            exchange('h-2', { req: { headers: { 'Content-Type': 'application/vnd.invented+json', 'User-Agent': 'invented-agent/1.0', 'If-None-Match': '"etag-invented-77"', Accept: 'invented-server/2.4', 'x-trace': 'trace-invented-001' } } }),
            exchange('h-3', { req: { body: { kind: 'application/vnd.invented+json' }, headers: { Host: 'invented-server/2.4' } } }),
        ]);
        expect(links[1]).toEqual([{ from: 0, fromPath: 'response.headers.x-trace-ref', toPath: 'request.headers.x-trace', value: 'trace-invented-001' }]);
        // a protocol header on the response side is never a source, even for a request body field
        expect(links[2]).toEqual([]);
    });

    test('the list is the contract\'s sixteen, matched case-insensitively on request and response paths only', () => {
        expect([...PROTOCOL_HEADERS].sort()).toEqual(['accept', 'accept-encoding', 'accept-language', 'cache-control', 'connection', 'content-length', 'content-type', 'date', 'etag', 'host', 'if-none-match', 'pragma', 'server', 'transfer-encoding', 'user-agent', 'vary']);
        expect(isProtocolHeaderPath('request.headers.Content-Type')).toBe(true);
        expect(isProtocolHeaderPath('response.headers.etag')).toBe(true);
        expect(isProtocolHeaderPath('response.headers.authorization')).toBe(false);
        expect(isProtocolHeaderPath('response.body.content-type')).toBe(false);
    });
});

test.describe('TC_TRANSCRIPT_003: the recorder and the built transcript', () => {
    test('build(): redacted calls, ordered by start, ids c<seq>, links with masked display', () => {
        const rec = new ApiTranscriptRecorder();
        rec.record(exchange('p-2', {
            req: { method: 'GET', url: 'https://api.example.test/me', path: '/me', headers: { authorization: 'Bearer tok_dana_a91fbb' } },
            res: { body: { name: 'Dana' } },
        }), 'billing');
        rec.record(exchange('p-1', {
            req: { method: 'POST', url: 'https://api.example.test/auth', path: '/auth', headers: { accept: 'application/json' }, body: { username: 'dana.m', password: 'pw-invented-1' } },
            res: { body: { token: 'tok_dana_a91fbb' } },
        }), 'default');
        expect(rec.size).toBe(2);
        const t = rec.build({ title: 'invented', file: 'tests/x.spec.ts', status: 'passed' }, NO_ENV);
        expect(t.schema).toBe(API_TRANSCRIPT_SCHEMA);
        expect(t.generator.name).toBe('@civitas-cerebrum/element-interactions');
        expect(t.generator.version).toMatch(/^\d+\.\d+\.\d+/);
        expect(t.calls.map(c => [c.id, c.seq, c.request.path, c.provider])).toEqual([['c1', 1, '/auth', undefined], ['c2', 2, '/me', 'billing']]);
        expect(t.calls[0].request.body).toEqual({ username: 'dana.m', password: '••••ed-1' });
        expect(t.calls[0].response?.body).toEqual({ token: '••••1fbb' });
        expect(t.calls[1].request.headers.authorization).toBe('Bearer ••••1fbb');
        expect(t.calls[1].links).toEqual([{ from: 'c1', fromPath: 'response.body.token', toPath: 'request.headers.authorization', kind: 'inferred', display: '••••1fbb' }]);
        expect(t.redaction).toEqual({ count: 3, rules: ['header-names', 'body-keys', 'jwt', 'env-values'] });
        expect(JSON.stringify(t)).not.toContain('tok_dana_a91fbb');
        expect(JSON.stringify(t)).not.toContain('pw-invented-1');
    });

    test('a failed call has response null and its error; a non-JSON body is kept as redacted text', () => {
        const rec = new ApiTranscriptRecorder();
        rec.record(exchange('p-1', { response: undefined, error: { name: 'TypeError', message: `fetch failed for ${JWT}` } }));
        rec.record(exchange('p-2', { res: { status: 500, body: null, rawBody: `<p>${JWT}</p>` } }));
        rec.record(exchange('p-3', { res: { status: 204, body: null, rawBody: '' } }));
        const t = rec.build({ title: 't', file: 'f', status: 'failed' }, NO_ENV);
        expect(t.calls[0].response).toBeNull();
        expect(t.calls[0].error).toEqual({ name: 'TypeError', message: `fetch failed for ${maskValue(JWT)}` });
        expect(t.calls[1].response?.body).toBe(`<p>${maskValue(JWT)}</p>`);
        expect(t.calls[2].response?.body).toBeNull();
    });

    test('a response body above 64 KB keeps its first 64 KB as text, truncated, still redacted by key', () => {
        const rec = new ApiTranscriptRecorder();
        const raw = JSON.stringify({ password: 'pw-invented-1', blob: 'z'.repeat(MAX_BODY_CHARS) });
        rec.record(exchange('p-1', { res: { body: JSON.parse(raw), rawBody: raw } }));
        const call = rec.build({ title: 't', file: 'f', status: 'passed' }, NO_ENV).calls[0];
        expect(call.response?.truncated).toBe(true);
        expect(typeof call.response?.body).toBe('string');
        expect((call.response?.body as string).length).toBe(MAX_BODY_CHARS - 'pw-invented-1'.length + '••••ed-1'.length);
        expect(call.response?.body as string).not.toContain('pw-invented-1');
    });

    test('watch() records a real client; label() and addCheck() tie to the call by its id', async () => {
        const rec = new ApiTranscriptRecorder();
        const client = new WasapiClient.Builder().setBaseUrl(base).setLogHeaders(false).buildRaw();
        expect(rec.watch(client, 'local')).toBe(true);
        const res = await client.execute({ method: 'GET', path: '/ping' });
        rec.label(res, 'Robot');
        rec.label(res, undefined);
        expect(rec.addCheck(res, { kind: 'status', path: 'status', expected: 200, actual: res.status, pass: true })).toBe(true);
        const t = rec.build({ title: 't', file: 'f', status: 'passed' }, NO_ENV);
        expect(t.calls).toHaveLength(1);
        expect(t.calls[0]).toMatchObject({ actor: 'Robot', provider: 'local', request: { method: 'GET', url: `${base}/ping`, path: '/ping' }, response: { status: 200 }, checks: [{ kind: 'status', pass: true }] });
        rec.dispose();
        await client.execute({ method: 'GET', path: '/after-dispose' });
        expect(rec.size).toBe(1);
        expect(ApiTranscriptRecorder.supported).toBe(true);
    });

    test('a response the recorder never saw takes no check, and a client without the hook is not watched', async () => {
        const rec = new ApiTranscriptRecorder();
        const client = new WasapiClient.Builder().setBaseUrl(base).setLogHeaders(false).buildRaw();
        const res = await client.execute({ method: 'GET', path: '/unwatched' });
        expect(rec.addCheck(res, { kind: 'status', path: 'status', expected: 200, actual: 200, pass: true })).toBe(false);
        // An older wasapi: a client with no onExchange.
        expect(rec.watch({} as WasapiClient)).toBe(false);
        expect(rec.size).toBe(0);
    });

    test('secret checks are masked: a header check on authorization, a field check under token', () => {
        const rec = new ApiTranscriptRecorder();
        const ex = exchange('p-1');
        rec.record(ex);
        // Fake the call-id tie by recording a check through the same path a Steps call takes.
        (rec as unknown as { entries: Map<string, { checks: unknown[] }> }).entries.get('p-1')!.checks.push(
            { kind: 'header', path: 'Authorization', expected: 'Bearer tok_expected_1', actual: 'Bearer tok_actual_22', pass: false, message: `got ${JWT}` },
            { kind: 'field', path: 'auth.token', expected: 'tok_expected_1', actual: 'tok_actual_22', pass: false },
        );
        const [h, f] = rec.build({ title: 't', file: 'f', status: 'failed' }, NO_ENV).calls[0].checks;
        expect(h).toEqual({ kind: 'header', path: 'Authorization', expected: 'Bearer ••••ed_1', actual: 'Bearer ••••l_22', pass: false, message: `got ${maskValue(JWT)}` });
        expect(f).toMatchObject({ expected: '••••ed_1', actual: '••••l_22' });
    });

    test('transcriptEnabled: on by default, off by option or E2E_API_TRANSCRIPT=0', () => {
        expect(transcriptEnabled(undefined, {})).toBe(true);
        expect(transcriptEnabled(true, { E2E_API_TRANSCRIPT: '1' })).toBe(true);
        expect(transcriptEnabled(false, {})).toBe(false);
        for (const v of ['0', 'false', 'OFF', 'no']) expect(transcriptEnabled(true, { E2E_API_TRANSCRIPT: v })).toBe(false);
    });

    test('attachApiTranscript writes api-transcript.json and attaches it; nothing for zero calls', async ({}, testInfo) => {
        const empty = new ApiTranscriptRecorder();
        expect(await attachApiTranscript(empty, testInfo, { env: NO_ENV })).toBeUndefined();

        const rec = new ApiTranscriptRecorder();
        rec.record(exchange('p-1'));
        expect(await attachApiTranscript(rec, testInfo, { enabled: false, env: NO_ENV })).toBeUndefined();

        const file = await attachApiTranscript(rec, testInfo, { env: NO_ENV });
        expect(file).toBe(testInfo.outputPath('api-transcript.json'));
        const written = JSON.parse(fs.readFileSync(file!, 'utf8'));
        expect(written.test).toMatchObject({ title: testInfo.title, file: 'tests/api-transcript.spec.ts', status: 'passed', retry: testInfo.retry });
        expect(written.test.titlePath).toEqual(['TC_TRANSCRIPT_003: the recorder and the built transcript', testInfo.title]);
        const attached = testInfo.attachments.find(a => a.name === 'api-transcript');
        expect(attached?.contentType).toBe('application/json');
        expect(attached?.body).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(attached!.path!, 'utf8'))).toEqual(written);
    });

    test('attachApiTranscript never throws: a failing attach is logged and skipped', async () => {
        const rec = new ApiTranscriptRecorder();
        rec.record(exchange('p-1'));
        const broken = { title: 't', titlePath: [], file: __filename, line: 1, status: 'passed', retry: 0, outputPath: () => { throw new Error('no output dir'); }, attach: async () => undefined } as unknown as Parameters<typeof attachApiTranscript>[1];
        expect(await attachApiTranscript(rec, broken, { env: NO_ENV })).toBeUndefined();
    });

    test('transcriptTest drops the file from the title path and keeps project and line', () => {
        const info = { title: 'b', titlePath: ['api/x.spec.ts', 'suite', 'b'], file: `${process.cwd()}/tests/api/x.spec.ts`, line: 12, status: 'failed', retry: 1, project: { name: 'api' } } as unknown as Parameters<typeof transcriptTest>[0];
        expect(transcriptTest(info)).toEqual({ title: 'b', titlePath: ['suite', 'b'], file: 'tests/api/x.spec.ts', line: 12, project: 'api', status: 'failed', retry: 1 });
    });
});

// ─── Steps ───────────────────────────────────────────────────────────────────

test.describe('TC_TRANSCRIPT_004: Steps record their calls and checks', () => {
    test('actors, status/header/field checks and the carried token end up in the transcript', async ({ repo }) => {
        const steps = new Steps(repo, { apiBaseUrl: base, apiProviders: { local: base } });
        const dana = await steps.apiPost<{ token: string }>('/auth/token', { username: 'dana.m', password: 'pw-invented-1' }, { actor: 'Manager' });
        await steps.verifyApiStatus(dana, 200);
        const sam = await steps.apiPost<{ token: string }>('local', '/auth/token', { username: 'sam.k', password: 'pw-invented-2' }, { actor: 'Employee' });
        await steps.verifyApiHeader(sam, 'content-type', 'application/json');
        const anon = await steps.apiGet('/me/payslips', { actor: 'No token' });
        await steps.verifyApiStatus(anon, 401);
        await steps.verifyApiField(anon, 'error.code', 'unauthenticated');
        const mine = await steps.apiGet('local', '/me/payslips', { headers: { Authorization: `Bearer ${sam.body!.token}` }, actor: 'Employee' });
        await expect(steps.verifyApiField(mine, 'items.*.employeeId', 3307)).rejects.toThrow(/items\.\*\.employeeId.*3307.*4512.*first failing element: items\.1\.employeeId/);
        await steps.apiPut('/put', { a: 1 }, { actor: 'Manager' });
        await steps.apiPatch('/patch', { a: 1 }, { actor: 'Manager' });
        await steps.apiDelete('/delete', { actor: 'Manager' });

        const t = steps.apiTranscript.build({ title: 't', file: 'f', status: 'failed' }, NO_ENV);
        expect(t.calls.map(c => `${c.request.method} ${c.request.path} ${c.actor ?? '-'} ${c.provider ?? '-'}`)).toEqual([
            'POST /auth/token Manager -', 'POST /auth/token Employee local', 'GET /me/payslips No token -', 'GET /me/payslips Employee local',
            'PUT /put Manager -', 'PATCH /patch Manager -', 'DELETE /delete Manager -',
        ]);
        expect(t.calls[0].checks).toEqual([{ kind: 'status', path: 'status', expected: 200, actual: 200, pass: true }]);
        expect(t.calls[1].checks).toEqual([{ kind: 'header', path: 'content-type', expected: 'application/json', actual: 'application/json', pass: true }]);
        expect(t.calls[2].checks.map(c => c.kind)).toEqual(['status', 'field']);
        expect(t.calls[3].checks[0]).toMatchObject({ kind: 'field', path: 'items.*.employeeId', expected: 3307, actual: 4512, pass: false, failAt: 'items.1.employeeId' });
        expect(t.calls[3].links).toEqual([{ from: 'c2', fromPath: 'response.body.token', toPath: 'request.headers.authorization', kind: 'inferred', display: '••••7c20' }]);
        expect(t.calls[0].request.body).toEqual({ username: 'dana.m', password: '••••ed-1' });
        expect(t.calls[0].response?.headers['set-cookie']).toBe('••••th=/');
        const json = JSON.stringify(t);
        for (const secret of ['tok_sam_7c20aa7c20', 'tok_dana_a91fbba91f', 'pw-invented-1', 'sess_invented_123456']) expect(json).not.toContain(secret);
        // the actor is never sent: the server saw no such header or field
        expect(JSON.stringify(t.calls.map(c => c.request.headers))).not.toMatch(/actor/i);
    });

    test('verifyApiStatus failure: the message is redacted and capped, and the check is recorded first', async ({ repo }) => {
        const steps = new Steps(repo, { apiBaseUrl: base });
        const res = await steps.apiGet('/html');
        const err = await steps.verifyApiStatus(res, 200).then(() => null, e => e as Error);
        expect(err?.message).toBe(`Expected API status 200 but got 500. Body: <p>boom ${maskValue(JWT)}</p>`);
        const big = await steps.apiGet('/big');
        const err2 = await steps.verifyApiStatus(big, 201).then(() => null, e => e as Error);
        expect(err2!.message.length).toBeLessThan(2300);
        expect(err2!.message).toMatch(/more characters not shown/);
        const checks = steps.apiTranscript.build({ title: 't', file: 'f', status: 'failed' }, NO_ENV).calls.map(c => c.checks[0]);
        expect(checks.map(c => [c.expected, c.actual, c.pass])).toEqual([[200, 500, false], [201, 200, false]]);
        expect(checks[0].message).toContain(maskValue(JWT));
    });

    test('verifyApiHeader failure messages mask secret headers and the header list', async ({ repo }) => {
        const steps = new Steps(repo, { apiBaseUrl: base });
        const res = await steps.apiPost('/auth/token', { username: 'dana.m' });
        await expect(steps.verifyApiHeader(res, 'set-cookie', 'session=other')).rejects.toThrow('Expected header "set-cookie" to be "••••ther" but got "••••th=/"');
        const missing = await steps.verifyApiHeader(res, 'x-missing').then(() => null, e => e as Error);
        expect(missing?.message).toMatch(/"set-cookie":"••••th=\/"/);
        expect(missing?.message).not.toContain('sess_invented_123456');
        const checks = steps.apiTranscript.build({ title: 't', file: 'f', status: 'failed' }, NO_ENV).calls[0].checks;
        expect(checks.map(c => [c.kind, c.path, c.pass])).toEqual([['header', 'set-cookie', false], ['header', 'x-missing', false]]);
        expect(checks[1]).toMatchObject({ expected: null, actual: null });
    });

    test('verifyApiField failure masks a secret field and reports a missing path', async ({ repo }) => {
        const steps = new Steps(repo, { apiBaseUrl: base });
        const res = await steps.apiPost('/auth/token', { username: 'sam.k' });
        await expect(steps.verifyApiField(res, 'token', 'tok_other_00000')).rejects.toThrow('Expected API field "token" to equal "••••0000" but got "••••7c20"');
        await expect(steps.verifyApiField(res, 'user.missing', 1)).rejects.toThrow('Expected API field "user.missing" to equal 1 but got null: no value at user.missing');
        await steps.verifyApiField(res, 'user', { id: 3307 });
        const checks = steps.apiTranscript.build({ title: 't', file: 'f', status: 'failed' }, NO_ENV).calls[0].checks;
        expect(checks.map(c => c.pass)).toEqual([false, false, true]);
    });

    test('a call whose request fails keeps its actor and provider; concurrent calls keep their own actors', async ({ repo }) => {
        const dead = await new Promise<number>(resolve => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => resolve(p)); }); });
        const steps = new Steps(repo, { apiBaseUrl: base, apiProviders: { dead: `http://127.0.0.1:${dead}` } });
        await expect(steps.apiGet('dead', '/api/health', { actor: 'Ghost' })).rejects.toThrow();
        await expect(steps.apiPost('dead', '/x', { a: 1 }, { actor: 'Ghost 2' })).rejects.toThrow();
        await Promise.all([
            steps.apiGet('/one', { actor: 'Alpha' }),
            steps.apiGet('/two', { actor: 'Beta' }),
            steps.apiPut('/three', { a: 1 }),
        ]);
        await steps.apiGet('/four');
        const calls = steps.apiTranscript.build({ title: 't', file: 'f', status: 'failed' }, NO_ENV).calls;
        expect(calls[0]).toMatchObject({ provider: 'dead', actor: 'Ghost', response: null });
        expect(calls[0].error?.message).toBeTruthy();
        expect(calls[1]).toMatchObject({ provider: 'dead', actor: 'Ghost 2', response: null });
        const byPath = Object.fromEntries(calls.slice(2).map(c => [c.request.path, c.actor ?? '-']));
        expect(byPath).toEqual({ '/one': 'Alpha', '/two': 'Beta', '/three': '-', '/four': '-' });
    });

    test('actingAs labels what the call records and passes its result and errors through', async () => {
        const rec = new ApiTranscriptRecorder();
        const client = new WasapiClient.Builder().setBaseUrl(base).setLogHeaders(false).buildRaw();
        rec.watch(client);
        const res = await rec.actingAs('Robot', () => client.execute({ method: 'GET', path: '/ping' })) as { status: number };
        expect(res.status).toBe(200);
        await expect(rec.actingAs('Robot', () => Promise.reject(new Error('invented failure')))).rejects.toThrow('invented failure');
        await rec.actingAs(undefined, () => client.execute({ method: 'GET', path: '/ping' }));
        expect(rec.build({ title: 't', file: 'f', status: 'passed' }, NO_ENV).calls.map(c => c.actor ?? '-')).toEqual(['Robot', '-']);
        rec.dispose();
    });

    test('forPage copies record into the same transcript', async ({ repo, page }) => {
        const steps = new Steps(repo, { apiBaseUrl: base });
        await steps.apiGet('/one');
        const bound = steps.forPage(page);
        await bound.apiGet('/two', { actor: 'Popup' });
        expect(bound.apiTranscript).toBe(steps.apiTranscript);
        expect(steps.apiTranscript.size).toBe(2);
    });
});
