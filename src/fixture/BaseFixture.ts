import { ElementInteractions } from '../playwright/ElementInteractions';
import {
    ElementRepository,
    PLATFORMS,
    PlatformNotSupportedError,
    familyOf,
    isPlatformName,
    type Platform,
} from '@civitas-cerebrum/element-repository';
import { EmailClientConfig } from '@civitas-cerebrum/email-client';
import { ContextStore } from '@civitas-cerebrum/context-store';

import {
    test as base,
    BrowserContext,
    Page,
    TestInfo,
    TestType,
    PlaywrightTestArgs,
    PlaywrightTestOptions,
    PlaywrightWorkerArgs,
    PlaywrightWorkerOptions,
} from '@playwright/test';
import { Steps } from '../steps/CommonSteps';
import { attachApiTranscript } from '../api/ApiTranscript';
import { log } from '../logger/Logger';
import { AppiumFactory } from '../appium/AppiumFactory';
import { AppNotInForegroundError, describeAppState } from '../appium/AppiumDevice';
import { AppiumSessionProvider } from '../session/AppiumSessionProvider';
import { prepareSession, RELAUNCH_TIMEOUT_MS, resolveStartTimeout, START_TIMEOUT_MS, type PreparedSession } from '../session/prepareSession';
import type { ServerOptions, SessionOptions, SessionProvider, SessionStartContext } from '../session/types';
import { strategyFor } from '../appium/platform';
import { PlatformInteractions } from './PlatformInteractions';
import { abandonedProbeCount, drainAbandonedProbes } from '../utils/poll';

type StepFixture = {
    /**
     * On `web` the Playwright facade ({@link ElementInteractions}). On a
     * platform run a {@link PlatformInteractions} with the same member names
     * (`interact`, `verify`, `extract`, `navigate`, `email`) plus `gestures`
     * and `device`, built from the Appium family; its `request` throws
     * `PlatformNotSupportedError`. Narrow with
     * `interactions instanceof PlatformInteractions` to reach `gestures` /
     * `device`.
     */
    interactions: ElementInteractions | PlatformInteractions;
    contextStore: ContextStore;
    repo: ElementRepository;
    steps: Steps;
    /**
     * The worker's WebdriverIO session (Appium family only). Requesting it on
     * `web` throws `PlatformNotSupportedError('driver', 'web')`.
     */
    driver: WebdriverIO.Browser;
};

/** The `test` object `baseFixture` returns, on every platform. */
export type BaseFixtureTest = TestType<
    PlaywrightTestArgs & PlaywrightTestOptions & StepFixture,
    PlaywrightWorkerArgs & PlaywrightWorkerOptions
>;

export interface BaseFixtureOptions {
    /**
     * The platform this run tests. Default: `process.env.E2E_PLATFORM`, else
     * `'web'` (an empty `E2E_PLATFORM` counts as unset). Read once, when
     * `baseFixture()` is called.
     *
     * - `web`: the Playwright fixtures, unchanged.
     * - `android` / `ios`: a worker-scoped Appium session (see `session`); no
     *   browser starts, and `page` / `context` throw `PlatformNotSupportedError`.
     * - `macos` / `windows`: declared, not implemented yet; the session start throws.
     *
     * The web-only options `blockedOrigins`, `mutationInjection` (unless
     * `false`), `interceptionRetry` and the object form of
     * `screenshotOnFailure` throw on a platform run instead of being ignored.
     */
    platform?: Platform;
    /** The Appium session of a platform run. Ignored on `web`. */
    session?: SessionOptions;
    /** Email credentials for the email client (SMTP/IMAP). */
    emailCredentials?: EmailClientConfig;
    /**
     * Element timeout in milliseconds for all Steps and Interactions methods
     * (click, hover, fill, verify, etc.). Default: `30000`.
     */
    timeout?: number;
    /**
     * Element resolution timeout in milliseconds for the ElementRepository.
     * Controls how long `repo.get()` waits for an element to be attached before returning.
     * Default: `15000`.
     */
    repoTimeout?: number;
    /**
     * When a click is intercepted by an overlaying element, retry it as a
     * dispatched DOM click event. Default `true` (compat). Set `false` so
     * genuine overlay bugs (stuck modals, cookie walls) fail the click —
     * recommended for adversarial/bug-discovery suites.
     */
    interceptionRetry?: boolean;
    /**
     * Regex pattern of origins to block. Routes matching this pattern are aborted
     * before each test. Useful for blocking tracking, analytics, or third-party scripts
     * that slow down tests.
     *
     * @example
     * ```ts
     * blockedOrigins: /(googletagmanager\.com|posthog\.com|klaviyo\.com)/
     * ```
     */
    blockedOrigins?: RegExp;
    /**
     * Configure automatic screenshots on test failure.
     * - `true` — capture full-page screenshot (default behavior)
     * - `false` — disable failure screenshots
     * - `{ fullPage?: boolean }` — configure screenshot options
     *
     * Default: `{ fullPage: true }`
     */
    screenshotOnFailure?: boolean | { fullPage?: boolean };
    /**
     * Base URL for the default API client. When set, `steps.apiGet/apiPost/...`
     * can be called without a provider name and will dispatch against this URL.
     *
     * @example `apiBaseUrl: 'https://api.example.com'`
     */
    apiBaseUrl?: string;
    /**
     * Named API providers for multi-service testing. Each entry creates a
     * separate `WasapiClient` accessible by name: `steps.apiGet('billing', '/users')`.
     *
     * @example
     * ```ts
     * apiProviders: {
     *   billing: 'https://billing.example.com',
     *   auth: 'https://auth.example.com',
     * }
     * ```
     */
    apiProviders?: Record<string, string>;
    /**
     * Attach the test's API transcript: every `steps.api*` call (request, response, the
     * `verifyApiStatus` / `verifyApiHeader` / `verifyApiField` checks on it, and the values carried
     * from one call to the next), redacted, as `api-transcript` (application/json), also written to
     * `api-transcript.json` in the test's output directory. Format `achilles/api-transcript@1`;
     * Achilles' `achilles-flow` renders it as a flow page and a captioned video.
     *
     * Attached only when the test made at least one API call. `E2E_API_TRANSCRIPT=0` turns it off for
     * a run. Needs a wasapi with the exchange hook; with an older one nothing is recorded.
     * Default: `true`.
     */
    apiTranscript?: boolean;
    /**
     * Connection string for the default SQL client. When set, `steps.sqlQuery/
     * sqlExecute/...` can be called without a provider name.
     *
     * @example `dbUrl: 'postgres://bookhive:bookhive@localhost:5432/bookhive'`
     */
    dbUrl?: string;
    /**
     * Named SQL connections for multi-database testing. Each entry creates a
     * separate `SqlClient` accessible by name: `steps.sqlQuery('analytics', sql)`.
     */
    dbProviders?: Record<string, string>;
    /**
     * Connect-timeout (ms) applied to every SQL client, so an unreachable `dbUrl`
     * fails fast in CI instead of hanging on the first query.
     *
     * @example `dbConnectTimeoutMs: 5000`
     */
    dbConnectTimeoutMs?: number;
    /**
     * Forward browser-level mutation injection to every page and frame of the
     * test's browser context. Behavioural mutation runners (e.g.
     * `achilles-mutate`) set a payload per mutation run; with this option on,
     * the fixture applies it so the project needs no hand-written hook:
     *
     * - `E2E_MUTATION_RUN` — the explicit opt-in. Nothing is injected unless
     *   it is `1`/`true`/`yes`; the other two variables are then reported as
     *   ignored (`log.warn` plus a `mutation-injection-ignored` annotation).
     * - `E2E_MUTATION_INIT` — a JS string, added with
     *   `context.addInitScript({ content })`, so it runs before the page's own
     *   scripts in every page and child frame.
     * - `E2E_MUTATION_CSS` — a CSS string, adopted as a constructable
     *   stylesheet from an init script of its own: in place before the first
     *   script of the document, unaffected by a `style-src`
     *   Content-Security-Policy, and not dependent on a `load` event.
     *
     * A mutated run is never silent: activation logs a warning and pushes a
     * `mutation-injection` annotation, every page load is sampled for proof
     * that the injection applied, and anything unprovable is reported as a
     * `mutation-injection-error` annotation — so a failure is never
     * misattributed to the application under test.
     *
     * - `true` — inject and report.
     * - `{ strict: true }` — additionally *fail* the test when a non-empty
     *   injection cannot be proven to have applied (malformed init JS, CSS
     *   that parses to no rules, a stylesheet the browser refused, or no
     *   document reporting the injection), rather than scoring the run as a
     *   surviving mutant.
     *
     * Inert when the opt-in or the payload is absent (the runner's `noop`
     * control). Default: `false`.
     */
    mutationInjection?: boolean | { strict?: boolean };
}

/** Mutation injection read from the environment; empty or whitespace-only values are absent. */
export interface MutationInjection {
    init?: string;
    css?: string;
}

/** Behaviour knobs for {@link forwardMutationInjection}. */
export interface MutationInjectionOptions {
    /**
     * Fail instead of warning when a non-empty injection cannot be proven to
     * have applied — malformed `E2E_MUTATION_INIT`, CSS that parses to no
     * rules, a stylesheet the browser refused to adopt, or no document
     * reporting the injection at all.
     */
    strict?: boolean;
}

/**
 * The live injection, plus the read-back that proves it applied. Returned by
 * {@link forwardMutationInjection}; `baseFixture` calls `verify()` when the
 * test ends.
 */
export interface MutationInjectionHandle {
    /** What was forwarded. Empty object when the injection was inert. */
    injection: MutationInjection;
    /**
     * Samples every open page's self-report and returns one human-readable
     * line per problem found during the whole run. Empty array means the
     * injection is proven to have been applied in at least one document.
     */
    verify(): Promise<string[]>;
}

/** The explicit opt-in. Without it `E2E_MUTATION_INIT` / `E2E_MUTATION_CSS` are ignored. */
export const MUTATION_RUN_VAR = 'E2E_MUTATION_RUN';
const MUTATION_INIT_VAR = 'E2E_MUTATION_INIT';
const MUTATION_CSS_VAR = 'E2E_MUTATION_CSS';
/** Window property the in-page applier writes its self-report to. */
const MUTATION_REPORT_KEY = '__eiMutationInjection';

/** The in-page report, projected to serialisable fields. */
interface PageMutationReport {
    cssRequested: boolean;
    cssApplied: boolean;
    cssRuleCount: number;
    cssError?: string;
    /** Rules carrying a selector (`@media` and friends excluded). */
    selectors: number;
    /** How many of those selectors match something in this document right now. */
    matched: number;
}

/**
 * Pushes a report-visible annotation when running inside a Playwright test.
 * No-ops outside a test-runner context (library consumers driving a raw
 * `BrowserContext`), where the `log.warn` line is the only signal.
 */
function annotateMutation(type: string, description: string): void {
    try {
        // test.info() throws when no test is running; the catch is the guard
        // that makes this a no-op for library consumers.
        base.info().annotations.push({ type, description });
    } catch {
        /* not in a test context — the log.warn is the only signal */
    }
}

/**
 * Reads `E2E_MUTATION_INIT` / `E2E_MUTATION_CSS` from `env` (default
 * `process.env`) — but only when the run is explicitly opted in with
 * `E2E_MUTATION_RUN` (`1`/`true`/`yes`).
 *
 * Without the opt-in, present-but-ignored variables are reported (`log.warn`
 * plus a `mutation-injection-ignored` annotation) and `{}` is returned. That
 * is the guard against a value left behind by an earlier mutation run in the
 * same CI job, exported by a shell profile, or committed to a `.env` that this
 * package's `dotenv` call loads — any of which would otherwise mutate a normal
 * run with nothing in the report to say so.
 */
export function readMutationInjection(env: NodeJS.ProcessEnv = process.env): MutationInjection {
    const init = env[MUTATION_INIT_VAR]?.trim();
    const css = env[MUTATION_CSS_VAR]?.trim();
    const present = [init ? MUTATION_INIT_VAR : '', css ? MUTATION_CSS_VAR : ''].filter(Boolean);
    if (present.length === 0) return {};

    const optIn = env[MUTATION_RUN_VAR]?.trim().toLowerCase();
    if (!optIn || optIn === '0' || optIn === 'false' || optIn === 'no') {
        const detail = `${present.join(' and ')} ${present.length > 1 ? 'are' : 'is'} set but ${MUTATION_RUN_VAR} is not — `
            + `ignoring them: this run is NOT mutated. A mutation runner must set ${MUTATION_RUN_VAR}=1 alongside the payload, `
            + `so a leftover value from a previous run, a shell profile or a committed .env cannot silently mutate a normal run.`;
        log.warn(detail);
        annotateMutation('mutation-injection-ignored', detail);
        return {};
    }
    return { ...(init ? { init } : {}), ...(css ? { css } : {}) };
}

/**
 * Source of the in-page applier. Attaches the CSS through CSSOM — a
 * constructable stylesheet adopted by the document — and records what
 * happened on `window.__eiMutationInjection`.
 *
 * CSSOM rather than `page.addStyleTag`, for three reasons the style-element
 * route gets wrong: a `Content-Security-Policy: style-src 'self'` header
 * blocks an inline `<style>` (the element lands, the rules never apply) while
 * leaving CSSOM untouched; running from an init script means the rules are in
 * place before the document's first script instead of on `load`, which never
 * fires while a subresource hangs; and parse failures become an observable
 * `cssError`/`cssRuleCount` instead of a browser-side shrug.
 */
function mutationApplierSource(injection: MutationInjection): string {
    return `(() => {
    const report = { cssRequested: ${JSON.stringify(Boolean(injection.css))}, cssApplied: false, cssRuleCount: 0 };
    const css = ${JSON.stringify(injection.css ?? '')};
    if (css) {
        try {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(css);
            report.cssRuleCount = sheet.cssRules.length;
            if (report.cssRuleCount === 0) throw new Error('the CSS parsed to zero rules — check it is valid CSS');
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
            report.cssApplied = true;
            report.sheet = sheet;
        } catch (error) {
            report.cssError = (error && error.message) ? error.message : String(error);
        }
    }
    try { window[${JSON.stringify(MUTATION_REPORT_KEY)}] = report; } catch (error) { /* locked-down window */ }
})();`;
}

/** Expression that projects the in-page report, including live selector matches. */
const MUTATION_READBACK_SOURCE = `(() => {
    const report = window[${JSON.stringify(MUTATION_REPORT_KEY)}];
    if (!report) return null;
    let selectors = 0;
    let matched = 0;
    try {
        const rules = report.sheet ? report.sheet.cssRules : [];
        for (const rule of rules) {
            if (!rule.selectorText) continue;
            selectors++;
            try { if (document.querySelector(rule.selectorText)) matched++; } catch (error) { matched++; }
        }
    } catch (error) { /* sheet unreadable — the applied flag is the proof that matters */ }
    return {
        cssRequested: report.cssRequested,
        cssApplied: report.cssApplied,
        cssRuleCount: report.cssRuleCount,
        cssError: report.cssError,
        selectors,
        matched,
    };
})()`;

/**
 * Applies mutation injection to a browser context: the init script to every
 * page and child frame created or navigated from now on, and the CSS through
 * CSSOM from an init script of its own — so it is in place before the
 * document's first script, survives a `load` event that never fires, and is
 * not blocked by a `style-src` Content-Security-Policy. Pages that already
 * exist get the CSS applied to their current document immediately; their
 * current document cannot receive the init script (nothing can run "before
 * the page's scripts" in a document that already ran them), only their next
 * navigation does.
 *
 * A non-empty injection is announced — `log.warn` plus a `mutation-injection`
 * annotation — so no run is ever mutated without the report saying so, and
 * every page load is sampled for proof that it took. Failures are surfaced:
 * `log.warn` plus a `mutation-injection-error` annotation, and, with
 * `{ strict: true }`, a thrown error from here (malformed init) or from
 * `verify()` (CSS that never applied).
 *
 * A no-op when `injection` is empty.
 */
export async function forwardMutationInjection(
    context: BrowserContext,
    injection: MutationInjection = readMutationInjection(),
    options: MutationInjectionOptions = {},
): Promise<MutationInjectionHandle> {
    const { init, css } = injection;
    const strict = options.strict === true;
    if (!init && !css) return { injection, verify: async () => [] };

    const problems: string[] = [];
    const record = (message: string): void => {
        if (problems.includes(message)) return;
        problems.push(message);
        log.warn(message);
        annotateMutation('mutation-injection-error', message);
    };
    const warnOnly = (message: string): void => {
        log.warn(message);
        annotateMutation('mutation-injection-warning', message);
    };

    const parts = [init ? `init script (${init.length} chars)` : '', css ? `CSS (${css.length} chars)` : ''].filter(Boolean);
    const active = `mutation injection ACTIVE — this run is mutated: ${parts.join(' and ')}. `
        + `A failure in this test may be the injected mutation rather than a defect in the application under test.`;
    log.warn(active);
    annotateMutation('mutation-injection', active);

    if (init) {
        try {
            // Compiles without executing: a SyntaxError surfaces here, in Node,
            // instead of only as a page error the test never looks at.
            new Function(init);
        } catch (error) {
            const message = `${MUTATION_INIT_VAR} is not valid JavaScript (${error instanceof Error ? error.message : String(error)}) — `
                + `it throws inside the page and injects nothing.`;
            if (strict) {
                log.warn(message);
                annotateMutation('mutation-injection-error', message);
                throw new Error(`mutationInjection (strict): ${message}`);
            }
            record(message);
        }
    }

    await context.addInitScript({ content: mutationApplierSource(injection) });
    if (init) await context.addInitScript({ content: init });

    let sawDocument = false;
    let sawSelectors = false;
    let everMatched = false;

    const sample = async (page: Page, reportReadFailure = false): Promise<void> => {
        if (page.isClosed()) return;
        const report = await page.evaluate<PageMutationReport | null>(MUTATION_READBACK_SOURCE)
            .catch((error: unknown) => {
                // Mid-navigation or closing: the load sampler gets another turn,
                // and `verify()` says so out loud rather than reading nothing.
                if (reportReadFailure) {
                    warnOnly(`could not read the mutation injection report from ${page.url()} `
                        + `(${error instanceof Error ? error.message.split('\n')[0] : String(error)}) — this page is unverified.`);
                }
                return undefined;
            });
        if (!report) return;
        sawDocument = true;
        if (report.cssRequested && !report.cssApplied) {
            record(`the mutation CSS did not apply in ${page.url()} — ${report.cssError ?? 'no reason reported'}`);
        }
        if (report.selectors > 0) sawSelectors = true;
        if (report.matched > 0) everMatched = true;
    };

    if (css) {
        // Already-open pages never ran the init script for their current
        // document, so apply it there by hand.
        for (const page of context.pages()) {
            await page.evaluate(mutationApplierSource(injection)).catch((error: unknown) => {
                warnOnly(`could not apply the mutation CSS to the already-open ${page.url()} `
                    + `(${error instanceof Error ? error.message.split('\n')[0] : String(error)}) — its next navigation will carry it.`);
            });
        }
    }
    if (init) {
        const loaded = context.pages().filter(page => page.url() !== 'about:blank');
        if (loaded.length > 0) {
            warnOnly(`${MUTATION_INIT_VAR} cannot reach a document that has already run its scripts — `
                + `${loaded.length} page(s) open before forwarding keep their current document unmutated until the next navigation.`);
        }
    }

    const watch = (page: Page) => { page.on('load', () => { void sample(page); }); };
    context.pages().forEach(watch);
    context.on('page', watch);

    return {
        injection,
        async verify(): Promise<string[]> {
            for (const page of context.pages()) await sample(page, true);
            if (!sawDocument) {
                record(`the mutation injection never reached a document — no page in the context reported it, so nothing was mutated.`);
            }
            if (css && sawSelectors && !everMatched) {
                // A warning, not a failure: an SPA can add the targeted node
                // between the samples, and a pseudo-element selector never
                // matches `querySelector` even though it styles the page.
                warnOnly(`the mutation CSS was applied but none of its selectors matched an element in any document sampled `
                    + `during this run — the mutation may have been a no-op, which would be scored as a surviving mutant.`);
            }
            return [...problems];
        },
    };
}

/**
 * Resolves the `platform` option: the option, else
 * `process.env.E2E_PLATFORM`, else `'web'`. An empty `E2E_PLATFORM` counts as unset.
 * A value that is not a {@link Platform} throws, naming where it came from.
 */
export function resolvePlatform(option: unknown, env: NodeJS.ProcessEnv = process.env): Platform {
    const value = option !== undefined ? option : (env.E2E_PLATFORM === '' ? undefined : env.E2E_PLATFORM);
    if (value === undefined) return 'web';
    if (!isPlatformName(value)) {
        const source = option !== undefined ? 'baseFixture option "platform"' : 'E2E_PLATFORM';
        throw new Error(`${source} is "${String(value)}", which is not a platform. Expected one of: ${PLATFORMS.join(', ')}.`);
    }
    return value;
}

/**
 * The options that only mean something on a Playwright page. Given on a
 * platform run they throw instead of being ignored.
 */
function webOnlyOptionsGiven(options: BaseFixtureOptions | undefined): string[] {
    if (!options) return [];
    const given: string[] = [];
    if (options.blockedOrigins !== undefined) given.push('blockedOrigins');
    if (options.mutationInjection !== undefined && options.mutationInjection !== false) given.push('mutationInjection');
    if (options.interceptionRetry !== undefined) given.push('interceptionRetry');
    if (typeof options.screenshotOnFailure === 'object' && options.screenshotOnFailure !== null) {
        given.push('screenshotOnFailure ({ fullPage })');
    }
    return given;
}

/**
 * Extends a Playwright `test` with the StepFixture surface — `repo`, `steps`,
 * `interactions`, `contextStore`, `driver` — for the platform chosen when this
 * function is called (`options.platform`, else `E2E_PLATFORM`, else `web`).
 *
 * **web** — `repo` / `steps` / `interactions` on the Playwright `page`, and a
 * `page` wrapper that attaches a failure screenshot on every failed test.
 * `driver` throws `PlatformNotSupportedError('driver', 'web')`.
 *
 * **android / ios** — one WebdriverIO session per worker, opened through
 * `options.session.provider` (default {@link AppiumSessionProvider}) with
 * exactly the capabilities file's content, `onSessionStarted` called once,
 * closed at worker teardown. Before every test the app under test is
 * relaunched (terminate + activate) unless `session.reset` is `'none'`, and
 * the test body starts only once it is in the foreground
 * (`session.relaunchTimeout`, default 15000ms; otherwise the setup fails).
 * On iOS an activation that WebDriverAgent answers with its launch timeout
 * is retried once inside that budget. Opening the session is bounded by
 * `session.startTimeout` (default 600000ms), the worker fixture's own timeout.
 * A failed setup (relaunch, foreground wait, `onSessionStarted`) gets a
 * `setup-error` text attachment (the error and the last app state) and the
 * screenshot and page source when the device still answers.
 * `repo` has the platform as its active platform; `steps` and `interactions`
 * are built from an `AppiumFactory`. No browser starts: `page` and `context`
 * throw `PlatformNotSupportedError`. A failed test gets the device screenshot
 * (`failure-screenshot`, image/png) and the page source (`page-source`,
 * text/xml) attached.
 * A lookup a timed-out check left running is stopped and waited for after
 * the body, before that evidence and before the next relaunch: the check
 * aborted it when it gave up, so it ends with the driver call it was in, and
 * a failing device test normally takes about one driver call longer; the
 * wait is capped ({@link ABANDONED_LOOKUP_DRAIN_MS}), first
 * extends the test's timeout by that cap when it has something to wait for, warns and
 * annotates the test when lookups are still running at the cap, and never
 * fails a test nor replaces its error (see {@link drainAbandonedLookups}).
 *
 * @param baseTest - The Playwright `test` (or an already-extended test) to build on.
 * @param locatorPath - Absolute or project-relative path to `page-repository.json`.
 * @param options - Optional fixture overrides: `platform`, `session`, `timeout`
 *   (element-op default, 30000ms), `repoTimeout` (element resolution, 15000ms),
 *   `emailCredentials`, `blockedOrigins` (route filter), `screenshotOnFailure`,
 *   `mutationInjection` (forward an opted-in `E2E_MUTATION_INIT` /
 *   `E2E_MUTATION_CSS` payload to every page and frame of the context,
 *   announcing and verifying it).
 * @returns A new Playwright `test` object exposing the StepFixture surface.
 */
export function baseFixture<T extends {}>(
    baseTest: ReturnType<typeof base.extend<T>>,
    locatorPath: string,
    options?: BaseFixtureOptions
): BaseFixtureTest {
    const platform = resolvePlatform(options?.platform);
    if (familyOf(platform) === 'appium') {
        const webOnly = webOnlyOptionsGiven(options);
        if (webOnly.length > 0) {
            throw new Error(
                `baseFixture: ${webOnly.join(', ')} ${webOnly.length > 1 ? 'are' : 'is'} web-only and cannot be honoured on platform `
                + `"${platform}". Remove ${webOnly.length > 1 ? 'them' : 'it'} from the options of this platform run.`,
            );
        }
        return platformFixture(baseTest as typeof base, locatorPath, platform, options);
    }
    return webFixture(baseTest as typeof base, locatorPath, options);
}

function webFixture(baseTest: typeof base, locatorPath: string, options: BaseFixtureOptions | undefined): BaseFixtureTest {
    const mutationConfig = options?.mutationInjection ?? false;
    const mutationEnabled = mutationConfig !== false;
    const mutationStrict = typeof mutationConfig === 'object' ? mutationConfig.strict === true : false;

    const screenshotConfig = options?.screenshotOnFailure ?? true;
    const screenshotEnabled = screenshotConfig !== false;
    const screenshotFullPage = typeof screenshotConfig === 'object'
        ? (screenshotConfig.fullPage ?? true)
        : true;

    return baseTest.extend<StepFixture>({
        context: async ({ context }, use) => {
            if (!mutationEnabled) {
                await use(context);
                return;
            }
            const mutation = await forwardMutationInjection(context, readMutationInjection(), { strict: mutationStrict });
            await use(context);
            const problems = await mutation.verify();
            // Already logged and annotated one by one; strict turns them into a
            // failure so an injection that never applied cannot be scored as a
            // surviving mutant.
            if (problems.length > 0 && mutationStrict) {
                throw new Error(`mutationInjection (strict): the injection cannot be proven to have applied:\n- ${problems.join('\n- ')}`);
            }
        },
        repo: async ({ page }, use) => {
            // `web` is the active platform, so a page name resolves to
            // its web entry even when the file also holds android / ios pages.
            await use(new ElementRepository(page, locatorPath, { platform: 'web', defaultTimeout: options?.repoTimeout }));
        },
        steps: async ({ repo }, use, testInfo) => {
            const steps = new Steps(repo, {
                emailCredentials: options?.emailCredentials,
                timeout: options?.timeout,
                interceptionRetry: options?.interceptionRetry,
                apiBaseUrl: options?.apiBaseUrl,
                apiProviders: options?.apiProviders,
                dbUrl: options?.dbUrl,
                dbProviders: options?.dbProviders,
                dbConnectTimeoutMs: options?.dbConnectTimeoutMs,
            });
            await use(steps);
            await attachApiTranscript(steps.apiTranscript, testInfo, { enabled: options?.apiTranscript });
            await steps.closeDbConnections();
        },
        interactions: async ({ page }, use) => {
            await use(new ElementInteractions(page, { emailCredentials: options?.emailCredentials, timeout: options?.timeout, interceptionRetry: options?.interceptionRetry }));
        },
        contextStore: async ({ }, use) => {
            await use(new ContextStore());
        },
        driver: async ({ }, use) => {
            throw new PlatformNotSupportedError('driver', 'web');
        },
        page: async ({ page }, use, testInfo) => {
            if (options?.blockedOrigins) {
                await page.route(options.blockedOrigins, (route) => route.abort());
            }
            await use(page);
            if (screenshotEnabled && testInfo.status !== testInfo.expectedStatus) {
                const screenshot = await page.screenshot({ fullPage: screenshotFullPage });
                await testInfo.attach('failure-screenshot', {
                    body: screenshot,
                    contentType: 'image/png',
                });
            }
        },
    });
}

/** The worker's open session. */
interface PlatformSession {
    driver: WebdriverIO.Browser;
    prepared: PreparedSession;
    /**
     * The `onSessionStarted` failure, if any. Every test of the worker raises
     * it, so the test can attach evidence (a worker fixture cannot).
     */
    startError?: unknown;
}

type PlatformWorkerFixtures = { _eiPlatformSession: PlatformSession };
type PlatformTestFixtures = StepFixture & { _eiPlatformTest: void; _eiFactory: AppiumFactory };

function platformFixture(
    baseTest: typeof base,
    locatorPath: string,
    platform: Platform,
    options: BaseFixtureOptions | undefined,
): BaseFixtureTest {
    const screenshotEnabled = options?.screenshotOnFailure !== false;
    // Needed when the fixtures are declared, before the session is prepared.
    const startTimeout = resolveStartTimeout(options?.session?.startTimeout);

    const extended = baseTest.extend<PlatformTestFixtures, PlatformWorkerFixtures>({
        // One session per worker, opened lazily by the first test that needs it.
        _eiPlatformSession: [async ({ }, use) => {
            const prepared = prepareSession(platform, options?.session);
            const provider = options?.session?.provider ?? new AppiumSessionProvider();
            const deadline = Date.now() + startTimeout - startTimeoutMargin(startTimeout);
            const driver = await startSession(provider, prepared.context, startTimeout);
            try {
                let startError: unknown;
                const hook = options?.session?.onSessionStarted;
                if (hook) {
                    const left = Math.max(1, deadline - Date.now());
                    try {
                        await withTimeout(() => hook(driver), left,
                            `session.onSessionStarted (what was left of session.startTimeout ${startTimeout} ms)`);
                    } catch (error) {
                        startError = error;
                    }
                }
                await use({ driver, prepared, startError });
            } finally {
                // Stop a lookup a check abandoned and let it end before the session closes. Never throws.
                await drainAbandonedLookups(driver, 'at worker teardown');
                // Never throws: a failing or hanging stop must not hide an
                // onSessionStarted / test error, nor stall the worker teardown.
                await stopSession(provider, driver);
            }
        }, { scope: 'worker', timeout: startTimeout }],

        // Per test: relaunch the app before it, attach the evidence after a failure.
        // A lookup a timed-out check abandoned is stopped and waited for
        // (capped, never throwing) after the body, before the evidence and the
        // next relaunch, so its last driver call ends on the launch it started on.
        _eiPlatformTest: [async ({ _eiPlatformSession }, use, testInfo) => {
            const { driver, prepared, startError } = _eiPlatformSession;
            try {
                if (startError !== undefined) throw startError;
                if (prepared.reset === 'relaunch') {
                    // Normally drained already after the previous test; this catches one still running past its cap.
                    await drainAbandonedLookups(driver, 'before the relaunch', testInfo, ABANDONED_LOOKUP_DRAIN_MS, 'setup');
                    await relaunchApp(driver, platform, prepared);
                }
            } catch (error) {
                await attachSetupEvidence(driver, testInfo, error, platform, prepared.appId, screenshotEnabled);
                throw error;
            }
            await use();
            await drainAbandonedLookups(driver, 'after the test', testInfo);
            if (testFailed(testInfo)) {
                await attachPlatformEvidence(driver, testInfo, screenshotEnabled);
            }
        }, { auto: true }],

        _eiFactory: async ({ _eiPlatformSession }, use) => {
            const { driver, prepared } = _eiPlatformSession;
            await use(new AppiumFactory(driver, platform, { timeout: options?.timeout, appId: prepared.appId }));
        },
        driver: async ({ _eiPlatformSession }, use) => {
            await use(_eiPlatformSession.driver);
        },
        repo: async ({ _eiPlatformSession }, use) => {
            await use(new ElementRepository(_eiPlatformSession.driver, locatorPath, { platform, defaultTimeout: options?.repoTimeout }));
        },
        steps: async ({ _eiFactory, repo }, use, testInfo) => {
            // The factory owns timeout and interception: neither is passed here.
            const steps = new Steps(_eiFactory, repo, {
                emailCredentials: options?.emailCredentials,
                apiBaseUrl: options?.apiBaseUrl,
                apiProviders: options?.apiProviders,
                dbUrl: options?.dbUrl,
                dbProviders: options?.dbProviders,
                dbConnectTimeoutMs: options?.dbConnectTimeoutMs,
            });
            await use(steps);
            await attachApiTranscript(steps.apiTranscript, testInfo, { enabled: options?.apiTranscript });
            await steps.closeDbConnections();
        },
        interactions: async ({ _eiFactory }, use) => {
            const interactions = new PlatformInteractions(_eiFactory, { emailCredentials: options?.emailCredentials });
            await use(interactions);
        },
        contextStore: async ({ }, use) => {
            await use(new ContextStore());
        },
        // No browser on a platform run: nothing here depends on Playwright's
        // page, context or browser, and asking for them is an error.
        page: async ({ }, use) => {
            throw new PlatformNotSupportedError('page', platform);
        },
        context: async ({ }, use) => {
            throw new PlatformNotSupportedError('context', platform);
        },
    });
    return extended as unknown as BaseFixtureTest;
}

/**
 * WebDriverAgent's answer when XCTest gave up launching the app it was asked
 * to activate (`XCTDaemonErrorDomain` code 5, "Timed out attempting to launch
 * app."). Only this text is matched: the domain and code alone are not.
 */
const IOS_LAUNCH_TIMEOUT = /Timed out attempting to launch app/i;

/**
 * Whether `error` is the driver's own app launch timeout: on iOS the
 * WebDriverAgent text {@link IOS_LAUNCH_TIMEOUT}. No other platform's
 * error is matched.
 *
 * @internal Exported for the tests; not part of the package entry point.
 */
export function isAppLaunchTimeout(platform: Platform, error: unknown): boolean {
    if (platform !== 'ios' || error === undefined || error === null) return false;
    return IOS_LAUNCH_TIMEOUT.test(errorText(error));
}

/**
 * The `'relaunch'` reset: terminates and activates the app under test, then
 * waits until it is in the foreground (polling `mobile: queryAppState` for
 * `session.relaunchTimeout`), so the test body never starts on the home
 * screen or another app.
 *
 * An activation the driver answers with its launch timeout
 * ({@link isAppLaunchTimeout}) is retried once and logged as a warning; the
 * retried activation and the foreground wait after it share the
 * `relaunchTimeout` budget. A second failure, and any other error, fails the
 * setup at once, naming the phase (terminate, activate, foreground wait), the
 * app id, the platform and the budget. An app that never reaches the
 * foreground fails the setup with the last app state.
 *
 * @internal Exported for the tests; not part of the package entry point.
 */
export async function relaunchApp(
    driver: WebdriverIO.Browser,
    platform: Platform,
    prepared: Pick<PreparedSession, 'appId' | 'relaunchTimeout'>,
): Promise<void> {
    const device = new AppiumFactory(driver, platform, { appId: prepared.appId }).createDevice();
    const budget = prepared.relaunchTimeout;
    const appId = prepared.appId ?? '';
    const failed = (phase: string, error: unknown) => new Error(
        `session.reset 'relaunch' failed in phase "${phase}" for app "${appId}" on platform "${platform}": ${errorText(error)}. `
        + `The test did not start. (session.relaunchTimeout: ${budget} ms for the foreground wait, shared with a retried `
        + "activation; terminate and the first activation run under the driver's own command timeout.)",
        { cause: error },
    );

    try {
        await device.terminateApp();
    } catch (error) {
        throw failed('terminate', error);
    }

    let waitBudget = budget;
    let retried = false;
    try {
        await device.activateApp();
    } catch (error) {
        if (!isAppLaunchTimeout(platform, error)) throw failed('activate', error);
        log.warn(
            'session.reset \'relaunch\': app "%s" did not launch on platform "%s" (%s); '
            + 'activating it once more within session.relaunchTimeout (%d ms).',
            appId, platform, errorText(error), budget,
        );
        const deadline = Date.now() + budget;
        retried = true;
        try {
            await withTimeout(() => device.activateApp(), budget, 'the retried activateApp');
        } catch (retryError) {
            throw failed('activate (retried once after a launch timeout)', retryError);
        }
        waitBudget = Math.max(0, deadline - Date.now());
    }

    try {
        await device.waitForAppInForeground(waitBudget);
    } catch (error) {
        if (!(error instanceof AppNotInForegroundError)) throw failed('foreground wait', error);
        throw new Error(
            `session.reset 'relaunch': app "${error.appId}" is not in the foreground on platform "${error.platform}" `
            + (retried
                ? `within session.relaunchTimeout ${budget} ms (activation retried once after a launch timeout; `
                    + 'the retried activation and the foreground wait share that budget; '
                : `${error.timeout} ms after it was terminated and activated (`)
            + `${describeAppState(error.lastState, error.lastError)}). `
            + `The test did not start. If the app needs longer to come up, raise session.relaunchTimeout `
            + `(default ${RELAUNCH_TIMEOUT_MS} ms).`,
            { cause: error },
        );
    }
}

/** The message of an error, else the value as text. */
function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Attaches what is known about a failed platform setup (relaunch, foreground
 * wait, `onSessionStarted`): `setup-error` (text/plain) with the error text
 * and the last app state, then the screenshot and page source as for a failed
 * test. The app state comes from the error when it carries one, else from one
 * `mobile: queryAppState` given up after `timeoutMs`. Best-effort throughout:
 * it never throws, so the original error is what fails the test.
 *
 * @internal Exported for the tests; not part of the package entry point.
 */
export async function attachSetupEvidence(
    driver: WebdriverIO.Browser,
    testInfo: Pick<TestInfo, 'attach'>,
    error: unknown,
    platform: Platform,
    appId: string | undefined,
    screenshot: boolean,
    timeoutMs: number = EVIDENCE_TIMEOUT_MS,
): Promise<void> {
    try {
        const state = await lastAppState(driver, error, platform, appId, timeoutMs);
        const text = `${error instanceof Error && error.stack ? error.stack : errorText(error)}\n\n${state}\n`;
        await testInfo.attach('setup-error', { body: text, contentType: 'text/plain' });
    } catch (attachError) {
        log.warn('Could not attach the setup error: %s', errorText(attachError));
    }
    await attachPlatformEvidence(driver, testInfo, screenshot, timeoutMs);
}

/** The last app state as text: from the error chain when it carries one, else one bounded query. */
async function lastAppState(
    driver: WebdriverIO.Browser,
    error: unknown,
    platform: Platform,
    appId: string | undefined,
    timeoutMs: number,
): Promise<string> {
    for (let e: unknown = error; e instanceof Error; e = e.cause) {
        if (e instanceof AppNotInForegroundError) return describeAppState(e.lastState, e.lastError);
    }
    if (!appId) return 'app state unknown (no app id)';
    try {
        const state = await withTimeout(() => strategyFor(platform).queryAppState(driver, appId), timeoutMs, 'queryAppState');
        return describeAppState(state);
    } catch (queryError) {
        return `app state could not be read: ${errorText(queryError)}`;
    }
}

/**
 * A test that did not end as expected: the same trigger as the web failure
 * screenshot. A failure under `test.fail()` is expected and gets no evidence;
 * an unexpected pass under `test.fail()` does.
 */
function testFailed(testInfo: TestInfo): boolean {
    return testInfo.status !== testInfo.expectedStatus;
}

/** How long one evidence command (screenshot, page source) may take before it is given up, in ms. */
export const EVIDENCE_TIMEOUT_MS = 10_000;

/**
 * Attaches the device screenshot and the page source of a failed test.
 * Each is best-effort: a failure to collect one is logged and
 * never replaces the test's own failure. Each command is given up after
 * `timeoutMs`, so a dead device cannot stall the teardown.
 *
 * @internal Exported for the tests; not part of the package entry point.
 */
export async function attachPlatformEvidence(
    driver: WebdriverIO.Browser,
    testInfo: Pick<TestInfo, 'attach'>,
    screenshot: boolean,
    timeoutMs: number = EVIDENCE_TIMEOUT_MS,
): Promise<void> {
    const wd = driver as unknown as { takeScreenshot(): Promise<string>; getPageSource(): Promise<string> };
    if (screenshot) {
        try {
            const png = await withTimeout(() => wd.takeScreenshot(), timeoutMs, 'takeScreenshot');
            await testInfo.attach('failure-screenshot', { body: Buffer.from(png, 'base64'), contentType: 'image/png' });
        } catch (error) {
            log.warn('Could not attach the failure screenshot: %s', error instanceof Error ? error.message : String(error));
        }
    }
    try {
        const source = await withTimeout(() => wd.getPageSource(), timeoutMs, 'getPageSource');
        await testInfo.attach('page-source', { body: source, contentType: 'text/xml' });
    } catch (error) {
        log.warn('Could not attach the page source: %s', error instanceof Error ? error.message : String(error));
    }
}

/** How long closing the worker's session may take before it is given up, in ms. */
export const STOP_TIMEOUT_MS = EVIDENCE_TIMEOUT_MS;

/**
 * How long the platform fixture waits for the device lookups a timed-out
 * check left running, in ms (see {@link drainAbandonedLookups}).
 *
 * The lookups are aborted first, so the wait is normally one driver call
 * (the one in flight). The cap is kept at one whole `.byText()` pass, the
 * longest a probe could run if it did not stop (measured about 3.7 s for
 * 16 cells on the iOS simulator, 3.05 to 3.57 s cold for 11 cells on a real
 * Android phone), with a margin of more than 2.5x: it bounds a driver call
 * that hangs, and stays below the 15 s default relaunch budget that
 * follows it.
 */
export const ABANDONED_LOOKUP_DRAIN_MS = 10_000;

/** What {@link drainAbandonedLookups} uses of Playwright's `TestInfo`. */
export type DrainTestInfo = Pick<TestInfo, 'annotations' | 'timeout' | 'setTimeout'> & { project?: { timeout: number } };

/**
 * Stops the device lookups a check gave up on, then waits, up to `capMs`,
 * for them to finish (`drainAbandonedProbes` on the session's driver).
 *
 * A check that times out while one of its lookups is still running (a
 * `.byText()` pass reading a long list) aborts that lookup's signal: it
 * starts no further driver call. The call already in flight cannot be
 * stopped, and neither can a read on an element a lookup already returned
 * (it does not carry the signal); the probe only starts no new one after
 * it. Waiting here lets that last call end on the app launch it started
 * on, before the failure evidence and the next relaunch; after a relaunch
 * an element it holds would be stale, and WebdriverIO would find it again
 * with a whole new lookup, delaying the next test. The wait is therefore
 * normally about one driver call, not the rest of a pass.
 *
 * Never throws, so it cannot replace the test's own error or fail a passing
 * test. When lookups are still running at the cap, it prints a warning and
 * adds a `warning` annotation to the test (when given) naming how many and
 * for how long, then carries on.
 *
 * The wait runs inside a test's timeout (its setup, or the teardown slot
 * Playwright gives after the body), so when there is something to wait for
 * and a test is given, the timeout of the part it runs in is first extended
 * by `capMs`: the wait never makes a test run out of time. A timeout of `0`
 * (none) is left alone.
 *
 * @param when - Where the fixture is, for the warning (e.g. `'after the test'`).
 * @param phase - `'setup'` (before the body: the test's own timeout) or
 *   `'teardown'` (after the body: Playwright's teardown slot, the larger of
 *   the project and the test timeout).
 * @internal Exported for the tests; not part of the package entry point.
 */
export async function drainAbandonedLookups(
    driver: WebdriverIO.Browser,
    when: string,
    testInfo?: DrainTestInfo,
    capMs: number = ABANDONED_LOOKUP_DRAIN_MS,
    phase: 'setup' | 'teardown' = 'teardown',
): Promise<void> {
    try {
        if (testInfo && abandonedProbeCount(driver) > 0) {
            const projectTimeout = testInfo.project?.timeout ?? 0;
            const base = phase === 'setup'
                ? testInfo.timeout
                // Playwright's teardown slot: the larger of the two, none if either is none.
                : (testInfo.timeout === 0 || projectTimeout === 0 ? 0 : Math.max(projectTimeout, testInfo.timeout));
            if (base > 0) testInfo.setTimeout(base + capMs);
        }
        const result = await drainAbandonedProbes(driver, capMs);
        if (result.stillRunning === 0) return;
        const message = `${result.stillRunning} device lookup(s) abandoned by a timed-out check still running ${when}, `
            + `after waiting ${result.waitedMs} ms (the oldest for ${result.longestRunningMs} ms); carrying on. `
            + 'They may still send driver commands to the device.';
        console.warn(`[element-interactions] ${message}`);
        testInfo?.annotations.push({ type: 'warning', description: message });
    } catch (error) {
        log.warn('Could not wait for the abandoned device lookups: %s', error instanceof Error ? error.message : String(error));
    }
}

/**
 * Closes the worker's session at teardown. Best-effort, like the evidence: a
 * `provider.stop()` that throws is logged and never replaces an error already
 * on its way (an `onSessionStarted` failure); one that does not settle within
 * `timeoutMs` is given up, so a dead device cannot stall the teardown.
 *
 * @internal Exported for the tests; not part of the package entry point.
 */
export async function stopSession(
    provider: Pick<SessionProvider, 'stop'>,
    driver: WebdriverIO.Browser,
    timeoutMs: number = STOP_TIMEOUT_MS,
): Promise<void> {
    try {
        await withTimeout(() => provider.stop(driver), timeoutMs, 'session stop');
    } catch (error) {
        log.warn('Could not close the platform session: %s', error instanceof Error ? error.message : String(error));
    }
}

/**
 * How much of `session.startTimeout` is kept back so the library's own
 * session-start error comes before Playwright's generic fixture timeout:
 * a tenth of it, at most 5000 ms.
 *
 * @internal Exported for the tests; not part of the package entry point.
 */
export function startTimeoutMargin(startTimeout: number): number {
    return Math.min(5000, Math.floor(startTimeout / 10));
}

/** The server URL without credentials, for error messages. */
function describeServer(server: ServerOptions): string {
    const port = server.port === undefined ? '' : `:${server.port}`;
    return `${server.protocol ?? 'http'}://${server.hostname ?? ''}${port}${server.path ?? ''}`;
}

/**
 * Opens the worker's session through `provider`, bounded by `startTimeout`
 * minus {@link startTimeoutMargin}. A start that fails or does not answer in
 * time throws an error naming the server (without credentials), the platform
 * and the budget; the start's own error is kept as the cause. A session that
 * arrives after the budget is closed when it arrives.
 *
 * @internal Exported for the tests; not part of the package entry point.
 */
export async function startSession(
    provider: Pick<SessionProvider, 'start' | 'stop'>,
    context: SessionStartContext,
    startTimeout: number,
): Promise<WebdriverIO.Browser> {
    const budget = startTimeout - startTimeoutMargin(startTimeout);
    const where = `session start on ${describeServer(context.server)} for platform "${context.platform}"`;
    const pending = Promise.resolve().then(() => provider.start(context));
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<'expired'>(resolve => { timer = setTimeout(() => resolve('expired'), budget); });
    let outcome: WebdriverIO.Browser | 'expired';
    try {
        outcome = await Promise.race([pending, expired]);
    } catch (error) {
        throw new Error(`${where} failed: ${errorText(error)}`, { cause: error });
    } finally {
        clearTimeout(timer);
    }
    if (outcome === 'expired') {
        // A session that still opens is closed, so it does not outlive the run.
        pending.then(late => stopSession(provider, late), () => undefined);
        throw new Error(
            `${where}: no session within ${budget} ms (session.startTimeout ${startTimeout} ms, minus `
            + `${startTimeout - budget} ms kept so this error comes before the fixture timeout). Check that the server is `
            + 'reachable and the device free; a cold real-device start can need several minutes: raise session.startTimeout '
            + `(default ${START_TIMEOUT_MS} ms) if it was still starting.`,
        );
    }
    return outcome;
}

/** Runs `call`, rejecting when it has not settled after `ms`. The timer never outlives the race. */
async function withTimeout<T>(call: () => Promise<T>, ms: number, name: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const pending = Promise.resolve().then(call);
    // A late rejection of the abandoned call must not become an unhandled rejection.
    pending.catch(() => undefined);
    const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${name} did not answer within ${ms} ms`)), ms);
    });
    try {
        return await Promise.race([pending, expired]);
    } finally {
        clearTimeout(timer);
    }
}
