import * as fs from 'fs';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import * as wasapi from '@civitas-cerebrum/wasapi';
import type { ApiResponse, WasapiClient } from '@civitas-cerebrum/wasapi';
import type { TestInfo } from '@playwright/test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Redactor, REDACTION_RULES, isSecretHeader, isSecretKey, maskValue } from './redact';
import { log } from '../logger/Logger';

/**
 * The API transcript: every `steps.api*` call one test made, the checks made on each, and the
 * values carried from one call to the next, redacted when built. Format `achilles/api-transcript@1`
 * (Achilles ships its schema as `schemas/api-transcript.schema.json`; `achilles-flow` renders it).
 *
 * Recording needs a wasapi with the exchange hook (`WasapiClient.onExchange`, `getCallId`). With an
 * older wasapi nothing is recorded and no transcript is attached; every step works as before.
 */

export const API_TRANSCRIPT_SCHEMA = 'achilles/api-transcript@1';
/** Response bodies above this many characters are kept as their first 64 KB of raw text, `truncated: true`. */
export const MAX_BODY_CHARS = 64 * 1024;

/** One exchange as wasapi reports it (raw, unredacted). Mirrors wasapi's `ApiExchange`. */
export interface RecordedExchange {
    callId: string;
    startedAt: string;
    durationMs: number;
    request: {
        method: string;
        url: string;
        path: string;
        query?: Record<string, unknown>;
        headers: Record<string, string>;
        body?: unknown;
    };
    response?: { status: number; statusText: string; headers: Record<string, string>; body: unknown; rawBody: string };
    error?: { name: string; message: string };
}

export interface ApiCheck {
    kind: 'status' | 'header' | 'field';
    /** `'status'`; the header name; or a dot path over the response body (`*` = every element). */
    path: string;
    expected: unknown;
    actual: unknown;
    pass: boolean;
    /** First offending concrete path of a failed wildcard field check. */
    failAt?: string;
    message?: string;
}

export interface ApiLink {
    from: string;
    fromPath: string;
    toPath: string;
    kind: 'inferred' | 'declared';
    display: string;
}

export interface ApiTranscriptCall {
    id: string;
    seq: number;
    provider?: string;
    actor?: string;
    startedAt: string;
    durationMs: number;
    request: { method: string; url: string; path: string; query?: Record<string, unknown>; headers: Record<string, string>; body?: unknown };
    response?: { status: number; statusText: string; headers: Record<string, string>; body: unknown; truncated?: boolean } | null;
    error?: { name: string; message: string } | null;
    checks: ApiCheck[];
    links: ApiLink[];
}

export type ApiTestStatus = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';

export interface ApiTranscriptTest {
    title: string;
    titlePath?: string[];
    file: string;
    line?: number;
    project?: string;
    status: ApiTestStatus;
    retry?: number;
}

export interface ApiTranscript {
    schema: typeof API_TRANSCRIPT_SCHEMA;
    test: ApiTranscriptTest;
    generator: { name: string; version: string };
    redaction: { count: number; rules: string[] };
    calls: ApiTranscriptCall[];
}

interface Entry {
    exchange: RecordedExchange;
    provider?: string;
    actor?: string;
    checks: ApiCheck[];
    order: number;
}

type ExchangeSource = { onExchange?: (listener: (exchange: RecordedExchange) => void) => () => void };

/** wasapi's `getCallId`, when the installed wasapi has it. */
const wasapiGetCallId: ((response: ApiResponse<unknown>) => string | undefined) | undefined =
    typeof (wasapi as Record<string, unknown>).getCallId === 'function'
        ? (wasapi as unknown as { getCallId: (r: ApiResponse<unknown>) => string | undefined }).getCallId
        : undefined;

/**
 * Collects the exchanges of the clients it watches and the checks made on their responses, and
 * builds the redacted transcript. One per test (the `steps` fixture makes it).
 */
export class ApiTranscriptRecorder {
    private readonly entries = new Map<string, Entry>();
    private readonly unsubscribers: Array<() => void> = [];
    private order = 0;
    /** The actor of the step whose call is in flight: read when its exchange arrives, success or error. */
    private readonly actorScope = new AsyncLocalStorage<string>();

    /**
     * Records every exchange `client` makes, labelled with `provider`. Returns `false`, recording
     * nothing, when the installed wasapi has no exchange hook.
     */
    watch(client: WasapiClient, provider?: string): boolean {
        const source = client as unknown as ExchangeSource;
        if (typeof source.onExchange !== 'function') return false;
        this.unsubscribers.push(source.onExchange.call(client, exchange => this.record(exchange, provider)));
        return true;
    }

    /** Adds one raw exchange (what `watch` does for every exchange of a watched client). */
    record(exchange: RecordedExchange, provider?: string): void {
        const actor = this.actorScope.getStore();
        this.entries.set(exchange.callId, { exchange, provider: provider === 'default' ? undefined : provider, checks: [], order: this.order++, ...(actor !== undefined ? { actor } : {}) });
    }

    /**
     * Runs `call` with `actor` as the actor of every exchange it makes. The exchange is labelled when it
     * is recorded, so a call whose request fails (no response to label afterwards) keeps its actor, and
     * concurrent calls keep their own.
     */
    actingAs<R>(actor: string | undefined, call: () => Promise<R>): Promise<R> {
        return actor === undefined ? call() : this.actorScope.run(actor, call);
    }

    /** Whether the installed wasapi can tie a response to its call (needed for actors and checks). */
    static get supported(): boolean {
        return wasapiGetCallId !== undefined;
    }

    /** The recorded call that produced `response`, if any. */
    private entryFor(response: ApiResponse<unknown>): Entry | undefined {
        const id = wasapiGetCallId?.(response);
        return id === undefined ? undefined : this.entries.get(id);
    }

    /** Labels the call that produced `response` with the actor that made it (never sent over the wire). */
    label(response: ApiResponse<unknown>, actor: string | undefined): void {
        if (actor === undefined) return;
        const entry = this.entryFor(response);
        if (entry) entry.actor = actor;
    }

    /** Adds a check to the call that produced `response`. Returns `false` when that call was not recorded. */
    addCheck(response: ApiResponse<unknown>, check: ApiCheck): boolean {
        const entry = this.entryFor(response);
        if (!entry) return false;
        entry.checks.push(check);
        return true;
    }

    /** Number of recorded calls. */
    get size(): number {
        return this.entries.size;
    }

    /** Stops recording (the clients' listeners are removed). */
    dispose(): void {
        for (const off of this.unsubscribers.splice(0)) off();
    }

    /** The transcript of what was recorded, redacted with the env given (default `process.env`). */
    build(test: ApiTranscriptTest, env: NodeJS.ProcessEnv = process.env): ApiTranscript {
        return buildTranscript([...this.entries.values()], test, env);
    }
}

// ── field paths ──────────────────────────────────────────────────

export interface FieldResult {
    pass: boolean;
    actual: unknown;
    failAt?: string;
    message?: string;
}

interface Leaf { path: string; present: boolean; value: unknown }

function walk(value: unknown, segments: string[], prefix: string[]): Leaf[] {
    if (segments.length === 0) return [{ path: prefix.join('.'), present: true, value }];
    const [head, ...rest] = segments;
    if (head === '*') {
        if (Array.isArray(value)) return value.flatMap((v, i) => walk(v, rest, [...prefix, String(i)]));
        if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => walk(v, rest, [...prefix, k]));
        return [{ path: [...prefix, '*', ...rest].join('.'), present: false, value: undefined }];
    }
    if (value === null || typeof value !== 'object' || !(head in (value as object))) {
        return [{ path: [...prefix, head, ...rest].join('.'), present: false, value: undefined }];
    }
    return walk((value as Record<string, unknown>)[head], rest, [...prefix, head]);
}

/**
 * Evaluates `path` (dot notation, numeric indices, `*` = every element) over `body` against
 * `expected` with deep equality. A wildcard path passes when every element matches; `failAt` names
 * the first one that does not.
 */
export function evaluateField(body: unknown, fieldPath: string, expected: unknown): FieldResult {
    const segments = fieldPath.split('.').filter(s => s !== '');
    const wildcard = segments.includes('*');
    const leaves = walk(body, segments, []);
    const bad = leaves.find(l => !l.present || !isDeepStrictEqual(l.value, expected));
    if (!wildcard) {
        const leaf = leaves[0];
        if (!leaf.present) return { pass: false, actual: null, message: `no value at ${fieldPath}` };
        return { pass: !bad, actual: leaf.value };
    }
    if (bad) {
        return { pass: false, actual: bad.present ? bad.value : null, failAt: bad.path, ...(bad.present ? {} : { message: `no value at ${bad.path}` }) };
    }
    if (leaves.length === 0) return { pass: true, actual: [], message: `no elements at ${fieldPath}` };
    return { pass: true, actual: expected };
}

/** The response body a field path reads: the parsed JSON, else the raw text parsed, else `undefined`. */
export function responseBody(response: ApiResponse<unknown>): unknown {
    if (response.body !== null && response.body !== undefined) return response.body;
    try { return JSON.parse(response.rawBody); } catch { return undefined; }
}

// ── links ────────────────────────────────────────────────────────

/** A value distinctive enough to infer that a later request carried it from a response. */
export function isDistinctive(value: string): boolean {
    if (value.length < 8) return false;
    if (/^[-+]?\d+(\.\d+)?$/.test(value)) return false;
    return !['true', 'false', 'null'].includes(value.toLowerCase());
}

function stringLeaves(value: unknown, prefix: string, out: Array<[string, string]> = []): Array<[string, string]> {
    if (typeof value === 'string') out.push([prefix, value]);
    else if (Array.isArray(value)) value.forEach((v, i) => stringLeaves(v, `${prefix}.${i}`, out));
    else if (value !== null && typeof value === 'object') for (const [k, v] of Object.entries(value)) stringLeaves(v, `${prefix}.${k}`, out);
    return out;
}

function cookieValues(header: string): string[] {
    return header.split(/[;,]/).map(p => p.trim()).map(p => p.slice(p.indexOf('=') + 1)).filter(Boolean);
}

function responseValues(exchange: RecordedExchange): Array<[string, string]> {
    const r = exchange.response;
    if (!r) return [];
    const out = stringLeaves(r.body, 'response.body');
    for (const [name, v] of Object.entries(r.headers ?? {})) {
        const at = `response.headers.${name.toLowerCase()}`;
        out.push([at, v]);
        if (name.toLowerCase() === 'set-cookie') {
            const first = v.split(';')[0];
            out.push([at, first.slice(first.indexOf('=') + 1)]);
        }
    }
    return out;
}

function requestValues(exchange: RecordedExchange): Array<[string, string]> {
    const q = exchange.request;
    const out: Array<[string, string]> = [];
    for (const [name, v] of Object.entries(q.headers ?? {})) {
        const at = `request.headers.${name.toLowerCase()}`;
        out.push([at, v]);
        const scheme = /^(Bearer|Token)\s+(.+)$/i.exec(v);
        if (scheme) out.push([at, scheme[2]]);
        if (name.toLowerCase() === 'cookie') for (const c of cookieValues(v)) out.push([at, c]);
    }
    const query = new Map<string, string[]>();
    for (const [k, v] of Object.entries(q.query ?? {})) if (typeof v === 'string') query.set(k, [v]);
    if (q.body !== undefined) stringLeaves(q.body, 'request.body', out);
    // URL path segments, each compared whole after decoding: /api/orders/ord_123 → request.path.2.
    const pathPart = (q.path ?? '').split('?')[0];
    pathPart.split('/').slice(1).forEach((seg, i) => { if (seg) out.push([`request.path.${i}`, safeDecode(seg)]); });
    try {
        new URL(q.url).searchParams.forEach((v, k) => {
            const vals = query.get(k) ?? [];
            if (!vals.includes(v)) vals.push(v);
            query.set(k, vals);
        });
    } catch { /* not a URL */ }
    for (const [k, vals] of query) for (const v of vals) out.push([`request.query.${k}`, v]);
    return out;
}

function safeDecode(s: string): string {
    try { return decodeURIComponent(s); } catch { return s; }
}

/**
 * Inferred links, raw (before redaction): for each call, the distinctive request values (headers with
 * `Bearer ` stripped, body leaves, query values, whole URL path segments) that equal a value of
 * exactly one earlier response (body leaves, headers). Links only go from an earlier response to a
 * later request. Returns per call index the links with `from` as an index.
 */
/**
 * Protocol headers: the same few values travel in every exchange (`application/json`, a user agent, a
 * date), so a match through one of them says nothing about the flow. They never produce a link, on
 * either side.
 */
export const PROTOCOL_HEADERS: ReadonlySet<string> = new Set([
    'content-type', 'content-length', 'accept', 'accept-encoding', 'accept-language', 'connection', 'host',
    'user-agent', 'date', 'cache-control', 'pragma', 'transfer-encoding', 'vary', 'etag', 'if-none-match', 'server',
]);

/** Whether a transcript path (`request.headers.accept`, `response.headers.ETag`) is a protocol header. */
export function isProtocolHeaderPath(fieldPath: string): boolean {
    const m = /^(?:request|response)\.headers\.(.+)$/.exec(fieldPath);
    return m !== null && PROTOCOL_HEADERS.has(m[1].toLowerCase());
}

export function inferLinks(exchanges: RecordedExchange[]): Array<Array<{ from: number; fromPath: string; toPath: string; value: string }>> {
    // value → (earlier call index → first path)
    const seen = new Map<string, Map<number, string>>();
    return exchanges.map((exchange, i) => {
        const links: Array<{ from: number; fromPath: string; toPath: string; value: string }> = [];
        const done = new Set<string>();
        for (const [toPath, value] of requestValues(exchange)) {
            if (!isDistinctive(value) || isProtocolHeaderPath(toPath)) continue;
            const sources = seen.get(value);
            if (!sources || sources.size !== 1) continue;
            const [[from, fromPath]] = [...sources.entries()];
            const key = `${from}|${fromPath}|${toPath}`;
            if (done.has(key)) continue;
            done.add(key);
            links.push({ from, fromPath, toPath, value });
        }
        for (const [at, value] of responseValues(exchange)) {
            if (!isDistinctive(value) || isProtocolHeaderPath(at)) continue;
            const sources = seen.get(value) ?? new Map<number, string>();
            if (!sources.has(i)) sources.set(i, at);
            seen.set(value, sources);
        }
        return links;
    });
}

// ── building ─────────────────────────────────────────────────────

function generatorVersion(): string {
    for (const rel of ['../../package.json', '../../../package.json']) {
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, rel), 'utf8')) as { name?: string; version?: string };
            if (pkg.name === '@civitas-cerebrum/element-interactions' && pkg.version) return pkg.version;
        } catch { /* try the next */ }
    }
    return '0.0.0';
}

function pathIsSecret(fieldPath: string): boolean {
    return fieldPath.split('.').some(seg => seg !== '*' && !/^\d+$/.test(seg) && isSecretKey(seg));
}

/** Redacts a link's value for display: masked when it sits in a secret field at either end. */
function linkDisplay(value: string, fromPath: string, toPath: string, r: Redactor): string {
    const secretAt = (p: string) => {
        const m = /^(request|response)\.headers\.(.+)$/.exec(p);
        if (m) return isSecretHeader(m[2]);
        const b = /^(?:request|response)\.(?:body|query)\.(.+)$/.exec(p);
        return b ? pathIsSecret(b[1]) : false;
    };
    if (secretAt(fromPath) || secretAt(toPath)) return maskValue(value);
    const before = r.count;
    const out = r.text(value);
    r.count = before; // a link's display is not a masking of the transcript's data
    return out;
}

function buildTranscript(entries: Entry[], test: ApiTranscriptTest, env: NodeJS.ProcessEnv): ApiTranscript {
    const sorted = [...entries].sort((a, b) => (a.exchange.startedAt === b.exchange.startedAt ? a.order - b.order : a.exchange.startedAt < b.exchange.startedAt ? -1 : 1));
    const links = inferLinks(sorted.map(e => e.exchange));
    const r = new Redactor(env);
    const calls = sorted.map((entry, i): ApiTranscriptCall => {
        const { exchange } = entry;
        const q = exchange.request;
        const request: ApiTranscriptCall['request'] = {
            method: q.method,
            url: r.url(q.url),
            path: r.text(q.path),
            ...(q.query !== undefined ? { query: r.value(q.query) as Record<string, unknown> } : {}),
            headers: r.headers(q.headers),
            ...(q.body !== undefined ? { body: r.value(q.body) } : {}),
        };
        let response: ApiTranscriptCall['response'] = null;
        if (exchange.response) {
            const res = exchange.response;
            const raw = res.rawBody ?? '';
            const truncated = raw.length > MAX_BODY_CHARS;
            const body = truncated
                ? r.looseText(raw.slice(0, MAX_BODY_CHARS))
                : res.body !== null && res.body !== undefined
                    ? r.value(res.body)
                    : raw === '' ? null : r.looseText(raw);
            response = { status: res.status, statusText: res.statusText, headers: r.headers(res.headers), body, ...(truncated ? { truncated: true } : {}) };
        }
        const checks = entry.checks.map((c): ApiCheck => {
            const secret = c.kind === 'header' ? isSecretHeader(c.path) : c.kind === 'field' ? pathIsSecret(c.path) : false;
            return {
                kind: c.kind,
                path: c.path,
                expected: r.value(c.expected ?? null, secret),
                actual: r.value(c.actual ?? null, secret),
                pass: c.pass,
                ...(c.failAt !== undefined ? { failAt: c.failAt } : {}),
                ...(c.message !== undefined ? { message: r.looseText(c.message) } : {}),
            };
        });
        return {
            id: `c${i + 1}`,
            seq: i + 1,
            ...(entry.provider ? { provider: entry.provider } : {}),
            ...(entry.actor ? { actor: entry.actor } : {}),
            startedAt: exchange.startedAt,
            durationMs: Math.max(0, exchange.durationMs),
            request,
            response,
            ...(exchange.error ? { error: { name: exchange.error.name, message: r.looseText(exchange.error.message) } } : {}),
            checks,
            links: links[i].map(l => ({ from: `c${l.from + 1}`, fromPath: l.fromPath, toPath: l.toPath, kind: 'inferred' as const, display: linkDisplay(l.value, l.fromPath, l.toPath, r) })),
        };
    });
    return {
        schema: API_TRANSCRIPT_SCHEMA,
        test,
        generator: { name: '@civitas-cerebrum/element-interactions', version: generatorVersion() },
        redaction: { count: r.count, rules: [...REDACTION_RULES] },
        calls,
    };
}

// ── attaching ────────────────────────────────────────────────────

/** `E2E_API_TRANSCRIPT=0` (or false, off, no) turns the transcript off. */
export function transcriptEnabled(option: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
    if (option === false) return false;
    const v = String(env.E2E_API_TRANSCRIPT ?? '').trim().toLowerCase();
    return !['0', 'false', 'off', 'no'].includes(v);
}

export type TranscriptTestInfo = Pick<TestInfo, 'attach' | 'outputPath' | 'title' | 'titlePath' | 'file' | 'line' | 'status' | 'retry'> & { project?: { name?: string } };

/** The transcript's `test` block from Playwright's test info; the file is relative to the working directory. */
export function transcriptTest(testInfo: TranscriptTestInfo, cwd: string = process.cwd()): ApiTranscriptTest {
    const file = path.relative(cwd, testInfo.file).split(path.sep).join('/');
    const titlePath = [...(testInfo.titlePath ?? [])];
    // Playwright's titlePath starts with the file (relative to the test dir); the transcript names it in `file`.
    if (titlePath.length > 1 && /\.(c|m)?[jt]sx?$/.test(titlePath[0])) titlePath.shift();
    return {
        title: testInfo.title,
        titlePath,
        file,
        ...(typeof testInfo.line === 'number' ? { line: testInfo.line } : {}),
        ...(testInfo.project?.name ? { project: testInfo.project.name } : {}),
        status: (testInfo.status ?? 'passed') as ApiTestStatus,
        retry: testInfo.retry ?? 0,
    };
}

/**
 * At test teardown: when the transcript is on and at least one call was recorded, writes
 * `api-transcript.json` into the test's output directory and attaches that file (by path) as
 * `api-transcript` (application/json). Never throws: a transcript that cannot be written is logged and skipped.
 * Returns the written file, or `undefined`.
 */
export async function attachApiTranscript(recorder: ApiTranscriptRecorder, testInfo: TranscriptTestInfo, options: { enabled?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<string | undefined> {
    const env = options.env ?? process.env;
    try {
        if (!transcriptEnabled(options.enabled, env) || recorder.size === 0) return undefined;
        const body = `${JSON.stringify(recorder.build(transcriptTest(testInfo), env), null, 2)}\n`;
        const file = testInfo.outputPath('api-transcript.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, body);
        // By path: an inline body attachment never reaches test-results/ (Playwright keeps it in the report only).
        await testInfo.attach('api-transcript', { path: file, contentType: 'application/json' });
        return file;
    } catch (err) {
        log.warn('Could not attach the API transcript: %s', err instanceof Error ? err.message : String(err));
        return undefined;
    } finally {
        recorder.dispose();
    }
}
