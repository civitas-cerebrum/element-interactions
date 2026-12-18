import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { AddressInfo } from 'net';

/**
 * Runs tests/api-transcript-run/*.pw.ts in a child Playwright process and reads its JSON report and
 * output directory: the `steps` fixture attaches `api-transcript` at teardown (with the test's final
 * status) and writes `api-transcript.json`, only when a call was made and the transcript is on.
 */

interface JsonAttachment { name: string; contentType: string; body?: string; path?: string }
interface JsonResult { status: string; attachments: JsonAttachment[] }
interface JsonSpec { title: string; tests: Array<{ projectName: string; results: JsonResult[] }> }
interface JsonSuite { specs?: JsonSpec[]; suites?: JsonSuite[] }

const specs = (suite: JsonSuite): JsonSpec[] => [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specs)];
const ROOT = path.resolve(__dirname, '..');
const SECRET_PASSWORD = 'pw-invented-2';
const TOKEN = 'tok_sam_7c20aa7c20';

let server: http.Server;
let url = '';

function startServer(): Promise<http.Server> {
    const srv = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.writeHead(req.url === '/me/payslips' && !req.headers.authorization ? 401 : 200, { 'content-type': 'application/json' });
            if (req.url === '/auth/token') return res.end(JSON.stringify({ token: TOKEN }));
            if (req.url === '/me/payslips') return res.end(JSON.stringify({ employeeId: 3307, items: [{ employeeId: 3307 }, { employeeId: 4512 }] }));
            return res.end('{}');
        });
    });
    return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

// The server lives in this process, so the child is awaited (a sync spawn would block the server).
async function run(extraEnv: NodeJS.ProcessEnv): Promise<{ results: Map<string, JsonResult>; out: string }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ei-transcript-run-'));
    const report = path.join(dir, 'report.json');
    const out = path.join(dir, 'out');
    const env: NodeJS.ProcessEnv = { ...process.env, EI_TRANSCRIPT_API_URL: url, EI_TRANSCRIPT_OUT: out, PLAYWRIGHT_JSON_OUTPUT_NAME: report, TESTER_DEBUG: 'false', ...extraEnv };
    for (const key of ['E2E_PLATFORM', 'TEST_WORKER_INDEX', 'TEST_PARALLEL_INDEX', 'E2E_API_TRANSCRIPT']) if (!(key in extraEnv)) delete env[key];
    const child = spawn(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '-c', 'tests/api-transcript-run/playwright.config.ts'], { cwd: ROOT, env });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    const code = await new Promise<number | null>(resolve => child.on('close', resolve));
    if (!fs.existsSync(report)) throw new Error(`nested run wrote no report (exit ${code}):\n${output}`);
    const json = JSON.parse(fs.readFileSync(report, 'utf-8')) as { suites: JsonSuite[] };
    const results = new Map<string, JsonResult>();
    for (const s of json.suites.flatMap(specs)) for (const t of s.tests) results.set(`${t.projectName}: ${s.title}`, t.results[0]);
    return { results, out };
}

const transcriptOf = (r: JsonResult | undefined) => {
    const a = r?.attachments.find(x => x.name === 'api-transcript');
    // attached by path, so the file is in test-results/ for achilles-flow's dir mode
    return a ? { attachment: a, json: JSON.parse(fs.readFileSync(a.path!, 'utf8')) } : undefined;
};

const transcriptFiles = (dir: string): string[] => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => path.basename(f) === 'api-transcript.json').map(f => path.join(dir, f));
};

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
    server = await startServer();
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
});

test.describe('TC_TRANSCRIPT_RUN: the fixture attaches the transcript at teardown', () => {
    let first: { results: Map<string, JsonResult>; out: string };

    test.beforeAll(async () => {
        test.setTimeout(240_000);
        first = await run({});
    });

    test('a passing test gets api-transcript (application/json), redacted, with its checks and the carried token', () => {
        const r = first.results.get('api: passing chain');
        expect(r?.status).toBe('passed');
        const t = transcriptOf(r);
        expect(t?.attachment.contentType).toBe('application/json');
        expect(t?.attachment.body).toBeUndefined();
        expect(t?.attachment.path).toMatch(/api-transcript.*\.json$/);
        expect(t?.json).toMatchObject({
            schema: 'achilles/api-transcript@1',
            test: { title: 'passing chain', titlePath: ['payslips', 'passing chain'], file: 'tests/api-transcript-run/transcript.pw.ts', project: 'api', status: 'passed', retry: 0 },
            generator: { name: '@civitas-cerebrum/element-interactions' },
        });
        const [login, mine] = t!.json.calls;
        expect(login).toMatchObject({ id: 'c1', seq: 1, actor: 'Employee', request: { method: 'POST', path: '/auth/token', body: { username: 'sam.k', password: '••••ed-2' } }, checks: [{ kind: 'status', pass: true }] });
        expect(mine.links).toEqual([{ from: 'c1', fromPath: 'response.body.token', toPath: 'request.headers.authorization', kind: 'inferred', display: '••••7c20' }]);
        expect(mine.checks).toEqual([{ kind: 'field', path: 'employeeId', expected: 3307, actual: 3307, pass: true }]);
        const text = JSON.stringify(t!.json);
        expect(text).not.toContain(SECRET_PASSWORD);
        expect(text).not.toContain(TOKEN);
    });

    test('a failing test gets the transcript with status failed and the failed wildcard check', () => {
        const t = transcriptOf(first.results.get('api: failing field check'));
        expect(t?.json.test.status).toBe('failed');
        expect(t?.json.calls[1].checks).toEqual([{ kind: 'field', path: 'items.*.employeeId', expected: 3307, actual: 4512, pass: false, failAt: 'items.1.employeeId', message: expect.stringContaining('items.1.employeeId') }]);
    });

    test('a test that made no API call gets no transcript', () => {
        const r = first.results.get('api: no API call');
        expect(r?.status).toBe('passed');
        expect(transcriptOf(r)).toBeUndefined();
    });

    test('apiTranscript: false attaches nothing', () => {
        expect(first.results.get('off: option off')?.status).toBe('passed');
        expect(transcriptOf(first.results.get('off: option off'))).toBeUndefined();
    });

    test('api-transcript.json is written into each recorded test\'s output directory', () => {
        const files = transcriptFiles(first.out);
        expect(files).toHaveLength(2);
        const titles = files.map(f => JSON.parse(fs.readFileSync(f, 'utf8')).test.title).sort();
        expect(titles).toEqual(['failing field check', 'passing chain']);
    });

    test('E2E_API_TRANSCRIPT=0 turns it off for the whole run', async () => {
        test.setTimeout(240_000);
        const off = await run({ E2E_API_TRANSCRIPT: '0' });
        expect(off.results.get('api: passing chain')?.status).toBe('passed');
        for (const r of off.results.values()) expect(transcriptOf(r)).toBeUndefined();
        expect(transcriptFiles(off.out)).toEqual([]);
    });
});
