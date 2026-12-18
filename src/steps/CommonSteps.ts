import { AsyncLocalStorage } from 'node:async_hooks';
import { isNoMatchAnswer, resolveConfirmed } from '../utils/visibility';
import { Page, Response, Locator } from '@playwright/test';
import { ElementRepository, Element, WebElement, ElementResolutionOptions, SelectionStrategy } from '@civitas-cerebrum/element-repository';
import type { Platform } from '@civitas-cerebrum/element-repository';
import { PlaywrightFactory } from '../playwright/PlaywrightFactory';
import { BrowserRequest } from '../playwright/BrowserRequest';
import { requireWebElement } from '../playwright/requireWebElement';
import type { IInteractionFactory } from '../interfaces/IInteractionFactory';
import type { IInteractions } from '../interfaces/IInteractions';
import type { IVerifications } from '../interfaces/IVerifications';
import type { IExtractions } from '../interfaces/IExtractions';
import type { INavigation } from '../interfaces/INavigation';
import type { IUtils } from '../interfaces/IUtils';
import { toScrollIntoViewOptions } from './scrollContainer';
import type { IGestures, LongPressOptions, PinchOptions, ScreenSwipeOptions, ScrollStepOptions, SwipeDirection, SwipeOptions, ZoomOptions } from '../interfaces/IGestures';
import type { DeviceVerifyOptions, HideKeyboardOptions, IDevice, Orientation, PermissionState } from '../interfaces/IDevice';
import { PlatformNotSupportedError, isFatalDriverError } from '@civitas-cerebrum/element-repository';
import { actionFamilyOf, assertFactoryFamily, requireDevicePlatform, requireWebPlatform } from './platformGuard';
import type { ElementActionFamily } from './platformGuard';
import { EmailClient, EmailClientConfig, EmailSendOptions, EmailReceiveOptions, ReceivedEmail, EmailMarkOptions, EmailMarkAction, EmailFilter } from '@civitas-cerebrum/email-client';
import { WasapiClient, ApiResponse } from '@civitas-cerebrum/wasapi';
import { ApiTranscriptRecorder, evaluateField, responseBody } from '../api/ApiTranscript';
import { Redactor, redactedBody, capText, isSecretHeader, isSecretKey } from '../api/redact';

/** Options of `steps.apiGet` / `apiPost`. `actor` labels the call in the API transcript and is never sent. */
export interface ApiCallOptions {
    query?: Record<string, string>;
    headers?: Record<string, string>;
    /** Who makes the call, e.g. `'Manager'`: shown in the API transcript and flow view, never sent over the wire. */
    actor?: string;
}
import { SqlClient, SqlResult, QueryBuilder, UnsupportedEngineException } from '@civitas-cerebrum/sql-client';
import { StepOptions, DropdownSelectOptions, TextVerifyOptions, CountVerifyOptions, DragAndDropOptions, ListedElementOptions, ListedElementMatch, VerifyListedOptions, GetListedDataOptions, FillFormValue, GetAllOptions, ScreenshotOptions, IsVisibleOptions, StorageVerifyOptions, WindowVerifyOptions, VisualMatchOptions, VisualMaskTarget } from '../enum/Options';
import type { BrowserResponse, BrowserRequestOptions } from '../playwright/BrowserRequest';
import { ExpectNoRequestOptions, WaitUntilState, WaitForNetworkIdleOptions, LoadState } from '../playwright/PlaywrightNavigation';
import { stepLog as log } from '../logger/Logger';
import { ElementAction } from './ElementAction';
import { isListEntry, requireListedMatch } from './listEntry';
import { ExpectBuilder } from './ExpectMatchers';

/**
 * `options` without its `undefined` fields, or `undefined` when none is set:
 * a gesture step hands its family only the options the caller gave, so the
 * family's own defaults apply to the rest.
 */
function definedOptions<T extends object>(options: T): Partial<T> | undefined {
    const entries = Object.entries(options).filter(([, value]) => value !== undefined);
    return entries.length > 0 ? Object.fromEntries(entries) as Partial<T> : undefined;
}

/**
 * `JSON.stringify` that never throws — `bigint` and circular references would
 * otherwise blow up a verifier's description string before its poll even runs.
 * Falls back to `String(value)` on any serialisation error.
 */
function safeStringify(value: unknown): string {
    try {
        const json = JSON.stringify(value);
        return json === undefined ? String(value) : json;
    } catch {
        return String(value);
    }
}

/**
 * Marker for the resolution-target guard `Steps.forPage` installs on its
 * derived repository view, so binding a `Steps` that is itself page-bound
 * inherits the guard instead of stacking another layer of it.
 */
const RESOLUTION_GUARD = Symbol('element-interactions.resolutionGuard');

/**
 * The `ElementRepository` query methods that resolve one or more `Element`s
 * through the driver. `getSelector`, `getSelectorRaw` and `getPagePlatform` are
 * pure repository lookups that never touch the driver, so they need no guard.
 */
const RESOLVING_REPO_METHODS = ['get', 'getAll', 'getRandom', 'getByText', 'getByAttribute', 'getByIndex', 'getVisible', 'getByRole'] as const;

/** `page.url()` for an error message, without letting a closed page mask the error. */
function describePage(page: Page | undefined): string {
    try {
        return page ? page.url() : 'unknown';
    } catch {
        return 'unknown';
    }
}

/**
 * Throws unless every `Element` just resolved through `repo` belongs to the page
 * `repo.driver` reports. This is the check that `forPage`'s rebinding actually
 * worked: the `driver` getter alone only proves what the repository *says* its
 * page is, while this proves where resolution *landed*. An element-repository
 * that captured its driver at construction (instead of reading `_driver` on
 * every resolution, as 0.3.x does) would otherwise hand back steps that act on
 * the opener while reporting the popup.
 *
 * Non-Playwright elements carry no `locator`, and `Locator.page()` only exists
 * from Playwright 1.19 while the peer range allows older drivers — both skip
 * the check rather than fail a legitimate call.
 */
function assertResolvedOnDriver(repo: ElementRepository, method: string, args: unknown[], resolved: unknown): void {
    const expectedPage = repo.driver as Page | undefined;
    for (const element of Array.isArray(resolved) ? resolved : [resolved]) {
        const locator = (element as WebElement | null | undefined)?.locator;
        if (!locator || typeof locator.page !== 'function') continue;
        const actualPage = locator.page();
        if (actualPage === expectedPage) continue;
        throw new Error(
            `forPage: repository resolution escaped the bound page. "${String(args[1])}.${String(args[0])}" `
            + `(via repo.${method}) resolved on ${describePage(actualPage)} instead of the bound ${describePage(expectedPage)}. `
            + 'The installed @civitas-cerebrum/element-repository does not read its driver from "_driver" on every resolution, '
            + 'so these steps would act on the opener; pin the dependency to a version whose resolution path does (0.3.1 is known good).'
        );
    }
}

/**
 * Installs {@link assertResolvedOnDriver} on `view` for every driver-resolving
 * repository method. The wrappers validate against the *receiver's* driver, not
 * a captured page, so a view derived from a view (a popup opened from a popup)
 * is guarded correctly by the inherited wrapper.
 */
function guardResolutionTarget(view: ElementRepository): void {
    const members = view as unknown as Record<string, unknown>;
    for (const name of RESOLVING_REPO_METHODS) {
        const method = members[name];
        if (typeof method !== 'function') continue;
        if ((method as unknown as Record<symbol, unknown>)[RESOLUTION_GUARD]) continue;
        const guarded = async function (this: ElementRepository, ...args: unknown[]): Promise<unknown> {
            const resolved = await (method as (...callArgs: unknown[]) => Promise<unknown>).apply(this, args);
            assertResolvedOnDriver(this, name, args, resolved);
            return resolved;
        };
        Object.defineProperty(guarded, RESOLUTION_GUARD, { value: true });
        Object.defineProperty(view, name, { value: guarded, writable: true, configurable: true, enumerable: false });
    }
}

/** Options of {@link Steps.whenItAppears}. */
export interface WhenItAppearsOptions {
    /** How many times the handler may run; unlimited when left out. */
    times?: number;
    /**
     * Device platforms: for how long after this call the screen is also checked right before every step (one quick
     * read per step), for a screen that can arrive after the one a step acts on is already showing (a prompt a few
     * seconds after launch). Default 10 000 ms. While a step waits for its element, the screen is checked whatever
     * this is. Calling `whenItAppears` again for the same element starts the window again (after a relaunch).
     * The web ignores it: Playwright checks before every action at no cost.
     */
    watchMs?: number;
}

/** A screen registered with {@link Steps.whenItAppears} on a device platform. */
interface DeviceInterrupt {
    elementName: string;
    pageName: string;
    handler: () => Promise<unknown>;
    remaining: number;
    watchUntil: number;
}

/** Options for `new Steps(...)`, in both constructor forms. */
export interface StepsOptions {
    emailCredentials?: EmailClientConfig;
    timeout?: number;
    /**
     * When a click is intercepted by an overlaying element, retry it as a
     * dispatched DOM click event. Default `true` (compat). Set `false` so
     * genuine overlay bugs (stuck modals, cookie walls) fail the click.
     * Used when `Steps` builds its own `PlaywrightFactory` (the repository form).
     */
    interceptionRetry?: boolean;
    apiBaseUrl?: string;
    apiProviders?: Record<string, string>;
    dbUrl?: string;
    dbProviders?: Record<string, string>;
    /**
     * Connect-timeout (ms) applied to every SQL client, so a wrong/unreachable
     * `dbUrl` fails fast in CI instead of hanging on the first query.
     */
    dbConnectTimeoutMs?: number;
}

/** `true` for an `IInteractionFactory` (the factory constructor form), `false` for an `ElementRepository`. */
function isInteractionFactory(value: unknown): value is IInteractionFactory {
    return typeof value === 'object' && value !== null
        && typeof (value as IInteractionFactory).createInteractions === 'function'
        && typeof (value as IInteractionFactory).family === 'string';
}

/** `true` for anything usable as the repository argument (resolves elements through `get`). */
function isElementRepository(value: unknown): value is ElementRepository {
    return typeof value === 'object' && value !== null
        && typeof (value as ElementRepository).get === 'function';
}

/**
 * The factory form's single timeout: the factory's own (read through its
 * utils, which every family implements). A `StepsOptions.timeout` that differs
 * from it throws instead of letting the family members and the chains disagree.
 */
function factoryTimeout(utils: IUtils, optionTimeout: number | undefined): number {
    const timeout = utils.getTimeout();
    if (optionTimeout !== undefined && optionTimeout !== timeout) {
        throw new Error(
            `new Steps(factory, repo, options): options.timeout (${optionTimeout}ms) conflicts with the factory's timeout `
            + `(${timeout}ms). In the factory form the timeout belongs to the factory: build the factory with `
            + `{ timeout: ${optionTimeout} } and leave it out of the Steps options (or pass the same value).`,
        );
    }
    return timeout;
}

/**
 * The factory form's interception behaviour: the factory's own when it has
 * one (`PlaywrightFactory.interceptionRetry`). A `StepsOptions.interceptionRetry`
 * that differs from it, or that is set for a factory without the setting (the
 * Appium family has no intercepted clicks), throws instead of being ignored.
 */
function factoryInterceptionRetry(factory: IInteractionFactory, optionRetry: boolean | undefined): boolean | undefined {
    const own = (factory as { interceptionRetry?: unknown }).interceptionRetry;
    const factoryRetry = typeof own === 'boolean' ? own : undefined;
    if (optionRetry !== undefined && optionRetry !== factoryRetry) {
        throw new Error(
            factoryRetry === undefined
                ? `new Steps(factory, repo, options): options.interceptionRetry is set, but the "${factory.family}" factory `
                  + 'has no interception setting, so it would be ignored. Leave it out of the Steps options.'
                : `new Steps(factory, repo, options): options.interceptionRetry (${optionRetry}) conflicts with the factory's `
                  + `(${factoryRetry}). In the factory form it belongs to the factory: build the factory with `
                  + `{ interceptionRetry: ${optionRetry} } and leave it out of the Steps options (or pass the same value).`,
        );
    }
    return factoryRetry;
}

/**
 * The factory form's Playwright page (Playwright family only; `undefined`
 * otherwise). Elements resolve through `repo.driver` while the family members
 * act on the factory's page, so the two must be the same page: a mismatch
 * throws here instead of resolving on one page and acting on another.
 */
function factoryPage(factory: IInteractionFactory, repo: ElementRepository): Page | undefined {
    if (factory.family !== 'playwright') return undefined;
    const driver = repo.driver as Page | undefined;
    const own = (factory as { page?: unknown }).page;
    if (own !== undefined && own !== driver) {
        throw new Error(
            'new Steps(factory, repo, options): the PlaywrightFactory acts on a different page than the repository '
            + "resolves on (repo.driver). Build both on the same page, or use steps.forPage(page) to bind another page.",
        );
    }
    return (own as Page | undefined) ?? driver;
}

/**
 * The `Steps` class serves as a unified Facade for test orchestration.
 * It combines element acquisition (via `@civitas-cerebrum/element-repository`) with
 * Playwright interactions, navigation, and verifications to keep test files clean,
 * readable, and free of raw locators.
 */
export class Steps {
    /** The family factory every UI member comes from. */
    private readonly factory: IInteractionFactory;
    private repo: ElementRepository;
    /** The Playwright page (Playwright family only); steps reach it through {@link webPage}. */
    private page: Page | undefined;
    private interact: IInteractions;
    private navigate: INavigation;
    private extract: IExtractions;
    private verify: IVerifications;
    private gestures: IGestures;
    private device: IDevice;
    /** Session-aware browser requests (Playwright family only). */
    private request: BrowserRequest | undefined;
    private utils: IUtils;
    /** The screens {@link whenItAppears} registered on a device platform. */
    private interrupts: DeviceInterrupt[] = [];
    /**
     * Set inside a {@link whenItAppears} handler (async context, not a flag): the handler's own steps do not check
     * the screens again, while any other step running at the same time still waits for the handler (below).
     */
    private readonly inInterruptHandler = new AsyncLocalStorage<true>();
    /**
     * The check (and the handler it started) running now. One runs at a time. A step that timed out while its poll
     * ran a handler goes on with the handler still running; the next step's lookup waits for it to end first, so
     * the handler's commands never interleave with the next step's.
     */
    private interruptRun: Promise<boolean> | undefined;
    /** The check handed to every wait while a screen is registered (device platforms); see {@link setInterruptCheck}. */
    private interruptCheck: (() => Promise<boolean>) | undefined;
    /** The repository as given; on a device {@link repo} wraps it so every lookup checks the registered screens. */
    private rawRepo!: ElementRepository;
    /** The last lookup and when: a repeat of it soon after is a poll (a verification waiting). */
    private lastLookup: { key: string; at: number } | undefined;
    /** When a polling lookup last checked the registered screens: at most once a second. */
    private lastPollCheck = 0;
    /** The web locators {@link whenItAppears} registered, for {@link stopWatching}. */
    private webInterrupts = new Map<string, Locator>();
    private email: EmailClient | null;
    private apiClients: Map<string, WasapiClient>;
    /**
     * Every `api*` call of these steps and the checks made on them, for the API transcript the
     * fixture attaches at teardown (`apiTranscript` option). Shared with `forPage()` copies.
     */
    readonly apiTranscript: ApiTranscriptRecorder;
    /** Lazily-built SqlClient cache, keyed by provider name (constructed on first DB step). */
    private dbClients: Map<string, SqlClient>;
    /** Provider name → connection string. Clients are built on first use so a missing driver fails at the first DB step, not at fixture setup. */
    private dbConfigs: Map<string, string>;
    private dbConnectTimeoutMs?: number;
    private timeout?: number;
    private interceptionRetry?: boolean;
    /** Constructor options minus the client registries — re-applied by `forPage()`. */
    private pageIndependentOptions: { emailCredentials?: EmailClientConfig; timeout?: number; interceptionRetry?: boolean; dbConnectTimeoutMs?: number };

    /**
     * Builds Steps on an explicit driver family: every UI member comes from
     * `factory` (`PlaywrightFactory` for `web`, the Appium family's factory for
     * a device session). Nothing about the platform is global or static, so two
     * `Steps` on two factories live side by side.
     *
     * Web-only steps (URL, tabs, storage, network, HTML, CSS, file upload,
     * dropdowns, hover, right-click, keyboard, visual match, ...) throw
     * `PlatformNotSupportedError(step, platform)` off the Playwright family.
     * API, SQL and email steps work on every platform.
     *
     * @param factory - The driver family to act through; its `platform` is the platform of these steps.
     * @param repo - The `ElementRepository` elements are resolved from (built for the same platform; for a
     *   `PlaywrightFactory`, on the factory's page).
     * @param options - As in the repository form, except that `timeout` and `interceptionRetry` belong to the
     *   factory: every step, chain and matcher uses the factory's timeout. Passing either here is allowed only with
     *   the factory's own value; a different value throws.
     * @throws If `repo` is not a repository, if the factory's `family` is not its `platform`'s family, if a
     *   `PlaywrightFactory`'s page is not `repo.driver`, or if `timeout` / `interceptionRetry` conflict with the factory.
     */
    constructor(factory: IInteractionFactory, repo: ElementRepository, options?: StepsOptions);
    /**
     * Builds web Steps on the repository's driver: the Playwright page is
     * `repo.driver` and the Playwright family is built on it
     * (`PlaywrightFactory`), exactly as before the factory form existed.
     * (Declared last so `ConstructorParameters<typeof Steps>` keeps naming this form.)
     *
     * @param repo - An initialized `ElementRepository` with your locators and the bound driver.
     * @param options - Optional configuration: emailCredentials, timeout, interceptionRetry, apiBaseUrl, apiProviders, dbUrl, dbProviders, dbConnectTimeoutMs.
     */
    constructor(repo: ElementRepository, options?: StepsOptions);
    constructor(
        repoOrFactory: ElementRepository | IInteractionFactory,
        repoOrOptions?: ElementRepository | StepsOptions,
        maybeOptions?: StepsOptions,
    ) {
        let options: StepsOptions | undefined;
        if (isInteractionFactory(repoOrFactory)) {
            this.factory = repoOrFactory;
            assertFactoryFamily(this.factory);
            if (!isElementRepository(repoOrOptions)) {
                throw new Error(
                    'new Steps(factory, repo, options?): the second argument must be the ElementRepository elements are '
                    + 'resolved from (an object with a "get" method). Did you pass the options in its place?',
                );
            }
            this.repo = repoOrOptions;
            options = maybeOptions;
        } else {
            this.repo = repoOrFactory;
            options = repoOrOptions as StepsOptions | undefined;
            this.factory = new PlaywrightFactory(this.repo.driver, { timeout: options?.timeout, interceptionRetry: options?.interceptionRetry });
        }
        const { emailCredentials, apiBaseUrl, apiProviders } = options ?? {};
        this.utils = this.factory.createUtils();
        if (isInteractionFactory(repoOrFactory)) {
            // Factory form: the factory owns the timeout and the interception
            // behaviour. One value flows everywhere (family members, ElementAction
            // chains, matchers, list checks, forPage); a conflicting option is an
            // error, never a silent pick.
            this.timeout = factoryTimeout(this.utils, options?.timeout);
            this.interceptionRetry = factoryInterceptionRetry(this.factory, options?.interceptionRetry);
            this.page = factoryPage(this.factory, this.repo);
        } else {
            // Repository form: exactly as before the factory form existed.
            this.timeout = options?.timeout;
            this.interceptionRetry = options?.interceptionRetry;
            this.page = this.repo.driver;
        }
        this.pageIndependentOptions = {
            emailCredentials,
            timeout: this.timeout,
            interceptionRetry: this.interceptionRetry,
            dbConnectTimeoutMs: options?.dbConnectTimeoutMs,
        };
        this.rawRepo = this.repo;
        if (this.platform !== 'web') this.repo = this.watchedRepo(this.repo);
        this.interact = this.factory.createInteractions();
        this.navigate = this.factory.createNavigation();
        this.extract = this.factory.createExtractions();
        this.verify = this.factory.createVerifications();
        this.gestures = this.factory.createGestures();
        this.device = this.factory.createDevice();
        this.request = this.page ? new BrowserRequest(this.page) : undefined;
        this.email = emailCredentials ? new EmailClient(emailCredentials) : null;
        this.apiClients = new Map();

        if (apiBaseUrl) {
            this.apiClients.set('default', new WasapiClient.Builder().setBaseUrl(apiBaseUrl).setLogHeaders(false).buildRaw());
        }
        if (apiProviders) {
            for (const [name, url] of Object.entries(apiProviders)) {
                this.apiClients.set(name, new WasapiClient.Builder().setBaseUrl(url).setLogHeaders(false).buildRaw());
            }
        }
        this.apiTranscript = new ApiTranscriptRecorder();
        for (const [name, client] of this.apiClients) this.apiTranscript.watch(client, name);
        const { dbUrl, dbProviders, dbConnectTimeoutMs } = options ?? {};
        // Register connection strings only — clients are constructed lazily on the
        // first DB step so a missing engine driver surfaces a clear, actionable error
        // at the call site (not at fixture setup, before any SQL is run).
        this.dbClients = new Map();
        this.dbConfigs = new Map();
        this.dbConnectTimeoutMs = dbConnectTimeoutMs;
        if (dbUrl) {
            this.dbConfigs.set('default', dbUrl);
        }
        if (dbProviders) {
            for (const [name, url] of Object.entries(dbProviders)) {
                this.dbConfigs.set(name, url);
            }
        }
    }

    /** The platform these steps act on (the factory's platform). Read-only. */
    get platform(): Platform {
        return this.factory.platform;
    }

    /**
     * The single web-only guard: throws `PlatformNotSupportedError(stepName,
     * platform)` unless the factory is the Playwright family. Every web-only
     * step calls it first, before resolving or acting on anything.
     */
    private requireWeb(stepName: string): void {
        // The same helper ElementAction uses; the constructor asserted that
        // the factory's family is the one its platform belongs to.
        requireWebPlatform(stepName, this.factory.platform);
    }

    /** The session-aware browser request client; call after {@link requireWeb}. */
    private webRequest(): BrowserRequest {
        if (!this.request) {
            throw new Error('Browser requests need a Playwright page; these steps have none (the repository has no driver).');
        }
        return this.request;
    }

    /** {@link requireWeb}, then the Playwright page: the only way a step reaches `this.page`. */
    private webPage(stepName: string): Page {
        this.requireWeb(stepName);
        if (!this.page) {
            throw new Error(`${stepName}: these steps have no Playwright page (the repository has no driver).`);
        }
        return this.page;
    }

    /**
     * Maps StepOptions to ElementResolutionOptions for the repository.
     */
    private toResolutionOptions(options?: StepOptions): ElementResolutionOptions | undefined {
        if (!options?.strategy || options.strategy === 'first') return undefined;

        switch (options.strategy) {
            case 'random':
                return { strategy: SelectionStrategy.RANDOM };
            case 'index':
                return { strategy: SelectionStrategy.INDEX, index: options.index };
            case 'text':
                return { strategy: SelectionStrategy.TEXT, value: options.text ?? options.value };
            case 'attribute':
                return { strategy: SelectionStrategy.ATTRIBUTE, attribute: options.attribute, value: options.value };
            case 'all':
                return { strategy: SelectionStrategy.ALL };
            default:
                return undefined;
        }
    }

    /**
     * Returns resolution options that force the ALL strategy (no .first() narrowing).
     * Used by collection-based methods like getCount, verifyCount, getAll, verifyOrder.
     */
    private toAllResolutionOptions(options?: StepOptions): ElementResolutionOptions {
        if (options?.strategy && options.strategy !== 'first') {
            return this.toResolutionOptions(options) ?? { strategy: SelectionStrategy.ALL };
        }
        return { strategy: SelectionStrategy.ALL };
    }

    /**
     * Resolves an element from the repository as element-repository's neutral
     * `Element` (a `WebElement` on web, a `PlatformElement` on a device). The
     * family member the step hands it to does the rest; a web-only reach to the
     * Playwright `locator` goes through `requireWebElement` after `requireWeb`.
     */
    private async getElement(elementName: string, pageName: string, options?: StepOptions): Promise<Element> {
        const resolution = this.toResolutionOptions(options);
        const get = () => this.repo.get(elementName, pageName, resolution);
        if (this.platform === 'web') return await get();
        // On a device a RANDOM / ATTRIBUTE miss is confirmed by a lookup of
        // every match: its `No elements found` hides why the wait failed.
        return await resolveConfirmed(resolution?.strategy, get,
            () => this.repo.get(elementName, pageName, { strategy: SelectionStrategy.ALL }));
    }

    /**
     * Same as `getElement` but forces the ALL strategy. For collection-based
     * methods (getCount, verifyOrder, verifyImages, etc.).
     */
    private async getAllElement(elementName: string, pageName: string, options?: StepOptions): Promise<Element> {
        return await this.repo.get(elementName, pageName, this.toAllResolutionOptions(options));
    }

    /**
     * Returns a fluent `ElementAction` with the caller's `StepOptions` strategy
     * applied via the fluent strategy selectors, and the caller's per-call
     * `timeout` applied via `.timeout(ms)`. Lets the legacy positional
     * `verify*` methods delegate into the matcher tree without losing the
     * `{ strategy: 'random' | 'index' | 'text' | 'attribute' }` escape hatch
     * or the `{ timeout }` override. Without a `timeout` the chain keeps the
     * step timeout.
     */
    private actionWithStrategy(elementName: string, pageName: string, options?: StepOptions): ElementAction {
        const action = this.on(elementName, pageName);
        if (options?.timeout !== undefined) action.timeout(options.timeout);
        if (!options?.strategy || options.strategy === 'first') return action;
        switch (options.strategy) {
            case 'random':
                return action.random();
            case 'index':
                return action.nth(options.index ?? 0);
            case 'text':
                return action.byText(options.text ?? options.value ?? '');
            case 'attribute':
                return action.byAttribute(options.attribute ?? '', options.value ?? '');
            default:
                return action;
        }
    }

    /**
     * Returns a fluent builder for performing actions on a repository element.
     * Chain a strategy selector (optional) and terminate with an action.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @returns An `ElementAction` builder.
     *
     * @example
     * ```ts
     * await steps.on('mainNavItems', 'HomePage').first().hover();
     * await steps.on('subcategoryItems', 'HomePage').random().click({ withoutScrolling: true });
     * await steps.on('productCards', 'CollectionsPage').verifyPresence();
     * const price = await steps.on('price', 'ProductPage').nth(0).getText();
     * ```
     */
    on(elementName: string, pageName: string): ElementAction {
        return new ElementAction(this.repo, elementName, pageName, this.actionFamily(), this.timeout);
    }

    // ==========================================
    // NAVIGATION STEPS
    // ==========================================

    /**
     * Navigates the browser to the specified URL.
     * Optionally appends query parameters and/or chooses the lifecycle state to
     * wait for.
     * @param url - The URL or path to navigate to (e.g. `'/dashboard'` or `'https://example.com'`).
     * @param options - Optional settings. `query` is a key-value map appended as
     *   query parameters. `waitUntil` chooses the page lifecycle state to wait
     *   for (default `'load'`); pass `'domcontentloaded'` for SPA navigations
     *   that stall a cold WebKit/Safari on the full `load` event.
     * @returns The navigation `Response` (last redirect's response), or `null`
     *   when navigation triggered no network request (same-document hash nav).
     *   Read `res.status()` to assert 404 / redirect contracts; ignore the
     *   return value when you only care about side-effects.
     */
    async navigateTo(url: string, options?: { query?: Record<string, string>; waitUntil?: WaitUntilState }): Promise<Response | null> {
        this.requireWeb('navigateTo');
        let targetUrl = url;
        if (options?.query) {
            const params = new URLSearchParams(options.query).toString();
            // Insert the query *before* any hash fragment and preserve the
            // fragment — appending after it (`/path#a?x=y`) would fold the query
            // into the fragment and break SPA routing.
            const hashIndex = url.indexOf('#');
            const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
            const fragment = hashIndex >= 0 ? url.slice(hashIndex) : '';
            targetUrl = `${base}${base.includes('?') ? '&' : '?'}${params}${fragment}`;
        }
        log.navigate('Navigating to URL: "%s"', targetUrl);
        return await this.navigate.toUrl(targetUrl, options?.waitUntil);
    }

    /**
     * Returns the current page URL (the full href). The value-returning
     * companion to {@link verifyUrlContains} — use it when a test needs the live
     * URL to compute a path, diff against a start URL, or build a pattern.
     */
    getUrl(): string {
        this.requireWeb('getUrl');
        log.navigate('Getting current URL');
        return this.navigate.getUrl();
    }

    /**
     * Returns the `pathname` of the current page URL (no origin, query, or hash).
     * Convenience over `new URL(steps.getUrl()).pathname`.
     */
    getCurrentPath(): string {
        this.requireWeb('getCurrentPath');
        log.navigate('Getting current path');
        return this.navigate.getCurrentPath();
    }

    /**
     * Waits until the page URL matches `url`. A string is a glob pattern, a
     * RegExp is a contains-style match, and a predicate receives the live `URL`.
     *
     * Pass `action` to arm the wait **before** the navigation-triggering action
     * runs (issued concurrently via `Promise.all`) so a fast client-side route
     * change cannot complete in the gap between acting and waiting — the
     * race-safe form for rapid navigations.
     *
     * @param url - Glob string, RegExp, or `(url: URL) => boolean` predicate.
     * @param action - Optional navigation-triggering action, run concurrently.
     *   Its return value is ignored, so a value-returning call (e.g.
     *   `() => steps.navigateTo('/x')`, which now resolves a `Response | null`)
     *   is accepted without a `void`-assignability error.
     * @param options - Optional `{ timeout, waitUntil }`.
     */
    async waitForUrl(
        url: string | RegExp | ((url: URL) => boolean),
        action?: () => Promise<unknown>,
        options?: { timeout?: number; waitUntil?: WaitUntilState },
    ): Promise<void> {
        this.requireWeb('waitForUrl');
        log.wait('Waiting for URL to match');
        await this.navigate.waitForUrl(url, action, options);
    }

    /**
     * Refreshes (reloads) the current page.
     */
    async refresh(): Promise<void> {
        this.requireWeb('refresh');
        log.navigate('Refreshing the current page');
        await this.navigate.reload();
    }

    /**
     * Navigates the browser history backwards or forwards.
     * @param direction - The direction to navigate: `'back'` or `'forward'`.
     */
    async backOrForward(direction: 'back' | 'forward'): Promise<void> {
        this.requireWeb('backOrForward');
        log.navigate('Navigating browser: "%s"', direction);
        await this.navigate.backOrForward(direction);
    }

    /**
     * Sets the browser viewport to the specified dimensions.
     * @param width - The viewport width in pixels.
     * @param height - The viewport height in pixels.
     */
    async setViewport(width: number, height: number): Promise<void> {
        this.requireWeb('setViewport');
        log.navigate('Setting viewport to %dx%d', width, height);
        await this.navigate.setViewport(width, height);
    }

    /**
     * Executes an action that opens a new browser tab/window, waits for it to load,
     * and returns the new Page object.
     * @param action - An async function that triggers the new tab (e.g. a click).
     *   Its return value is ignored, so a value-returning call (e.g.
     *   `() => steps.click('walletButton', 'CheckoutPage')`, which resolves a
     *   `boolean | void`) is accepted without a `void`-assignability error.
     * @returns The newly opened Page object.
     */
    async switchToNewTab(action: () => Promise<unknown>): Promise<Page> {
        this.requireWeb('switchToNewTab');
        log.navigate('Switching to new tab...');
        return await this.navigate.switchToNewTab(action);
    }

    /**
     * Returns a `Steps` bound to another `Page` of the same test — a popup, a
     * new tab, or a second window — that shares everything except the page:
     * the same repository data and resolution timeout, the same step timeout,
     * interception-retry setting, the same API and SQL clients (one connection
     * pool, closed once by the owning fixture), the same email client (one
     * instance, so `steps.cleanEmails()` and `popupSteps.receiveEmail(...)`
     * speak to the same mailbox through the same configuration), and the same
     * `tester:*` debug logging. Repository names resolve on the popup exactly as
     * they do on the main page, so a test never has to construct an
     * `ElementRepository` itself.
     *
     * The original `Steps` stays bound to its own page; nothing is switched.
     * Steps built in the factory form bind with a `PlaywrightFactory` on the
     * new page carrying the factory's timeout and interception setting.
     *
     * @param page - The page to bind, e.g. the `Page` returned by `switchToNewTab`.
     * @returns A new `Steps` whose element steps act on `page`.
     * @throws If `page` is already closed, or if the repository cannot be
     *   rebound onto it.
     *
     * @example
     * ```ts
     * const popup = await steps.switchToNewTab(() => steps.click('walletButton', 'CheckoutPage'));
     * const popupSteps = steps.forPage(popup);
     * await popupSteps.verifyPresence('heading', 'WalletPopup');
     * await popupSteps.click('cancelLink', 'WalletPopup');
     * ```
     */
    forPage(page: Page): Steps {
        if (page === this.webPage('forPage')) return this;
        if (page.isClosed()) {
            // Popups self-close routinely (`window.close()` on a "done" button),
            // and a Steps bound to a dead page fails at its *next* step with
            // Playwright's generic target-closed error, which reads as a problem
            // with that element. Name the real cause here instead.
            throw new Error('forPage: the given page is already closed, so no step could act on it. Bind the page (or read what you need from it) before it closes — a popup that calls window.close() is gone by the time forPage sees it.');
        }
        log.navigate('Binding Steps to another page: %s', page.url());
        // Interim: a view of the same repository with only the driver replaced
        // (end state: a public ElementRepository.withDriver(page)). Page data
        // and the resolution timeout are read through the prototype chain from
        // the original instance, so later `setDefaultTimeout` calls on the
        // fixture's repo are shared too. `_driver` is the field behind the
        // public `driver` getter.
        const repo = Object.create(this.repo, { _driver: { value: page, writable: true } }) as ElementRepository;
        if (repo.driver !== page) {
            throw new Error('forPage: cannot rebind repository driver — the repository does not expose its page through the "_driver" field.');
        }
        // The getter check above only proves what the repository *reports*. The
        // dependency range admits any 0.3.x, and a future one could capture the
        // driver at construction while still answering the getter from
        // `_driver` — the getter would agree and every element would quietly
        // resolve on the opener. `guardResolutionTarget` therefore validates the
        // resolution path itself: each resolved element must belong to the page
        // the repository is bound to, checked where resolution happens.
        guardResolutionTarget(repo);
        const bound = new Steps(repo, this.pageIndependentOptions);
        bound.apiClients = this.apiClients;
        // One transcript per test: the copy records into the opener's recorder.
        bound.apiTranscript.dispose();
        (bound as { apiTranscript: ApiTranscriptRecorder }).apiTranscript = this.apiTranscript;
        bound.dbClients = this.dbClients;
        bound.dbConfigs = this.dbConfigs;
        // One email client for the whole test, as the docstring promises: the
        // constructor above built a second one from the same credentials, and
        // two clients mean `cleanEmails()` on the opener and `receiveEmail()` on
        // the popup are configured independently with nothing keeping them so.
        bound.email = this.email;
        return bound;
    }

    /**
     * Closes the specified tab (or the current page's tab) and returns the remaining page.
     * @param targetPage - The page to close. Defaults to the current page.
     * @returns The page that received focus after closing.
     */
    async closeTab(targetPage?: Page): Promise<Page> {
        this.requireWeb('closeTab');
        log.navigate('Closing tab...');
        return await this.navigate.closeTab(targetPage);
    }

    /**
     * Returns the number of open tabs/pages in the current browser context.
     * @returns The count of open pages.
     */
    getTabCount(): number {
        this.requireWeb('getTabCount');
        log.navigate('Getting tab count');
        return this.navigate.getTabCount();
    }

    // ==========================================
    // INTERACTION STEPS
    // ==========================================

    /**
     * Clicks on an element identified by page and element name from the repository.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution and click modifiers.
     */
    async click(elementName: string, pageName: string, options?: StepOptions): Promise<boolean | void> {
        log.interact('Clicking on "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.interact.click(element, {
            withoutScrolling: options?.withoutScrolling,
            ifPresent: options?.ifPresent,
            force: options?.force,
            subject: `${pageName}.${elementName}`,
        });
    }

    /**
     * Clicks a random visible element from a group of elements matching the locator.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options.
     * @throws Error if no visible element is found for the given locator.
     */
    async clickRandom(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        log.interact('Clicking a random element from "%s" in "%s"', elementName, pageName);
        const element = await this.repo.getRandom(elementName, pageName);
        if (!element) throw new Error(`No visible element found for "${elementName}" in "${pageName}"`);
        await this.interact.click(element, {
            withoutScrolling: options?.withoutScrolling,
            subject: `${pageName}.${elementName}`,
        });
    }

    /**
     * Clicks on an element only if it is present in the DOM.
     * Does nothing and returns false if the element is not found.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async clickIfPresent(elementName: string, pageName: string, options?: StepOptions): Promise<boolean> {
        log.interact('Clicking on "%s" in "%s" (if present)', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.interact.click(element, { ifPresent: true, subject: `${pageName}.${elementName}` }) as boolean;
    }

    /**
     * Right-clicks on an element identified by page and element name from the repository.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async rightClick(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        this.requireWeb('rightClick');
        log.interact('Right-clicking on "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.rightClick(element);
    }

    /**
     * Double-clicks on an element identified by page and element name from the repository.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async doubleClick(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        log.interact('Double-clicking on "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.doubleClick(element);
    }

    /**
     * Checks a checkbox or radio button. Idempotent.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async check(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        log.interact('Checking "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.check(element);
    }

    /**
     * Unchecks a checkbox. Idempotent.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async uncheck(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        log.interact('Unchecking "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.uncheck(element);
    }

    /**
     * Hovers over an element, triggering any hover-based UI effects.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async hover(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        this.requireWeb('hover');
        log.interact('Hovering over "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.hover(element);
    }

    /**
     * Scrolls the specified element into the visible viewport / screen.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution, plus
     *   `direction`: where the element is relative to the current view on a
     *   device (`'down'` by default there). The browser scrolls whichever way
     *   is needed, so `direction` is ignored on web. `maxSwipes`: the most
     *   swipes a device sweep makes (default 20). `container`: the element
     *   name, on `pageName`, of the scrollable ancestor (a carousel, a side
     *   list) the device sweep swipes inside; see {@link ScrollStepOptions}.
     *   Ignored on web. `timeout` in ms (default the step timeout) bounds the
     *   scroll.
     */
    async scrollIntoView(elementName: string, pageName: string, options?: StepOptions & ScrollStepOptions): Promise<void> {
        log.interact('Scrolling "%s" in "%s" into view', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.gestures.scrollIntoView(element, await toScrollIntoViewOptions(this.repo, 'scrollIntoView', pageName, options, options?.timeout));
    }

    // ==========================================
    // PLATFORM STEPS
    // ==========================================
    //
    // App lifecycle, device, contexts, device assertions, page source, the
    // screen-level gestures (`swipeScreen`, `tapAt`) and the two-finger
    // gestures (`pinch`, `zoom`) refuse web: they throw
    // `PlatformNotSupportedError(<step>, 'web')` first, before any element is
    // resolved, anything is logged or anything is acted on. A step one device
    // platform cannot do (`pressBack` on ios, listed in the strategy's
    // `unsupported`) throws the same error for that platform, also first. The
    // other element-level gestures (`swipe`, `scrollUntilFound`, `longPress`)
    // resolve the element and delegate to its element-repository primitive on
    // every platform: on web `swipe` and `longPress` drag / hold with the
    // mouse and `scrollUntilFound` scrolls the element into view. `pinch` /
    // `zoom` delegate to the element primitive on device platforms only.

    /** {@link requireDevicePlatform} on this factory's platform. */
    private requirePlatform(stepName: string): void {
        requireDevicePlatform(stepName, this.factory.platform);
    }

    /**
     * {@link requirePlatform}, then refuses a device step the platform cannot
     * perform (the strategy's `unsupported` list, e.g. `pressBack` on ios)
     * with `PlatformNotSupportedError(stepName, platform)`, before anything is
     * logged or sent.
     */
    private requireDeviceStep(stepName: keyof IDevice): void {
        this.requirePlatform(stepName);
        if (!this.device.supports(stepName)) {
            throw new PlatformNotSupportedError(stepName, this.factory.platform);
        }
    }

    /**
     * The app id a polling step queries: `appId`, else the app under test,
     * resolved by the family before anything is logged or polled (a family
     * that needs one and has none throws, naming the step and the capability
     * key to set).
     */
    private stepAppId(stepName: string, appId?: string): string | undefined {
        return this.device.resolveAppId(stepName, appId);
    }

    /** The options of a polling device assertion: the per-call timeout, else the step timeout. */
    private deviceVerifyOptions(options?: DeviceVerifyOptions): DeviceVerifyOptions {
        const verifyOptions: DeviceVerifyOptions = { timeout: options?.timeout ?? this.timeout ?? this.utils.getTimeout() };
        if (options?.errorMessage !== undefined) verifyOptions.errorMessage = options.errorMessage;
        return verifyOptions;
    }

    // ── App lifecycle ──

    /**
     * Launches the app (starts it when not running). Device platforms only.
     * @param appId - Android package / iOS bundle id; defaults to the app under test from the capabilities file.
     */
    async launchApp(appId?: string): Promise<void> {
        this.requirePlatform('launchApp');
        log.navigate('Launching app "%s"', appId ?? '<app under test>');
        await this.device.launchApp(appId);
    }

    /**
     * Brings the app to the foreground (starting it when needed). Device platforms only.
     * @param appId - Android package / iOS bundle id; defaults to the app under test.
     */
    async activateApp(appId?: string): Promise<void> {
        this.requirePlatform('activateApp');
        log.navigate('Activating app "%s"', appId ?? '<app under test>');
        await this.device.activateApp(appId);
    }

    /**
     * Terminates the app. Device platforms only.
     * @param appId - Android package / iOS bundle id; defaults to the app under test.
     */
    async terminateApp(appId?: string): Promise<void> {
        this.requirePlatform('terminateApp');
        log.navigate('Terminating app "%s"', appId ?? '<app under test>');
        await this.device.terminateApp(appId);
    }

    /**
     * Sends the app under test to the background for `seconds`, then brings it back. Device platforms only.
     * @param seconds - Non-negative, finite number of seconds.
     */
    async backgroundApp(seconds: number): Promise<void> {
        this.requirePlatform('backgroundApp');
        log.navigate('Backgrounding the app for %ds', seconds);
        await this.device.backgroundApp(seconds);
    }

    /** Terminates and re-activates the app under test. Device platforms only. */
    async resetApp(): Promise<void> {
        this.requirePlatform('resetApp');
        log.navigate('Resetting the app under test (terminate + activate)');
        await this.device.resetApp();
    }

    /**
     * Installs an app from `appPath` (an `.apk` / `.app` / `.ipa` path or URL the Appium server can reach).
     * Device platforms only.
     */
    async installApp(appPath: string): Promise<void> {
        this.requirePlatform('installApp');
        log.navigate('Installing app from "%s"', appPath);
        await this.device.installApp(appPath);
    }

    /**
     * Uninstalls the app `appId` (Android package / iOS bundle id). Device platforms only.
     */
    async removeApp(appId: string): Promise<void> {
        this.requirePlatform('removeApp');
        log.navigate('Removing app "%s"', appId);
        await this.device.removeApp(appId);
    }

    /**
     * Opens a deep link. Device platforms only.
     * @param url - The deep link (custom scheme or universal / app link).
     * @param appId - The app that should handle it; defaults to the app under test.
     */
    async openDeepLink(url: string, appId?: string): Promise<void> {
        this.requirePlatform('openDeepLink');
        log.navigate('Opening deep link "%s"', url);
        await this.device.openDeepLink(url, appId);
    }

    // ── Gestures ──

    /**
     * Swipes on an element: the finger moves in `direction` (`'up'` reveals content below), through the
     * element's centre. Delegates to the element's `swipe` primitive on every platform (on web a mouse drag).
     * @param options - Optional step options for element resolution (`strategy`, `index`, ...; `timeout` is
     *   also the gesture's), plus `distance`: finger travel in px (platform default when omitted).
     */
    async swipe(elementName: string, pageName: string, direction: SwipeDirection, options?: StepOptions & SwipeOptions): Promise<void> {
        log.interact('Swiping %s on "%s" in "%s"', direction, elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.gestures.swipe(element, direction, definedOptions({ distance: options?.distance, timeout: options?.timeout }));
    }

    /**
     * Swipes across the screen: the finger moves in `direction` through the screen centre (`'up'` reveals
     * content below), kept clear of the system gesture zones. Device platforms only.
     * @param options - `distance`: finger travel in px (default half the screen along that axis).
     */
    async swipeScreen(direction: SwipeDirection, options?: ScreenSwipeOptions): Promise<void> {
        this.requirePlatform('swipeScreen');
        log.interact('Swiping the screen %s', direction);
        await this.gestures.swipeScreen(direction, options?.distance !== undefined ? { distance: options.distance } : undefined);
    }

    /**
     * Scrolls the screen until the element is displayed; throws when `timeout` expires or the swipe limit is
     * reached first. On web the browser scrolls the element into view directly.
     * @param options - Optional step options for element resolution, plus `direction`: where the element
     *   lies relative to the view (default `'down'`), `maxSwipes`: the most swipes a device sweep makes
     *   (default 20) and `container`: the element name, on `pageName`, of the scrollable ancestor the
     *   device sweep swipes inside (see {@link ScrollStepOptions}; ignored on web). `timeout` in ms
     *   (default the step timeout) bounds when a new swipe may start: an in-flight swipe always finishes,
     *   so the step may run up to one swipe longer.
     */
    async scrollUntilFound(elementName: string, pageName: string, options?: StepOptions & ScrollStepOptions): Promise<void> {
        log.interact('Scrolling %s until "%s" in "%s" is found', options?.direction ?? 'down', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.gestures.scrollUntilFound(element, await toScrollIntoViewOptions(this.repo, 'scrollUntilFound', pageName, options, options?.timeout));
    }

    /**
     * Presses and holds an element. Delegates to the element's `longPress` primitive on every platform
     * (on web the mouse button is held).
     * @param options - Optional step options for element resolution (`timeout` is also the gesture's),
     *   plus `duration`: hold time in ms (default 1000).
     */
    async longPress(elementName: string, pageName: string, options?: StepOptions & LongPressOptions): Promise<void> {
        log.interact('Long-pressing "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.gestures.longPress(element, definedOptions({ duration: options?.duration, timeout: options?.timeout }));
    }

    /**
     * Taps the screen at (`x`, `y`) px, native-context screen coordinates. Device platforms only.
     */
    async tapAt(x: number, y: number): Promise<void> {
        this.requirePlatform('tapAt');
        log.interact('Tapping the screen at (%d, %d)', x, y);
        await this.gestures.tapAt(x, y);
    }

    /**
     * Two-finger pinch (fingers move together) on an element. Delegates to the element's `pinch` primitive.
     * Device platforms only: on web it throws `PlatformNotSupportedError('pinch', 'web')` before resolving.
     * @param options - Optional step options for element resolution (`timeout` is also the gesture's),
     *   plus `scale` in (0, 1), default 0.5.
     */
    async pinch(elementName: string, pageName: string, options?: StepOptions & PinchOptions): Promise<void> {
        this.requirePlatform('pinch');
        log.interact('Pinching "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.gestures.pinch(element, definedOptions({ scale: options?.scale, timeout: options?.timeout }));
    }

    /**
     * Two-finger zoom (fingers spread) on an element. Delegates to the element's `zoom` primitive.
     * Device platforms only: on web it throws `PlatformNotSupportedError('zoom', 'web')` before resolving.
     * @param options - Optional step options for element resolution (`timeout` is also the gesture's),
     *   plus `scale` above 1, default 2.
     */
    async zoom(elementName: string, pageName: string, options?: StepOptions & ZoomOptions): Promise<void> {
        this.requirePlatform('zoom');
        log.interact('Zooming "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.gestures.zoom(element, definedOptions({ scale: options?.scale, timeout: options?.timeout }));
    }

    // ── Device ──

    /** System back. Android only: throws `PlatformNotSupportedError('pressBack', 'ios')` on ios. */
    async pressBack(): Promise<void> {
        this.requireDeviceStep('pressBack');
        log.navigate('Pressing system back');
        await this.device.pressBack();
    }

    /**
     * Hides the on-screen keyboard with element-repository's
     * `dismissKeyboard`. Device platforms only.
     *
     * Returns `true` when a keyboard was shown and is now gone, and `false`
     * only when no keyboard was shown: then nothing is sent. element-repository
     * answers "no keyboard" also when WebdriverIO's `isKeyboardShown()` is
     * missing or fails, so that answer is checked again with `mobile:
     * isKeyboardShown`; when that check reports a keyboard, or fails, the
     * step throws `hideKeyboard: the keyboard state could not be confirmed
     * and nothing was sent: ...` (a fatal driver error of that check passes
     * unchanged).
     * On iOS without `options.tapElement` the dismissal may press the
     * keyboard's action key (Done, Return, Go, Search, Send, Join), which can
     * submit a form or run a search; name a neutral element (a screen title)
     * in `tapElement` to have it tapped first. A keyboard still shown after
     * every dismissal step throws element-repository's
     * `KeyboardStillShownError` (re-exported by this package); a fatal driver
     * error passes unchanged.
     *
     * @param options - `tapElement` as `{ pageName, elementName }`, resolved
     *   through the repository (an entry the page does not define fails
     *   before anything is sent; Android ignores the tap). `timeout` (ms)
     *   is one budget for the whole step: the `tapElement` resolution spends
     *   from it and the dismissal gets only what is left. The dismissal checks
     *   the budget before each of its steps; a step it has started runs to
     *   its end (with its 300 ms pause and keyboard check), so the call can
     *   end up to one dismissal step after `timeout`. A dismissal stopped by
     *   the budget throws `KeyboardStillShownError`, whose `(timeout <ms> ms)`
     *   names the time that was left for it. A `timeout` that is not a
     *   finite, non-negative number is refused before anything is resolved
     *   or sent.
     */
    async hideKeyboard(options?: HideKeyboardOptions): Promise<boolean> {
        this.requirePlatform('hideKeyboard');
        log.interact('Hiding the keyboard');
        const timeout = options?.timeout;
        // Refused before anything is resolved or sent, with the dismissal's own message.
        if (timeout !== undefined && !(typeof timeout === 'number' && Number.isFinite(timeout) && timeout >= 0)) {
            throw new Error(`dismissKeyboard: options.timeout must be a non-negative number of ms, got ${String(timeout)}`);
        }
        const started = Date.now();
        let tapElement: Element | undefined;
        if (options?.tapElement !== undefined) {
            const { pageName, elementName } = options.tapElement;
            try {
                tapElement = await this.repo.get(elementName, pageName, timeout !== undefined ? { timeout } : undefined);
            } catch (err) {
                const cause = err instanceof Error ? err.message : String(err);
                throw new Error(`hideKeyboard: tapElement "${elementName}" on page "${pageName}" could not be resolved: ${cause}`, { cause: err });
            }
        }
        // The time left of the budget.
        const left = timeout === undefined ? undefined : Math.max(0, timeout - (Date.now() - started));
        return this.device.hideKeyboard(definedOptions({ tapElement, timeout: left }));
    }

    /** Rotates the device to `orientation`. Device platforms only. */
    async setOrientation(orientation: Orientation): Promise<void> {
        this.requirePlatform('setOrientation');
        log.interact('Setting orientation to %s', orientation);
        await this.device.setOrientation(orientation);
    }

    /** Accepts the open system / app alert. Device platforms only. */
    async acceptAlert(): Promise<void> {
        this.requirePlatform('acceptAlert');
        log.interact('Accepting the alert');
        await this.device.acceptAlert();
    }

    /** Dismisses the open system / app alert. Device platforms only. */
    async dismissAlert(): Promise<void> {
        this.requirePlatform('dismissAlert');
        log.interact('Dismissing the alert');
        await this.device.dismissAlert();
    }

    /**
     * Grants, denies or resets a permission of the app under test. Device platforms only.
     * @param permission - The platform's name: an Android permission (`android.permission.CAMERA`) or an
     *   iOS service (`camera`, `photos`, ...).
     * @param state - `'grant'`, `'deny'` or `'reset'` (on Android `'reset'` revokes).
     */
    async setPermission(permission: string, state: PermissionState): Promise<void> {
        this.requirePlatform('setPermission');
        log.interact('Setting permission "%s" to %s', permission, state);
        await this.device.setPermission(permission, state);
    }

    // ── Contexts ──

    /** The available contexts (`'NATIVE_APP'`, `'WEBVIEW_*'`). Device platforms only. */
    async getContexts(): Promise<string[]> {
        this.requirePlatform('getContexts');
        log.extract('Getting the available contexts');
        return await this.device.getContexts();
    }

    /** Switches to the context `name` (`'NATIVE_APP'` or a `'WEBVIEW_*'` name). Device platforms only. */
    async switchContext(name: string): Promise<void> {
        this.requirePlatform('switchContext');
        log.navigate('Switching to context "%s"', name);
        await this.device.switchContext(name);
    }

    // ── Assertions (polling, step timeout) ──

    /**
     * Waits until the app is in the foreground; fails after the timeout with the last observed state.
     * Device platforms only.
     * @param appId - Android package / iOS bundle id; defaults to the app under test.
     * @param options - `timeout` in ms (default the step timeout); `errorMessage` replaces the failure header.
     */
    async verifyAppInForeground(appId?: string, options?: DeviceVerifyOptions): Promise<void> {
        this.requirePlatform('verifyAppInForeground');
        const id = this.stepAppId('verifyAppInForeground', appId);
        log.verify('Verifying app "%s" is in the foreground', id ?? '<app under test>');
        await this.device.verifyAppInForeground(id, this.deviceVerifyOptions(options));
    }

    /**
     * Waits until the device reports `orientation`; fails after the timeout with the last observed one.
     * Device platforms only.
     * @param options - `timeout` in ms (default the step timeout); `errorMessage` replaces the failure header.
     */
    async verifyOrientation(orientation: Orientation, options?: DeviceVerifyOptions): Promise<void> {
        this.requirePlatform('verifyOrientation');
        // The device validates too; checked here only so a bad argument is refused before the log line.
        if (orientation !== 'portrait' && orientation !== 'landscape') {
            throw new Error(`verifyOrientation: expected 'portrait' or 'landscape', got "${orientation}".`);
        }
        log.verify('Verifying orientation is %s', orientation);
        await this.device.verifyOrientation(orientation, this.deviceVerifyOptions(options));
    }

    /**
     * Waits until the on-screen keyboard is shown (hidden with `negated`); fails after the timeout with the
     * last observed state. Device platforms only.
     * @param options - `negated`: wait for the keyboard to be hidden; `timeout` in ms (default the step
     *   timeout); `errorMessage` replaces the failure header.
     */
    async verifyKeyboardShown(options?: DeviceVerifyOptions & { negated?: boolean }): Promise<void> {
        this.requirePlatform('verifyKeyboardShown');
        const negated = options?.negated === true;
        log.verify('Verifying the keyboard is %s', negated ? 'hidden' : 'shown');
        await this.device.verifyKeyboardShown({ ...this.deviceVerifyOptions(options), negated });
    }

    /**
     * Waits until the current context is `name`; fails after the timeout with the last observed context.
     * Device platforms only.
     * @param options - `timeout` in ms (default the step timeout); `errorMessage` replaces the failure header.
     */
    async verifyContext(name: string, options?: DeviceVerifyOptions): Promise<void> {
        this.requirePlatform('verifyContext');
        log.verify('Verifying the current context is "%s"', name);
        await this.device.verifyContext(name, this.deviceVerifyOptions(options));
    }

    // ── Extraction ──

    /** The current screen's UI hierarchy as XML. Device platforms only (on web use `getPageHtml`). */
    async getPageSource(): Promise<string> {
        this.requirePlatform('getPageSource');
        log.extract('Getting the page source');
        return await this.device.getPageSource();
    }

    /**
     * Clears the input field and fills it with the specified text.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param text - The text to fill into the input field.
     * @param options - Optional step options for element resolution.
     */
    async fill(elementName: string, pageName: string, text: string, options?: StepOptions): Promise<void> {
        log.interact('Filling "%s" in "%s" with text: "%s"', elementName, pageName, text);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.fill(element, text);
    }

    /**
     * Uploads one or more files to a file input element.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param filePath - Path to the file, or an array of paths for multi-file inputs.
     * @param options - Optional step options for element resolution.
     */
    async uploadFile(elementName: string, pageName: string, filePath: string | string[], options?: StepOptions): Promise<void> {
        this.requireWeb('uploadFile');
        const label = Array.isArray(filePath) ? filePath.join(', ') : filePath;
        log.interact('Uploading file "%s" to "%s" in "%s"', label, elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.uploadFile(element, filePath);
    }

    /**
     * Simulates dropping files onto a drop-zone element by dispatching
     * `dragenter`, `dragover`, and `drop` events with a populated `DataTransfer`.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param filenames - File name(s) to include in the drop (basename only; no real file is read).
     * @param options - Optional `mimeType` (default `'application/octet-stream'`) and step options.
     */
    async dropFiles(
        elementName: string,
        pageName: string,
        filenames: string[],
        options?: { mimeType?: string } & StepOptions,
    ): Promise<void> {
        this.requireWeb('dropFiles');
        log.interact('Dropping files "%s" onto "%s" in "%s"', filenames.join(', '), elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.dropFiles(element, filenames, { mimeType: options?.mimeType });
    }

    /**
     * Selects an option from a `<select>` dropdown element.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param dropdownOptions - Optional selection strategy (random, by value, or by index).
     * @param options - Optional step options for element resolution.
     * @returns The value of the selected option.
     */
    async selectDropdown(
        elementName: string,
        pageName: string,
        dropdownOptions?: DropdownSelectOptions,
        options?: StepOptions
    ): Promise<string> {
        this.requireWeb('selectDropdown');
        log.interact('Selecting dropdown option for "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.interact.selectDropdown(element, dropdownOptions);
    }

    /**
     * Performs a drag-and-drop action on an element.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param dragOptions - Drag target: either `{ target: Element }` or `{ xOffset, yOffset }`.
     * @param options - Optional step options for element resolution.
     */
    async dragAndDrop(elementName: string, pageName: string, dragOptions: DragAndDropOptions, options?: StepOptions): Promise<void> {
        log.interact('Dragging and dropping "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.dragAndDrop(element, dragOptions);
    }

    /**
     * Performs a drag-and-drop action on a specific element within a list,
     * identified by its visible text content.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param elementText - The visible text of the specific list item to drag.
     * @param dragOptions - Drag target: either `{ target: Element }` or `{ xOffset, yOffset }`.
     * @throws Error if no element with the specified text is found.
     */
    async dragAndDropListedElement(elementName: string, pageName: string, elementText: string, dragOptions: DragAndDropOptions): Promise<void> {
        log.interact('Dragging and dropping "%s" in "%s"', elementText, pageName);
        const element = await this.repo.getByText(elementName, pageName, elementText);
        if (!element) throw new Error(`No element with text "${elementText}" found for "${elementName}" in "${pageName}"`);
        await this.interact.dragAndDrop(element, dragOptions);
    }

    /**
     * Sets the value of a range/slider input element.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param value - The numeric value to set on the slider.
     * @param options - Optional step options for element resolution.
     */
    async setSliderValue(elementName: string, pageName: string, value: number, options?: StepOptions): Promise<void> {
        this.requireWeb('setSliderValue');
        log.interact('Setting slider "%s" in "%s" to value: %d', elementName, pageName, value);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.setSliderValue(element, value);
    }

    /**
     * Presses a keyboard key at the page level (not bound to a specific element).
     * @param key - The key to press (e.g. `'Escape'`, `'Enter'`, `'Tab'`, `'Control+A'`).
     */
    async pressKey(key: string): Promise<void> {
        this.requireWeb('pressKey');
        log.interact('Pressing key: "%s"', key);
        await this.interact.pressKey(key);
    }

    /**
     * Presses a multi-key chord at the page level. Parts are joined with `+`, so
     * `['Control', 'A']` presses `Control+A`. The intent-revealing companion to
     * {@link pressKey} for shortcuts where listing the modifiers reads clearer.
     * @param keys - The keys to press together, e.g. `['Meta', 'K']` or `['Control', 'Shift', 'P']`.
     */
    async pressKeys(keys: string[]): Promise<void> {
        this.requireWeb('pressKeys');
        // Enforce the contract before logging so an empty chord never produces a
        // misleading `Pressing keys: ""` line ahead of the throw.
        if (keys.length === 0) {
            throw new Error('pressKeys(keys) requires at least one key');
        }
        log.interact('Pressing keys: "%s"', keys.join('+'));
        await this.interact.pressKeys(keys);
    }

    /**
     * Dispatches a synthetic DOM event on a named element, optionally with an
     * `eventInit` payload. Drives event handlers directly WITHOUT actionability
     * checks — reach for it only when a real interaction can't express the case
     * (custom events, firing `input`/`change` on a widget that swallows
     * synthetic typing). Prefer `click` / `fill` / `pressKey` for real user input.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param type - The DOM event type, e.g. `'click'`, `'input'`, `'focus'`.
     * @param eventInit - Optional event properties, e.g. `{ key: 'Enter', bubbles: true }`.
     * @param options - Optional step options for element resolution.
     */
    async dispatchEvent(
        elementName: string,
        pageName: string,
        type: string,
        eventInit?: Record<string, unknown>,
        options?: StepOptions,
    ): Promise<void> {
        this.requireWeb('dispatchEvent');
        log.interact('Dispatching "%s" event on "%s" in "%s"', type, elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.dispatchEvent(element, type, eventInit);
    }

    /**
     * Types text into an input field one character at a time with a delay between keystrokes.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param text - The text to type character by character.
     * @param delay - The delay in milliseconds between each keystroke. Defaults to `100`.
     * @param options - Optional step options for element resolution.
     */
    async typeSequentially(
        elementName: string,
        pageName: string,
        text: string,
        delay: number = 100,
        options?: StepOptions
    ): Promise<void> {
        log.interact('Typing "%s" sequentially into "%s" in "%s" (delay: %dms)', text, elementName, pageName, delay);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.typeSequentially(element, text, delay);
    }

    /**
     * Clears the value of an input or textarea element without filling it with new text.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async clearInput(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        log.interact('Clearing input "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        await this.interact.clearInput(element);
    }

    /**
     * Selects multiple options from a `<select multiple>` element by their `value` attributes.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param values - An array of `value` attribute strings to select simultaneously.
     * @param options - Optional step options for element resolution.
     * @returns An array of the actually selected `value` strings.
     */
    async selectMultiple(elementName: string, pageName: string, values: string[], options?: StepOptions): Promise<string[]> {
        this.requireWeb('selectMultiple');
        log.interact('Selecting multiple values on "%s" in "%s": %O', elementName, pageName, values);
        const element = await this.getElement(elementName, pageName, options);
        return await this.interact.selectMultiple(element, values);
    }

    // ==========================================
    // DATA EXTRACTION STEPS
    // ==========================================

    /**
     * Retrieves the visible text content of an element.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     * @returns The text content of the element, or `null` if unavailable.
     */
    async getText(elementName: string, pageName: string, options?: StepOptions): Promise<string | null> {
        log.extract('Getting text from "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.extract.getText(element);
    }

    /**
     * Retrieves the value of a specific HTML attribute from an element.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param attributeName - The name of the attribute to retrieve.
     * @param options - Optional step options for element resolution.
     * @returns The attribute value, or `null` if the attribute does not exist.
     */
    async getAttribute(elementName: string, pageName: string, attributeName: string, options?: StepOptions): Promise<string | null> {
        log.extract('Getting attribute "%s" from "%s" in "%s"', attributeName, elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.extract.getAttribute(element, attributeName);
    }

    /**
     * Returns the number of DOM elements matching the locator.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     * @returns The count of matching elements.
     */
    async getCount(elementName: string, pageName: string, options?: StepOptions): Promise<number> {
        log.extract('Getting count of "%s" in "%s"', elementName, pageName);
        const element = await this.getAllElement(elementName, pageName, options);
        return await this.extract.getCount(element);
    }

    /**
     * Retrieves the current value of an input, textarea, or select element.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     * @returns The current value of the input.
     */
    async getInputValue(elementName: string, pageName: string, options?: StepOptions): Promise<string> {
        log.extract('Getting input value of "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.extract.getInputValue(element);
    }

    /**
     * Retrieves a computed CSS property value from an element.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param property - The CSS property name.
     * @param options - Optional step options for element resolution.
     * @returns The computed value as a string.
     */
    async getCssProperty(elementName: string, pageName: string, property: string, options?: StepOptions): Promise<string> {
        this.requireWeb('getCssProperty');
        log.extract('Getting CSS "%s" from "%s" in "%s"', property, elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.extract.getCssProperty(element, property);
    }

    /**
     * Returns the element's bounding box (`{ x, y, width, height }` in CSS
     * pixels, relative to the main frame) or `null` when it is not rendered.
     * Use for geometry the DOM doesn't surface: overlap, off-screen placement,
     * collapsed (`0×0`) regions.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async getBoundingBox(
        elementName: string,
        pageName: string,
        options?: StepOptions,
    ): Promise<{ x: number; y: number; width: number; height: number } | null> {
        log.extract('Getting bounding box of "%s" in "%s"', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.extract.getBoundingBox(element);
    }

    /**
     * Retrieves the raw HTML of an element. Defaults to `innerHTML`; pass
     * `{ outer: true }` to get the element's `outerHTML` (the tag itself plus its subtree).
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - `outer` switches between innerHTML/outerHTML; other fields control strategy.
     */
    async getHtml(elementName: string, pageName: string, options?: StepOptions & { outer?: boolean }): Promise<string> {
        this.requireWeb('getHtml');
        log.extract('Getting %s HTML of "%s" in "%s"', options?.outer ? 'outer' : 'inner', elementName, pageName);
        const element = await this.getElement(elementName, pageName, options);
        return await this.extract.getHtml(element, { outer: options?.outer });
    }

    /**
     * Retrieves the HTML of the current page. Defaults to `document.body.innerHTML`;
     * pass `{ outer: true }` to get the full `<html>` document outerHTML (including `<head>`).
     *
     * Use this for page-level scans where no single element is the natural scope —
     * e.g. confirming an injected payload was HTML-escaped anywhere on the page.
     */
    async getPageHtml(options?: { outer?: boolean }): Promise<string> {
        this.requireWeb('getPageHtml');
        log.extract('Getting page %s HTML', options?.outer ? 'outer' : 'inner');
        return await this.extract.getPageHtml(options);
    }

    /**
     * Retrieves the rendered text of the current page (`document.body.innerText`).
     * The text companion to {@link getPageHtml} — use for page-level text
     * assertions where no single element is the natural scope (e.g. a 404 body).
     *
     * @example
     * ```ts
     * await steps.navigateTo('/no-such-route');
     * expect(await steps.getPageText()).toContain('Page not found');
     * ```
     */
    async getPageText(): Promise<string> {
        this.requireWeb('getPageText');
        log.extract('Getting page text');
        return await this.extract.getPageText();
    }

    /**
     * Reads a `window`-level value by dotted path — e.g. `'__XSS_FIRED'`,
     * `'dataLayer.length'`, `'document.title'`. Walks the path key-by-key and
     * returns `undefined` for any missing segment (never throws on a missing
     * path). Use to assert window-state the DOM doesn't surface: analytics
     * layers, injected sentinels, feature flags.
     *
     * @example
     * ```ts
     * const fired = await steps.getWindowProperty<boolean>('__XSS_FIRED');
     * const n = await steps.getWindowProperty<number>('dataLayer.length');
     * const title = await steps.getWindowProperty<string>('document.title');
     * ```
     */
    async getWindowProperty<T = unknown>(path: string): Promise<T | undefined> {
        this.requireWeb('getWindowProperty');
        log.extract('Getting window property "%s"', path);
        return await this.extract.getWindowProperty<T>(path);
    }

    /**
     * Sets a `window`-level value by dotted path, creating intermediate objects
     * as needed — the mutating companion to {@link getWindowProperty}. Use to
     * seed window-level state a test depends on.
     *
     * @example
     * ```ts
     * await steps.setWindowProperty('__test.flag', true);
     * ```
     */
    async setWindowProperty(path: string, value: unknown): Promise<void> {
        this.requireWeb('setWindowProperty');
        log.extract('Setting window property "%s"', path);
        await this.extract.setWindowProperty(path, value);
    }

    /**
     * The SINGLE labelled escape hatch for arbitrary in-page JavaScript:
     * `page.evaluate(fn, arg)`, typed and logged. This is the LAST RESORT —
     * prefer the targeted steps (`getWindowProperty`, `verifyWindowProperty`,
     * the matcher tree, scoped queries) which stay named, retrying, and
     * grep-able. Reach here only when no targeted step expresses the read.
     *
     * @example
     * ```ts
     * const links = await steps.evaluateScript<number>(() => document.querySelectorAll('a').length);
     * ```
     */
    async evaluateScript<T = unknown>(fn: (arg?: unknown) => T | Promise<T>, arg?: unknown): Promise<T> {
        this.requireWeb('evaluateScript');
        log.extract('Evaluating script (escape hatch)');
        return await this.extract.evaluateScript<T>(fn, arg);
    }

    /**
     * Reads a value from the browser's `window.localStorage`. Returns `null`
     * when the key is absent — same contract as the native `getItem`.
     *
     * Use for state the framework cannot reach through the DOM: persisted
     * theme preference, dismissed-banner flag, feature toggle, auth tokens, etc.
     *
     * @example
     * ```ts
     * await steps.click('themeToggle', 'NavBar');
     * expect(await steps.getLocalStorage('theme')).toBe('dark');
     * ```
     */
    async getLocalStorage(key: string): Promise<string | null> {
        this.requireWeb('getLocalStorage');
        log.extract('Getting localStorage[%s]', JSON.stringify(key));
        return await this.extract.getLocalStorage(key);
    }

    /**
     * Reads a value from the browser's `window.sessionStorage`. Returns `null`
     * when the key is absent — same contract as the native `getItem`.
     */
    async getSessionStorage(key: string): Promise<string | null> {
        this.requireWeb('getSessionStorage');
        log.extract('Getting sessionStorage[%s]', JSON.stringify(key));
        return await this.extract.getSessionStorage(key);
    }

    /**
     * Returns every key currently set in `window.localStorage`. The enumerating
     * companion to {@link getLocalStorage} — use when the test needs to know
     * *which* keys exist (e.g. asserting a logout cleared persisted state)
     * rather than reading one known key.
     *
     * @example
     * ```ts
     * await steps.click('logout', 'NavBar');
     * expect(await steps.getLocalStorageKeys()).not.toContain('authToken');
     * ```
     */
    async getLocalStorageKeys(): Promise<string[]> {
        this.requireWeb('getLocalStorageKeys');
        log.extract('Getting localStorage keys');
        return await this.extract.getLocalStorageKeys();
    }

    /**
     * Returns every key currently set in `window.sessionStorage`. The
     * enumerating companion to {@link getSessionStorage}.
     */
    async getSessionStorageKeys(): Promise<string[]> {
        this.requireWeb('getSessionStorageKeys');
        log.extract('Getting sessionStorage keys');
        return await this.extract.getSessionStorageKeys();
    }

    /**
     * Writes a value to the browser's `window.localStorage` — the mutating
     * companion to {@link getLocalStorage}. Use to seed persisted state a test
     * depends on, or to drive resilience checks with deliberately malformed
     * values (e.g. corrupt JSON the app must tolerate).
     *
     * @example
     * ```ts
     * await steps.setLocalStorage('wishlist', 'not-json-{[bogus');
     * await steps.refresh();
     * await steps.verifyPresence('wishlistEmptyState', 'WishlistPage');
     * ```
     */
    async setLocalStorage(key: string, value: string): Promise<void> {
        this.requireWeb('setLocalStorage');
        log.extract('Setting localStorage[%s]', JSON.stringify(key));
        await this.extract.setLocalStorage(key, value);
    }

    /**
     * Writes a value to the browser's `window.sessionStorage` — the mutating
     * companion to {@link getSessionStorage}.
     */
    async setSessionStorage(key: string, value: string): Promise<void> {
        this.requireWeb('setSessionStorage');
        log.extract('Setting sessionStorage[%s]', JSON.stringify(key));
        await this.extract.setSessionStorage(key, value);
    }

    /**
     * Removes a single key from `window.localStorage` (no-op when absent —
     * native `removeItem` contract). Use to clear one piece of persisted state
     * without disturbing the rest.
     */
    async removeLocalStorage(key: string): Promise<void> {
        this.requireWeb('removeLocalStorage');
        log.extract('Removing localStorage[%s]', JSON.stringify(key));
        await this.extract.removeLocalStorage(key);
    }

    /**
     * Removes a single key from `window.sessionStorage` (no-op when absent —
     * native `removeItem` contract).
     */
    async removeSessionStorage(key: string): Promise<void> {
        this.requireWeb('removeSessionStorage');
        log.extract('Removing sessionStorage[%s]', JSON.stringify(key));
        await this.extract.removeSessionStorage(key);
    }

    /**
     * Removes every key from `window.localStorage` (native `clear` contract).
     * Use to reset persisted state between phases of a test.
     */
    async clearLocalStorage(): Promise<void> {
        this.requireWeb('clearLocalStorage');
        log.extract('Clearing localStorage');
        await this.extract.clearLocalStorage();
    }

    /**
     * Removes every key from `window.sessionStorage` (native `clear` contract).
     */
    async clearSessionStorage(): Promise<void> {
        this.requireWeb('clearSessionStorage');
        log.extract('Clearing sessionStorage');
        await this.extract.clearSessionStorage();
    }

    /**
     * Extracts text content or attribute values from all elements matching the locator.
     *
     * For a repository entry declared `"list": true` (and no narrowing
     * `strategy` in `options`), the collection must be non-empty: the step
     * waits up to the step timeout for at least one match and throws when there
     * is none, instead of returning `[]`. Entries without the flag keep the
     * lenient behaviour (an empty array when nothing matches).
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param getAllOptions - Optional extraction configuration.
     * @param options - Optional step options for element resolution.
     * @returns An array of extracted strings.
     */
    async getAll(elementName: string, pageName: string, getAllOptions?: GetAllOptions, options?: StepOptions): Promise<string[]> {
        log.extract('Extracting all from "%s" in "%s"', elementName, pageName);
        // A child given as a repository reference is looked up before anything
        // resolves, so a wrong reference fails without touching the screen.
        const child = getAllOptions?.child;
        const childSelector = child === undefined
            ? undefined
            : typeof child === 'string' ? child : this.repo.getSelector(child.elementName, child.pageName);
        const element: Element = await this.getAllElement(elementName, pageName, options);

        if ((!options?.strategy || options.strategy === 'all') && isListEntry(this.repo, elementName, pageName)) {
            await this.requireListMatch(element, elementName, pageName, 'getAll', options?.timeout);
        }

        // A narrowing strategy (index / text / attribute / random) picked ONE
        // match: the family reads that match as the whole list.
        const picked = !!options?.strategy && options.strategy !== 'all' && options.strategy !== 'first';
        const valueOptions: { child?: string; attribute?: string; picked?: boolean } = {};
        if (childSelector !== undefined) valueOptions.child = childSelector;
        if (getAllOptions?.extractAttribute) valueOptions.attribute = getAllOptions.extractAttribute;
        if (picked) valueOptions.picked = true;
        return await this.extract.getAllValues(element, valueOptions);
    }

    /**
     * Enforces the `"list": true` contract (count ≥ 1): waits up to the step
     * timeout for the collection's first match to attach, and throws a message
     * naming the entry when nothing ever matches. A per-call
     * `StepOptions.timeout` takes precedence over the instance timeout, in both
     * directions (shorter or longer). A fatal driver error (dead session,
     * invalid selector) is rethrown as is: it is not "found 0".
     */
    private async requireListMatch(all: Element, elementName: string, pageName: string, step: string, timeoutOverride?: number): Promise<void> {
        const timeout = timeoutOverride ?? this.timeout ?? 30000;
        try {
            // Neutral primitives: on web this is `locator.first().waitFor(...)`.
            await all.first().waitFor({ state: 'attached', timeout });
        } catch (err) {
            if (isFatalDriverError(err)) throw err;
            throw new Error(
                `${step}: '${pageName}.${elementName}' is a list entry ("list": true) — ` +
                `expected at least one match within ${timeout}ms, found 0.`,
            );
        }
    }

    // ==========================================
    // VERIFICATION STEPS
    // ==========================================

    /**
     * Asserts that the element is present and visible in the DOM.
     *
     * Equivalent to the fluent form `steps.on(elementName, pageName).verifyPresence()` —
     * both share the same underlying implementation (the matcher tree). Use whichever
     * form is more readable in the call site.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     */
    async verifyPresence(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        log.verify('Verifying presence of "%s" in "%s"', elementName, pageName);
        await this.actionWithStrategy(elementName, pageName, options).verifyPresence();
    }

    /**
     * Asserts that every element in the list is visible in the DOM, running all
     * checks concurrently. Equivalent to calling `verifyPresence` for each entry
     * inside a `Promise.all`, but with a single log line and no boilerplate.
     *
     * Use this when a test needs to assert the presence of many independent
     * elements on the same already-loaded page — the parallel resolution
     * removes the per-step serial overhead without changing the underlying
     * assertion semantics.
     *
     * @param targets - Array of `{ elementName, pageName, options? }` descriptors.
     * @example
     * await steps.verifyAllPresent([
     *   { elementName: 'productTitle', pageName: 'ProductDetailsPage' },
     *   { elementName: 'productPrice', pageName: 'ProductDetailsPage' },
     *   { elementName: 'addToCart',    pageName: 'ProductDetailsPage' },
     * ]);
     */
    async verifyAllPresent(targets: Array<{ elementName: string; pageName: string; options?: StepOptions }>): Promise<void> {
        log.verify('Verifying presence of %d elements in parallel', targets.length);
        await Promise.all(
            targets.map(({ elementName, pageName, options }) =>
                this.actionWithStrategy(elementName, pageName, options).verifyPresence(),
            ),
        );
    }

    /**
     * Checks whether an element is currently present and visible in the DOM.
     * Returns a boolean instead of throwing.
     *
     * On web any error answers `false`. On a device only a no-match answer
     * (no element matches) is `false`; any other error (an `unknown error`,
     * a stale reference twice in a row, a dead session) is thrown: the check
     * could not tell, and `false` would read it as "not there".
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options for element resolution.
     * @returns `true` if the element is visible, `false` otherwise.
     */
    async isPresent(elementName: string, pageName: string, options?: StepOptions): Promise<boolean> {
        log.verify('Checking presence of "%s" in "%s"', elementName, pageName);
        try {
            const element = await this.getElement(elementName, pageName, options);
            return await element.isVisible();
        } catch (err) {
            if (this.platform === 'web' || isNoMatchAnswer(err)) return false;
            throw err;
        }
    }

    /**
     * Unified visibility entry point. Returns a `VisibleChain` that is both:
     *
     * - **awaitable as `Promise<boolean>`** — the probe, never throws. Backwards
     *   compatible with the old `isVisible(): Promise<boolean>` signature —
     *   `await steps.isVisible('banner', 'Page', { timeout: 500 })` still
     *   resolves to a boolean at runtime.
     * - **chainable with action methods and the matcher tree** — the gate,
     *   silently skips when the element is hidden. Replaces `steps.on(...).ifVisible()`.
     *
     * Every probe and gate decision is logged under `tester:visible` with a
     * `[probe]` or `[gate]` tag so silently-skipped actions stay debuggable.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - `{ timeout?: 2000, containsText?: string }`.
     *
     * @example
     * ```ts
     * // Probe — returns boolean
     * const ok = await steps.isVisible('banner', 'Page', { timeout: 500 });
     *
     * // Gate — skips when hidden
     * await steps.isVisible('cookieBanner', 'Page').click();
     *
     * // Gate + containsText
     * await steps.isVisible('promo', 'Page', { containsText: '50% off' }).click();
     *
     * // Matcher tree — silently skipped when hidden
     * await steps.isVisible('banner', 'Page').text.toBe('Hello');
     * ```
     */
    isVisible(elementName: string, pageName: string, options?: IsVisibleOptions) {
        const timeout = options?.timeout ?? 2000;
        log.verify('Probing visibility of "%s" in "%s" (timeout: %dms)', elementName, pageName, timeout);
        return this.on(elementName, pageName).isVisible(options);
    }

    /**
     * Asserts that the element is not present in the DOM.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Optional step options (strategy not applicable for absence checks).
     */
    async verifyAbsence(elementName: string, pageName: string, options?: StepOptions): Promise<void> {
        log.verify('Verifying absence of "%s" in "%s"', elementName, pageName);
        // `verifyAbsence` derives its per-node attach slice and its `toBeHidden`
        // budget from the chain's effective timeout; `actionWithStrategy`
        // applies a caller-supplied `timeout` to the chain, so it reaches both.
        await this.actionWithStrategy(elementName, pageName, options).verifyAbsence();
    }

    /**
     * Asserts that an element's text content matches the expected value.
     *
     * Call with no `expectedText` to assert the element has any non-empty text:
     * `await steps.verifyText('status', 'Page');`
     *
     * Equivalent to the fluent form `steps.on(elementName, pageName).verifyText(expectedText)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param expectedText - The exact text to match against. Omit to assert "not empty".
     * @param verifyOptions - Optional verification options. Passing `{ notEmpty: true }`
     *   is redundant — omit `expectedText` to get the same behavior. The `notEmpty`
     *   flag on `TextVerifyOptions` is itself deprecated.
     * @param options - Optional step options for element resolution.
     */
    async verifyText(elementName: string, pageName: string, expectedText?: string, verifyOptions?: TextVerifyOptions, options?: StepOptions): Promise<void> {
        if (verifyOptions?.notEmpty !== undefined) {
            log.verify('[DEPRECATED] verifyText: the `notEmpty` option is redundant — call verifyText("%s", "%s") with no expectedText to assert "not empty".', elementName, pageName);
        }
        log.verify('Verifying text of "%s" in "%s"%s', elementName, pageName, expectedText === undefined ? ' is not empty' : ` matches: "${expectedText}"`);
        await this.actionWithStrategy(elementName, pageName, options).verifyText(expectedText, verifyOptions);
    }

    /**
     * Asserts the number of elements matching the locator satisfies the given condition.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyCount(countOptions)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param countOptions - Count condition.
     * @param options - Optional step options for element resolution.
     */
    async verifyCount(elementName: string, pageName: string, countOptions: CountVerifyOptions, options?: StepOptions): Promise<void> {
        log.verify('Verifying count for "%s" in "%s" with options: %O', elementName, pageName, countOptions);
        await this.actionWithStrategy(elementName, pageName, options).verifyCount(countOptions);
    }

    /**
     * Asserts that all image elements matching the locator have loaded successfully.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyImages(scroll, options)`.
     *
     * By default checks visibility, `src` attribute, and non-zero `naturalWidth`.
     * Pass `{ verifyDecoded: true }` to also run `Image.decode()` per image —
     * this adds a CDP round-trip per image and is most useful for thoroughness testing
     * rather than smoke checks.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param scroll - Whether to scroll each image into view before checking. Defaults to `true`.
     * @param options - Step options for element resolution and the per-call `timeout` of the check, plus `verifyDecoded` to run `Image.decode()` per image.
     */
    async verifyImages(elementName: string, pageName: string, scroll: boolean = true, options?: StepOptions & { verifyDecoded?: boolean }): Promise<void> {
        this.requireWeb('verifyImages');
        log.verify('Verifying images for "%s" in "%s" (scroll: %s)', elementName, pageName, scroll);
        const { verifyDecoded, ...stepOptions } = options ?? {};
        await this.actionWithStrategy(elementName, pageName, stepOptions).verifyImages(scroll, { verifyDecoded });
    }

    /**
     * Asserts that an element's text content contains the specified substring.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyTextContains(expectedText)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param expectedText - The substring expected to be found within the element's text.
     * @param options - Optional step options for element resolution.
     */
    async verifyTextContains(elementName: string, pageName: string, expectedText: string, options?: StepOptions): Promise<void> {
        log.verify('Verifying "%s" in "%s" contains text: "%s"', elementName, pageName, expectedText);
        await this.actionWithStrategy(elementName, pageName, options).verifyTextContains(expectedText);
    }

    /**
     * Asserts that an element is in the specified state.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyState(state)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param state - The expected state.
     * @param timeout - Optional timeout in milliseconds. When omitted, the fixture default is used.
     */
    async verifyState(
        elementName: string,
        pageName: string,
        state: 'enabled' | 'disabled' | 'editable' | 'checked' | 'focused' | 'visible' | 'hidden' | 'attached' | 'inViewport',
        timeout?: number
    ): Promise<void> {
        log.verify('Verifying "%s" in "%s" is %s', elementName, pageName, state);
        const action = this.on(elementName, pageName);
        if (timeout !== undefined) action.timeout(timeout);
        await action.verifyState(state);
    }

    /**
     * Asserts that an element has a specific HTML attribute with the expected value.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyAttribute(attributeName, expectedValue)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param attributeName - The name of the HTML attribute to check.
     * @param expectedValue - The expected value of the attribute.
     * @param options - Optional step options for element resolution.
     */
    async verifyAttribute(elementName: string, pageName: string, attributeName: string, expectedValue: string, options?: StepOptions): Promise<void> {
        log.verify('Verifying "%s" in "%s" has attribute "%s" = "%s"', elementName, pageName, attributeName, expectedValue);
        await this.actionWithStrategy(elementName, pageName, options).verifyAttribute(attributeName, expectedValue);
    }

    /**
     * Asserts that an element's HTML equals the expected string exactly.
     * Defaults to `innerHTML`; pass `{ outer: true }` for `outerHTML`.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyHtml(expected, htmlOptions)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param expected - The expected HTML string.
     * @param htmlOptions - `outer` switches between innerHTML/outerHTML.
     * @param options - Optional step options for element resolution.
     */
    async verifyHtml(elementName: string, pageName: string, expected: string, htmlOptions?: { outer?: boolean }, options?: StepOptions): Promise<void> {
        this.requireWeb('verifyHtml');
        log.verify('Verifying %s HTML of "%s" in "%s" matches exactly', htmlOptions?.outer ? 'outer' : 'inner', elementName, pageName);
        await this.actionWithStrategy(elementName, pageName, options).verifyHtml(expected, htmlOptions);
    }

    /**
     * Asserts that an element's HTML contains the specified substring.
     * Defaults to `innerHTML`; pass `{ outer: true }` for `outerHTML`.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyHtmlContains(substring, htmlOptions)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param substring - The substring expected to appear in the element's HTML.
     * @param htmlOptions - `outer` switches between innerHTML/outerHTML.
     * @param options - Optional step options for element resolution.
     */
    async verifyHtmlContains(elementName: string, pageName: string, substring: string, htmlOptions?: { outer?: boolean }, options?: StepOptions): Promise<void> {
        this.requireWeb('verifyHtmlContains');
        log.verify('Verifying %s HTML of "%s" in "%s" contains: "%s"', htmlOptions?.outer ? 'outer' : 'inner', elementName, pageName, substring);
        await this.actionWithStrategy(elementName, pageName, options).verifyHtmlContains(substring, htmlOptions);
    }

    /**
     * Asserts that an element's HTML matches a regular expression.
     * Defaults to `innerHTML`; pass `{ outer: true }` for `outerHTML`.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyHtmlMatches(regex, htmlOptions)`.
     */
    async verifyHtmlMatches(elementName: string, pageName: string, regex: RegExp, htmlOptions?: { outer?: boolean }, options?: StepOptions): Promise<void> {
        this.requireWeb('verifyHtmlMatches');
        log.verify('Verifying %s HTML of "%s" in "%s" matches regex %s', htmlOptions?.outer ? 'outer' : 'inner', elementName, pageName, regex);
        await this.actionWithStrategy(elementName, pageName, options).verifyHtmlMatches(regex, htmlOptions);
    }

    /**
     * Asserts that the page-level HTML equals the expected string exactly.
     * Defaults to `document.body.innerHTML`; pass `{ outer: true }` for the full
     * `<html>` document outerHTML.
     *
     * @param expected - The expected HTML string.
     * @param options - `outer` switches between body.innerHTML / documentElement.outerHTML;
     *   `negated` flips the assertion; `timeout` overrides the default; `errorMessage` adds a header.
     */
    async verifyPageHtml(expected: string, options?: { outer?: boolean; negated?: boolean; timeout?: number; errorMessage?: string }): Promise<void> {
        this.requireWeb('verifyPageHtml');
        log.verify('Verifying page %s HTML matches exactly', options?.outer ? 'outer' : 'inner');
        await this.verify.pageHtml(expected, options);
    }

    /**
     * Asserts that the page-level HTML contains the specified substring.
     * Defaults to `document.body.innerHTML`; pass `{ outer: true }` for the full document outerHTML.
     *
     * Use this to confirm an injected payload appears unescaped (`negated: false`)
     * or was correctly escaped (`negated: true`) anywhere on the rendered page.
     *
     * @example
     * ```ts
     * // XSS probe — payload must NOT appear raw in rendered HTML
     * await steps.verifyPageHtmlContains('<img src=x onerror=alert(1)>', { negated: true });
     * ```
     */
    async verifyPageHtmlContains(substring: string, options?: { outer?: boolean; negated?: boolean; timeout?: number; errorMessage?: string }): Promise<void> {
        this.requireWeb('verifyPageHtmlContains');
        log.verify('Verifying page %s HTML contains: "%s"', options?.outer ? 'outer' : 'inner', substring);
        await this.verify.pageHtmlContains(substring, options);
    }

    /**
     * Asserts that the page-level HTML matches a regular expression.
     * Defaults to `document.body.innerHTML`; pass `{ outer: true }` for the full document outerHTML.
     */
    async verifyPageHtmlMatches(regex: RegExp, options?: { outer?: boolean; negated?: boolean; timeout?: number; errorMessage?: string }): Promise<void> {
        this.requireWeb('verifyPageHtmlMatches');
        log.verify('Verifying page %s HTML matches regex %s', options?.outer ? 'outer' : 'inner', regex);
        await this.verify.pageHtmlMatches(regex, options);
    }

    /**
     * Asserts a property of `localStorage[key]`. Pick one matcher: `equals`
     * (exact match), `contains` (substring), `matches` (regex), or `present`
     * (existence). The chosen matcher is enforced at the type level by the
     * `StorageVerifyOptions` discriminated union — passing two is a type error.
     *
     * Polls until the predicate holds or the timeout expires, so this survives
     * the race between a UI action firing and its persistence side-effect.
     *
     * @example
     * ```ts
     * await steps.verifyLocalStorage('theme', { equals: 'dark' });
     * await steps.verifyLocalStorage('flag', { contains: 'enabled' });
     * await steps.verifyLocalStorage('build', { matches: /^v\d+$/ });
     * await steps.verifyLocalStorage('seen', { present: true });
     * await steps.verifyLocalStorage('seen', { present: false });          // absence
     * await steps.verifyLocalStorage('seen', { present: true, negated: true });  // same
     * ```
     */
    async verifyLocalStorage(key: string, options: StorageVerifyOptions): Promise<void> {
        this.requireWeb('verifyLocalStorage');
        await this.verifyStorage('local', key, options);
    }

    /** See `verifyLocalStorage` — same matcher shape, against `window.sessionStorage`. */
    async verifySessionStorage(key: string, options: StorageVerifyOptions): Promise<void> {
        this.requireWeb('verifySessionStorage');
        await this.verifyStorage('session', key, options);
    }

    /** Single dispatcher for `verifyLocalStorage` / `verifySessionStorage`. */
    private async verifyStorage(type: 'local' | 'session', key: string, options: StorageVerifyOptions): Promise<void> {
        const label = type === 'local' ? 'localStorage' : 'sessionStorage';
        const modifiers = { negated: options.negated, timeout: options.timeout, errorMessage: options.errorMessage };
        if ('equals' in options && options.equals !== undefined) {
            log.verify('Verifying %s[%s] is %s', label, JSON.stringify(key), JSON.stringify(options.equals));
            await (type === 'local' ? this.verify.localStorage(key, options.equals, modifiers) : this.verify.sessionStorage(key, options.equals, modifiers));
            return;
        }
        if ('contains' in options && options.contains !== undefined) {
            log.verify('Verifying %s[%s] contains %s', label, JSON.stringify(key), JSON.stringify(options.contains));
            await (type === 'local' ? this.verify.localStorageContains(key, options.contains, modifiers) : this.verify.sessionStorageContains(key, options.contains, modifiers));
            return;
        }
        if ('matches' in options && options.matches !== undefined) {
            log.verify('Verifying %s[%s] matches %s', label, JSON.stringify(key), options.matches);
            await (type === 'local' ? this.verify.localStorageMatches(key, options.matches, modifiers) : this.verify.sessionStorageMatches(key, options.matches, modifiers));
            return;
        }
        // 'present' branch. The underlying `localStoragePresent` assertion only
        // knows "is present" — we flip it (`negated: true`) to assert absence.
        // `present: false` is an absence check; an explicit `negated: true`
        // flips again. Two flips cancel: underlyingNegated holds when wantPresent
        // and userNegated are both true OR both false (i.e. they agree).
        const wantPresent = options.present !== false;
        const userNegated = modifiers.negated ?? false;
        const negated = wantPresent === userNegated;
        log.verify('Verifying %s[%s] is %spresent', label, JSON.stringify(key), negated ? 'not ' : '');
        const presentOptions = { ...modifiers, negated };
        if (type === 'local') {
            await this.verify.localStoragePresent(key, presentOptions);
        } else {
            await this.verify.sessionStoragePresent(key, presentOptions);
        }
    }

    /**
     * Retrying assertion over a `window`-level value read by dotted path. Pick
     * EXACTLY ONE matcher in the `WindowVerifyOptions` union: `equals` |
     * `contains` | `matches` (RegExp) | `present` (boolean) | `truthy` (boolean)
     * | `greaterThan` | `lessThan`. Supports `{ negated?, timeout?, errorMessage? }`
     * modifiers, exactly like the storage verifiers. Polls until the predicate
     * holds (or its negation) or the timeout expires.
     *
     * @example
     * ```ts
     * await steps.verifyWindowProperty('dataLayer.length', { greaterThan: 0 });
     * await steps.verifyWindowProperty('__test.flag', { equals: true });
     * await steps.verifyWindowProperty('__XSS_FIRED', { present: false });
     * await steps.verifyWindowProperty('document.title', { matches: /Vue/i });
     * ```
     */
    async verifyWindowProperty(path: string, options: WindowVerifyOptions): Promise<void> {
        this.requireWeb('verifyWindowProperty');
        const modifiers = { negated: options.negated, timeout: options.timeout, errorMessage: options.errorMessage };
        // Dispatch on PROPERTY PRESENCE, not `!== undefined`: the union types
        // `equals`/`contains` as `unknown`, so a caller may legally pass an
        // explicit `undefined` — keying on `'x' in options` keeps that on the
        // intended branch instead of silently falling through to `present`.
        if ('equals' in options) {
            log.verify('Verifying window.%s equals %o', path, options.equals);
            const expected = options.equals;
            await this.verify.windowProperty(path, v => v === expected, `to equal ${safeStringify(expected)}`, modifiers);
            return;
        }
        if ('contains' in options) {
            log.verify('Verifying window.%s contains %o', path, options.contains);
            const needle = options.contains;
            await this.verify.windowProperty(
                path,
                // Gate on the value being defined first — otherwise a missing
                // path stringifies to "undefined" and `{ contains: 'undef' }`
                // would falsely pass (the storage verifiers fail on absence).
                v => v !== undefined && (Array.isArray(v) ? v.includes(needle) : String(v).includes(String(needle))),
                `to contain ${safeStringify(needle)}`,
                modifiers,
            );
            return;
        }
        if ('matches' in options && options.matches !== undefined) {
            log.verify('Verifying window.%s matches %s', path, options.matches);
            const regex = options.matches;
            await this.verify.windowProperty(path, v => v != null && regex.test(String(v)), `to match ${regex}`, modifiers);
            return;
        }
        if ('truthy' in options && options.truthy !== undefined) {
            const wantTruthy = options.truthy;
            log.verify('Verifying window.%s is %s', path, wantTruthy ? 'truthy' : 'falsy');
            await this.verify.windowProperty(path, v => Boolean(v) === wantTruthy, wantTruthy ? 'to be truthy' : 'to be falsy', modifiers);
            return;
        }
        if ('greaterThan' in options && options.greaterThan !== undefined) {
            log.verify('Verifying window.%s > %d', path, options.greaterThan);
            const bound = options.greaterThan;
            await this.verify.windowProperty(path, v => Number(v) > bound, `to be greater than ${bound}`, modifiers);
            return;
        }
        if ('lessThan' in options && options.lessThan !== undefined) {
            log.verify('Verifying window.%s < %d', path, options.lessThan);
            const bound = options.lessThan;
            await this.verify.windowProperty(path, v => Number(v) < bound, `to be less than ${bound}`, modifiers);
            return;
        }
        // 'present' branch. The base predicate is "value is not undefined"; we
        // flip via negation to assert absence. `present: false` is an absence
        // check; an explicit `negated: true` flips again. Two flips cancel.
        const wantPresent = options.present !== false;
        const userNegated = modifiers.negated ?? false;
        const negated = wantPresent === userNegated;
        log.verify('Verifying window.%s is %spresent', path, negated ? 'not ' : '');
        await this.verify.windowProperty(path, v => v !== undefined, 'to be present', { ...modifiers, negated });
    }

    // ==========================================
    // Session-aware HTTP requests (page.request)
    // ==========================================
    //
    // Backed by Playwright's `page.request` (APIRequestContext), which shares
    // the browser context's cookies/session. Distinct from the wasapi `api*`
    // external-service client. `failOnStatusCode` defaults to `false` so status
    // assertions work on 4xx/5xx responses.

    /** Session-aware `GET`. Shares the browser context's cookies. */
    async requestGet(url: string, opts?: BrowserRequestOptions): Promise<BrowserResponse> {
        this.requireWeb('requestGet');
        log.api('Request GET %s', url);
        return await this.webRequest().get(url, opts);
    }

    /** Session-aware `POST`. Shares the browser context's cookies. */
    async requestPost(url: string, opts?: BrowserRequestOptions): Promise<BrowserResponse> {
        this.requireWeb('requestPost');
        log.api('Request POST %s', url);
        return await this.webRequest().post(url, opts);
    }

    /** Session-aware `PUT`. Shares the browser context's cookies. */
    async requestPut(url: string, opts?: BrowserRequestOptions): Promise<BrowserResponse> {
        this.requireWeb('requestPut');
        log.api('Request PUT %s', url);
        return await this.webRequest().put(url, opts);
    }

    /** Session-aware `PATCH`. Shares the browser context's cookies. */
    async requestPatch(url: string, opts?: BrowserRequestOptions): Promise<BrowserResponse> {
        this.requireWeb('requestPatch');
        log.api('Request PATCH %s', url);
        return await this.webRequest().patch(url, opts);
    }

    /** Session-aware `DELETE`. Shares the browser context's cookies. */
    async requestDelete(url: string, opts?: BrowserRequestOptions): Promise<BrowserResponse> {
        this.requireWeb('requestDelete');
        log.api('Request DELETE %s', url);
        return await this.webRequest().delete(url, opts);
    }

    /** Session-aware `HEAD`. Shares the browser context's cookies. */
    async requestHead(url: string, opts?: BrowserRequestOptions): Promise<BrowserResponse> {
        this.requireWeb('requestHead');
        log.api('Request HEAD %s', url);
        return await this.webRequest().head(url, opts);
    }

    /**
     * Asserts a {@link BrowserResponse}'s status equals `code`. Simple throw
     * helper — not a retrying assertion (the response is already resolved).
     */
    async verifyRequestStatus(res: BrowserResponse, code: number): Promise<void> {
        log.verify('Verifying request status is %d', code);
        if (res.status !== code) {
            throw new Error(`expected request to ${res.url} to have status ${code}, got ${res.status} (${res.statusText})`);
        }
    }

    /**
     * Asserts a {@link BrowserResponse} carries a header. Name match is
     * case-insensitive (header names are, per RFC 9110). When `value` is
     * omitted, asserts presence only; a string asserts exact equality —
     * header VALUES are case-sensitive (ETags, redirect Location paths,
     * nonces), matching `verifyApiHeader`; use a RegExp with the `i` flag
     * for case-insensitive matching.
     */
    async verifyRequestHeader(res: BrowserResponse, name: string, value?: string | RegExp): Promise<void> {
        log.verify('Verifying response header "%s"', name);
        const lower = name.toLowerCase();
        // Playwright lower-cases header keys, but normalise defensively.
        const entry = Object.entries(res.headers).find(([k]) => k.toLowerCase() === lower);
        if (!entry) {
            throw new Error(`expected response from ${res.url} to have header "${name}", but it was absent`);
        }
        const actual = entry[1];
        if (value === undefined) return;
        if (value instanceof RegExp) {
            if (!value.test(actual)) {
                throw new Error(`expected response header "${name}" to match ${value}, got "${actual}"`);
            }
            return;
        }
        if (actual !== value) {
            throw new Error(`expected response header "${name}" to be "${value}", got "${actual}"`);
        }
    }

    /** Asserts a {@link BrowserResponse} is a 2xx success. Simple throw helper. */
    async verifyRequestOk(res: BrowserResponse): Promise<void> {
        log.verify('Verifying request ok (2xx)');
        if (!res.ok) {
            throw new Error(`expected request to ${res.url} to be ok (2xx), got ${res.status} (${res.statusText})`);
        }
    }

    /**
     * Asserts that the current page URL contains the specified substring.
     * @param text - The substring expected to be found in the current URL.
     */
    async verifyUrlContains(text: string): Promise<void> {
        this.requireWeb('verifyUrlContains');
        log.verify('Verifying current URL contains: "%s"', text);
        await this.verify.urlContains(text);
    }

    /**
     * Asserts the document body contains the given text — the page-level mirror
     * of {@link verifyTextContains}. Accepts a substring or a RegExp and retries
     * with web-first semantics until the body matches or the timeout expires.
     *
     * Use for page-wide copy checks where no single element is the natural scope
     * (a flash message anywhere on the page, a "404 / niet gevonden" body, etc.).
     *
     * @param text - Substring or RegExp expected somewhere in the rendered body text.
     * @param options - `{ timeout?, errorMessage? }`.
     * @example
     * ```ts
     * await steps.verifyPageContainsText('Wishlist');
     * await steps.verifyPageContainsText(/404|niet gevonden/i);
     * ```
     */
    async verifyPageContainsText(text: string | RegExp, options?: { timeout?: number; errorMessage?: string }): Promise<void> {
        this.requireWeb('verifyPageContainsText');
        log.verify('Verifying page body contains: %s', text instanceof RegExp ? text.toString() : `"${text}"`);
        await this.verify.pageContainsText(text, options);
    }

    /**
     * Asserts the document body does NOT contain the given text — the negated
     * companion to {@link verifyPageContainsText}. Use for "not a 404" /
     * no-error-copy body checks.
     *
     * NOTE: this is a TEXT-level check (`toContainText` reads rendered text),
     * so it can never see raw markup — injected `<script>` that executes does
     * not appear in the body text, while inert, escaped markup DOES show up as
     * text. For markup-level assertions use
     * {@link verifyPageHtmlContains} with `{ negated: true }`.
     *
     * @param text - Substring or RegExp expected to be absent from the body text.
     * @param options - `{ timeout?, errorMessage? }`.
     * @example
     * ```ts
     * await steps.verifyPageNotContainsText(/page not found/i);
     * await steps.verifyPageNotContainsText(/server error/i);
     * ```
     */
    async verifyPageNotContainsText(text: string | RegExp, options?: { timeout?: number; errorMessage?: string }): Promise<void> {
        this.requireWeb('verifyPageNotContainsText');
        log.verify('Verifying page body does NOT contain: %s', text instanceof RegExp ? text.toString() : `"${text}"`);
        await this.verify.pageNotContainsText(text, options);
    }

    /**
     * Asserts the page `<title>` equals the given string or matches the RegExp.
     * Wraps Playwright's `expect(page).toHaveTitle`.
     *
     * @param title - Exact title string or a RegExp the title must match.
     * @param options - `{ timeout?, errorMessage? }`.
     * @example
     * ```ts
     * await steps.verifyPageTitle('Dashboard');
     * await steps.verifyPageTitle(/Wishlist/i);
     * ```
     */
    async verifyPageTitle(title: string | RegExp, options?: { timeout?: number; errorMessage?: string }): Promise<void> {
        this.requireWeb('verifyPageTitle');
        log.verify('Verifying page title: %s', title instanceof RegExp ? title.toString() : `"${title}"`);
        await this.verify.pageTitle(title, options);
    }

    /**
     * Asserts that an input, textarea, or select element has the expected value.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyInputValue(expectedValue)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param expectedValue - The expected value of the input.
     * @param options - Optional step options for element resolution.
     */
    async verifyInputValue(elementName: string, pageName: string, expectedValue: string, options?: StepOptions): Promise<void> {
        log.verify('Verifying input value of "%s" in "%s" matches: "%s"', elementName, pageName, expectedValue);
        await this.actionWithStrategy(elementName, pageName, options).verifyInputValue(expectedValue);
    }

    /**
     * Asserts the number of open browser tabs/pages matches the expected count.
     * @param expectedCount - The expected number of open tabs.
     */
    async verifyTabCount(expectedCount: number): Promise<void> {
        this.requireWeb('verifyTabCount');
        log.verify('Verifying tab count is %d', expectedCount);
        await this.verify.tabCount(expectedCount);
    }

    /**
     * Entry point for the matcher tree. Resolves the named element and returns
     * an `ExpectBuilder` that exposes field-scoped matchers (`.text`, `.value`,
     * `.attributes`, `.count`, `.visible`, `.enabled`, `.css(prop)`, `.not`)
     * plus the predicate escape hatch `.satisfy(predicate)` for assertions the
     * matcher tree doesn't cover.
     *
     * @example
     * // Matcher tree
     * await steps.expect('price', 'ProductPage').text.toBe('$19.99');
     * await steps.expect('items', 'ListPage').count.toBeGreaterThan(3);
     * await steps.expect('link', 'Page').attributes.get('href').toBe('/x');
     * await steps.expect('error', 'Page').not.text.toContain('crash');
     *
     * // Predicate chain — assertion executes when awaited
     * await steps.expect('price', 'ProductPage')
     *   .satisfy(el => parseFloat(el.text.slice(1)) > 10)
     *   .throws('price must be above $10');
     */
    expect(elementName: string, pageName: string): ExpectBuilder {
        const action = new ElementAction(this.repo, elementName, pageName, this.actionFamily(), this.timeout);
        log.verify('Building matcher tree for "%s" in "%s"', elementName, pageName);
        return new ExpectBuilder(action.buildExpectContext());
    }

    /**
     * Asserts that the text contents of all elements matching the locator appear
     * in the exact order specified.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyOrder(expectedTexts)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param expectedTexts - The expected text values in their expected order.
     * @param options - Optional step options for element resolution.
     */
    async verifyOrder(elementName: string, pageName: string, expectedTexts: string[], options?: StepOptions): Promise<void> {
        log.verify('Verifying order of "%s" in "%s": %O', elementName, pageName, expectedTexts);
        await this.actionWithStrategy(elementName, pageName, options).verifyOrder(expectedTexts);
    }

    /**
     * Asserts that a computed CSS property of an element matches the expected value.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyCssProperty(property, expectedValue)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param property - The CSS property name.
     * @param expectedValue - The expected computed value.
     * @param options - Optional step options for element resolution.
     */
    async verifyCssProperty(elementName: string, pageName: string, property: string, expectedValue: string, options?: StepOptions): Promise<void> {
        this.requireWeb('verifyCssProperty');
        log.verify('Verifying CSS "%s" of "%s" in "%s" = "%s"', property, elementName, pageName, expectedValue);
        await this.actionWithStrategy(elementName, pageName, options).verifyCssProperty(property, expectedValue);
    }

    /**
     * Asserts that the text contents of all elements matching the locator are sorted
     * in the specified direction.
     *
     * Equivalent to `steps.on(elementName, pageName).verifyListOrder(direction)`.
     *
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param direction - `'asc'` for ascending or `'desc'` for descending.
     * @param options - Optional step options for element resolution.
     */
    async verifyListOrder(elementName: string, pageName: string, direction: 'asc' | 'desc', options?: StepOptions): Promise<void> {
        log.verify('Verifying "%s" in "%s" is sorted %s', elementName, pageName, direction);
        await this.actionWithStrategy(elementName, pageName, options).verifyListOrder(direction);
    }

    // ==========================================
    // LISTED ELEMENT STEPS
    // ==========================================

    /**
     * Clicks a specific element within a list identified by its visible text or an HTML attribute.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Match criteria.
     */
    async clickListedElement(elementName: string, pageName: string, options: ListedElementMatch): Promise<void> {
        log.interact('Clicking listed element in "%s" > "%s" with options: %O', pageName, elementName, options);
        requireListedMatch(this.repo, options);
        const baseElement = await this.getAllElement(elementName, pageName);
        const target = await this.interact.getListedElement(baseElement, options, this.repo);
        await this.interact.click(target, { subject: `${pageName}.${elementName}` });
    }

    /**
     * Verifies a specific element within a list.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Match and assertion criteria.
     */
    async verifyListedElement(elementName: string, pageName: string, options: VerifyListedOptions): Promise<void> {
        log.verify('Verifying listed element in "%s" > "%s" with options: %O', pageName, elementName, options);
        requireListedMatch(this.repo, options);
        const baseElement = await this.getAllElement(elementName, pageName);
        const target = await this.interact.getListedElement(baseElement, options, this.repo);

        if (options.expectedText !== undefined) {
            await this.verify.text(target, options.expectedText);
            return;
        }

        if (options.expected) {
            const { name, value } = options.expected;
            if (typeof value === 'string') {
                await this.verify.attribute(target, name, value);
            } else {
                await this.verify.attributeMatches(target, name, new RegExp(value.regex, value.flags));
            }
            return;
        }

        await this.verify.presence(target);
    }

    /**
     * Extracts data from a specific element within a list.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param options - Match and extraction criteria.
     * @returns The extracted text content or attribute value, or `null`.
     */
    async getListedElementData(elementName: string, pageName: string, options: GetListedDataOptions): Promise<string | null> {
        log.extract('Extracting data from listed element in "%s" > "%s" with options: %O', pageName, elementName, options);
        requireListedMatch(this.repo, options);
        const baseElement = await this.getAllElement(elementName, pageName);
        const target = await this.interact.getListedElement(baseElement, options, this.repo);

        if (options.extractAttribute) {
            return await this.extract.getAttribute(target, options.extractAttribute);
        }

        return await this.extract.getText(target);
    }

    // ==========================================
    // WAIT STEPS
    // ==========================================

    /**
     * Waits for an element to reach the specified state before proceeding.
     * Throws on timeout as of 0.3.7; pass `{ optional: true }` to probe
     * without failing (resolves `false` instead).
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param state - The desired state to wait for.
     * @param options - Optional step options: element resolution, `timeout` (per-call override), `optional` (soft probe).
     * @returns `true` when the state was reached; `false` only when `optional` and the wait timed out.
     */
    async waitForState(
        elementName: string,
        pageName: string,
        state: 'visible' | 'attached' | 'hidden' | 'detached' = 'visible',
        options?: StepOptions
    ): Promise<boolean> {
        log.wait('Waiting for "%s" in "%s" to be "%s"', elementName, pageName, state);
        const element = await this.getElement(elementName, pageName, options);
        const timeout = options?.timeout ?? this.timeout;
        try {
            // on a device with screens registered (whenItAppears), the wait checks them while the element is not there
            if (this.platform !== 'web' && this.interrupts.length) await this.utils.waitForState(element, state, timeout);
            else await element.waitFor({ state, timeout });
            return true;
        } catch (error) {
            if (options?.optional) {
                log.wait("Element '%s.%s' did not reach state '%s' within %dms (optional wait — continuing)", pageName, elementName, state, timeout);
                return false;
            }
            const causeMsg = error instanceof Error ? error.message : String(error);
            throw new Error(`waitForState: '${pageName}.${elementName}' did not reach state '${state}' within ${timeout}ms. ${causeMsg}`);
        }
    }

    /**
     * Handles a screen that may or may not appear (a prompt, a sheet, a screen an app opens on some launches) when it
     * appears, instead of waiting for it. Register it once, before the steps it may interrupt; the test then goes on
     * at full speed, and no step waits out a timeout for a screen that never comes.
     *
     * - **Web:** Playwright's `page.addLocatorHandler`: before each action, if the element is visible, the handler
     *   runs first (it must make the element go away).
     * - **Android / iOS:** a WebDriver session takes one command at a time, so nothing watches in the background.
     *   The element is checked (one quick read) right before every step for `watchMs` after this call, and while any
     *   step waits for its element, every second or so. When it is visible the handler runs, then the step goes on.
     *   A step's own element that is already there costs nothing extra outside the `watchMs` window.
     *
     * The handler's own steps never trigger a handler. A screen that arrives in the middle of a step (after its
     * check, before its tap) is not caught by that step; the next step's check or wait catches it.
     *
     * @param elementName - An element of the screen, as defined under the given page (e.g. its dismiss button).
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param handler - Puts the screen away, typically with steps (`() => steps.click('notNow', 'HomeScreen')`).
     * @param options - `times` (how often it may run), `watchMs` (devices: the before-step window, default 10 s).
     *
     * @example
     * ```ts
     * await steps.whenItAppears('voucherPromptNotNow', 'HomeScreen', () => steps.click('voucherPromptNotNow', 'HomeScreen'));
     * await steps.whenItAppears('backToOrdersButton', 'OrderTrackingScreen', () => steps.pressBack());
     * await steps.click('searchField', 'HomeScreen'); // no 8 s waits for either screen
     * ```
     */
    async whenItAppears(elementName: string, pageName: string, handler: () => Promise<unknown>, options?: WhenItAppearsOptions): Promise<void> {
        const times = options?.times ?? Infinity;
        if (!(times > 0)) throw new Error(`whenItAppears: times must be a positive number, got ${options?.times}`);
        const watchMs = options?.watchMs ?? 10_000;
        if (!(watchMs >= 0)) throw new Error(`whenItAppears: watchMs must be zero or more, got ${options?.watchMs}`);
        log.wait('Handling "%s" in "%s" whenever it appears', elementName, pageName);
        if (this.platform === 'web') {
            const page = this.webPage('whenItAppears');
            const el = await this.getElement(elementName, pageName);
            requireWebElement('Steps.whenItAppears', el);
            const key = `${pageName}.${elementName}`;
            const previous = this.webInterrupts.get(key);
            if (previous) await page.removeLocatorHandler(previous);
            await page.addLocatorHandler(el.locator, async () => { await handler(); }, Number.isFinite(times) ? { times } : undefined);
            this.webInterrupts.set(key, el.locator);
            return;
        }
        this.interrupts = this.interrupts.filter((i) => !(i.elementName === elementName && i.pageName === pageName));
        this.interrupts.push({ elementName, pageName, handler, remaining: times, watchUntil: Date.now() + watchMs });
        this.setInterruptCheck(() => this.checkInterrupts(false));
    }

    /**
     * Device platforms: hands the check to every wait a step can run: `waitForState` here, and the element waits
     * inside the family's actions (`click`, `fill`, `check`, …) and extractions (`getText`, …), which each hold
     * their own `Utils`.
     */
    private setInterruptCheck(check: (() => Promise<boolean>) | undefined): void {
        this.interruptCheck = check;
        this.utils.setInterruptCheck?.(check);
        this.interact.setInterruptCheck?.(check);
        this.extract.setInterruptCheck?.(check);
    }

    /**
     * The family a `steps.on(...)` chain or a matcher tree acts through. It is built per chain, so the check
     * {@link whenItAppears} registered is handed to its actions and extractions too.
     */
    private actionFamily(): ElementActionFamily {
        const family = actionFamilyOf(this.factory);
        if (this.interruptCheck) {
            family.interact.setInterruptCheck?.(this.interruptCheck);
            family.extract.setInterruptCheck?.(this.interruptCheck);
        }
        return family;
    }

    /** Stops handling a screen registered with {@link whenItAppears}. */
    async stopWatching(elementName: string, pageName: string): Promise<void> {
        if (this.platform === 'web') {
            const key = `${pageName}.${elementName}`;
            const locator = this.webInterrupts.get(key);
            if (locator) await this.webPage('stopWatching').removeLocatorHandler(locator);
            this.webInterrupts.delete(key);
            return;
        }
        this.interrupts = this.interrupts.filter((i) => !(i.elementName === elementName && i.pageName === pageName));
        if (!this.interrupts.length) this.setInterruptCheck(undefined);
    }

    /**
     * Device platforms: the repository every step, chain and verification resolves through, wrapped so that a lookup
     * first checks the screens {@link whenItAppears} registered (nothing when none is registered). A step's first
     * lookup checks the ones in their `watchMs` window; a repeat of the same lookup soon after is a verification or
     * a wait polling for an element that is not there yet, and checks all of them, at most once a second.
     */
    private watchedRepo(repo: ElementRepository): ElementRepository {
        const lookups = new Set(['get', 'getAll', 'getRandom', 'getByText', 'getByIndex', 'getVisible']);
        return new Proxy(repo, {
            get: (target, prop) => {
                const value = Reflect.get(target, prop, target) as unknown;
                if (typeof value !== 'function') return value;
                const bound = (value as (...a: unknown[]) => unknown).bind(target);
                if (typeof prop !== 'string' || !lookups.has(prop)) return bound;
                return async (...args: unknown[]) => {
                    if (!this.inInterruptHandler.getStore()) {
                        // a handler a timed-out step left running ends before this step goes on
                        if (this.interruptRun) await this.interruptRun.catch(() => undefined);
                        if (this.interrupts.length) await this.beforeLookup(`${String(args[1])}.${String(args[0])}`);
                    }
                    return await bound(...args);
                };
            },
        });
    }

    /** See {@link watchedRepo}. */
    private async beforeLookup(key: string): Promise<void> {
        const now = Date.now();
        const polling = this.lastLookup?.key === key && now - this.lastLookup.at < 1_500;
        this.lastLookup = { key, at: now };
        if (!polling) { await this.checkInterrupts(true); return; }
        if (now - this.lastPollCheck < 1_000) return;
        this.lastPollCheck = now;
        await this.checkInterrupts(false);
    }

    /**
     * Device platforms: checks the screens {@link whenItAppears} registered and runs the handler of the first one
     * visible. Before a step (`beforeStep`) only the ones still in their `watchMs` window; during a wait all of them.
     * A lookup error is "not visible", except a fatal driver error (a dead session), which is thrown.
     * @returns `true` when a handler ran.
     */
    private async checkInterrupts(beforeStep: boolean): Promise<boolean> {
        if (this.inInterruptHandler.getStore()) return false;
        // one check at a time (steps can run concurrently, e.g. verifyAllPresent): wait for the one running
        while (this.interruptRun) await this.interruptRun.catch(() => undefined);
        const now = Date.now();
        const due = this.interrupts.filter((i) => i.remaining > 0 && (!beforeStep || now < i.watchUntil));
        if (!due.length) return false;
        const run = this.runInterruptChecks(due, beforeStep);
        this.interruptRun = run;
        try {
            return await run;
        } finally {
            if (this.interruptRun === run) this.interruptRun = undefined;
        }
    }

    /** See {@link checkInterrupts}: the reads, and the handler of the first screen visible. */
    private async runInterruptChecks(due: DeviceInterrupt[], beforeStep: boolean): Promise<boolean> {
        for (const i of due) {
            let shown = false;
            const started = Date.now();
            try {
                // every match, then the first one's visibility: a list lookup answers at once when nothing matches,
                // where a single-element read on a device first waits for the element to exist (WebdriverIO's
                // waitforTimeout, 3 s by default: measured 2 to 5 s per check on a live Android run)
                const matches = await (await this.rawRepo.get(i.elementName, i.pageName)).all();
                shown = matches.length > 0 && await matches[0].isVisible();
            } catch (err) {
                if (isFatalDriverError(err)) throw err;
            }
            log.wait('Checked "%s" in "%s" (whenItAppears, %s): %s in %dms', i.elementName, i.pageName, beforeStep ? 'before a step' : 'while waiting', shown ? 'visible' : 'not visible', Date.now() - started);
            if (!shown) continue;
            log.interact('"%s" in "%s" appeared: running its whenItAppears handler', i.elementName, i.pageName);
            i.remaining -= 1;
            if (i.remaining <= 0) {
                // used up: no wait checks it again
                this.interrupts = this.interrupts.filter((x) => x !== i);
                if (!this.interrupts.length) this.setInterruptCheck(undefined);
            }
            await this.inInterruptHandler.run(true, () => i.handler());
            return true;
        }
        return false;
    }

    /**
     * Waits for an element to reach a specific state, then clicks it.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param state - The state to wait for before clicking. Defaults to `'visible'`.
     * @param options - Optional step options for element resolution.
     */
    async waitAndClick(
        elementName: string,
        pageName: string,
        state: 'visible' | 'attached' | 'hidden' | 'detached' = 'visible',
        options?: StepOptions
    ): Promise<void> {
        log.interact('Waiting for "%s" in "%s" to be "%s", then clicking', elementName, pageName, state);
        const element = await this.getElement(elementName, pageName, options);
        // Deliberately NOT forwarding `options.optional`: a wait-then-click on a
        // missing element must throw — soft-skipping the wait would just defer
        // the failure to the click with a less precise error.
        await this.utils.waitForState(element, state, options?.timeout);
        await this.interact.click(element, { subject: `${pageName}.${elementName}` });
    }

    /**
     * Clicks the element at a specific zero-based index from all elements matching the locator.
     * @param elementName - The element name as defined under the given page.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param index - The zero-based index of the element to click.
     * @throws Error if no element exists at the specified index.
     */
    async clickNth(elementName: string, pageName: string, index: number): Promise<void> {
        log.interact('Clicking element at index %d of "%s" in "%s"', index, elementName, pageName);
        const element = await this.repo.getByIndex(elementName, pageName, index);
        if (!element) throw new Error(`No element at index ${index} for "${elementName}" in "${pageName}"`);
        await this.interact.click(element, { subject: `${pageName}.${elementName}` });
    }

    // ==========================================
    // COMPOSITE / WORKFLOW STEPS
    // ==========================================

    /**
     * Fills multiple form fields on the same page in a single call.
     * @param pageName - The page name as defined in `page-repository.json`.
     * @param fields - A map of `elementName` to value.
     */
    async fillForm(pageName: string, fields: Record<string, FillFormValue>): Promise<void> {
        log.interact('Filling form on "%s" with %d fields', pageName, Object.keys(fields).length);
        // A dropdown value is web-only: refuse it before any field is filled,
        // so a device run never leaves a half-filled form behind.
        if (Object.values(fields).some(value => typeof value !== 'string')) this.requireWeb('selectDropdown');
        for (const [elementName, value] of Object.entries(fields)) {
            if (typeof value === 'string') {
                await this.fill(elementName, pageName, value);
            } else {
                await this.selectDropdown(elementName, pageName, value);
            }
        }
    }

    /**
     * Waits until there are no in-flight network requests for at least 500ms.
     * @param options - Optional `{ timeout, optional }`. `timeout` bounds the
     *   wait; `optional: true` resolves quietly on timeout instead of throwing
     *   (best-effort settling). With no options, behaviour is unchanged.
     */
    async waitForNetworkIdle(options?: WaitForNetworkIdleOptions): Promise<void> {
        this.requireWeb('waitForNetworkIdle');
        log.wait('Waiting for network idle');
        await this.navigate.waitForNetworkIdle(options);
    }

    /**
     * Waits for the page to reach the given lifecycle `state`. The general
     * lifecycle-wait companion to {@link waitForNetworkIdle} (which is fixed to
     * `'networkidle'`): exposes `'load'` and `'domcontentloaded'` too. Use for a
     * standalone wait **after an action** that does not navigate — e.g. waiting
     * for `'domcontentloaded'` once a client-side view swap finishes.
     * @param state - `'load'`, `'domcontentloaded'`, or `'networkidle'`.
     * @param options - Optional `{ timeout }` bounding the wait.
     */
    async waitForLoadState(state: LoadState, options?: { timeout?: number }): Promise<void> {
        this.requireWeb('waitForLoadState');
        log.wait('Waiting for load state "%s"', state);
        await this.navigate.waitForLoadState(state, options);
    }

    /**
     * Deliberate pause for `ms` milliseconds. Named `pace` — NOT `wait` — to
     * signal intentional timing control (settling a debounce, spacing
     * rapid-fire actions), never a substitute for a wait-for-state. Whenever you
     * are actually waiting for the app to reach a condition, prefer
     * {@link waitForState}, {@link waitForUrl}, or a web-first assertion.
     * @param ms - Pause duration in milliseconds (non-negative).
     */
    async pace(ms: number): Promise<void> {
        // Enforce the contract before logging so a rejected duration never
        // produces a misleading `Pacing for NaNms` line ahead of the throw
        // (same rationale as pressKeys). Utils.pace re-validates for direct callers.
        if (!Number.isFinite(ms) || ms < 0) {
            throw new Error(`pace(ms) requires a non-negative, finite duration, got ${ms}`);
        }
        log.wait('Pacing for %dms', ms);
        await this.utils.pace(ms);
    }

    /**
     * Runs `action` `times` times in sequence, passing the zero-based index, and
     * returns each result in order. With `intervalMs`, paces BETWEEN iterations
     * (never before the first or after the last). The intent-revealing form of a
     * hand-rolled "do X rapidly N times" loop — repeated swatch clicks,
     * double-submit probes, hammering a flaky toggle.
     *
     * @example
     * ```ts
     * await steps.repeat(i => steps.on('swatch', 'PDP').nth(i).click(), 3, { intervalMs: 120 });
     * ```
     * @param action - Callback run per iteration; receives the zero-based index.
     * @param times - Number of iterations (non-negative integer).
     * @param options - Optional `{ intervalMs }` pacing between iterations.
     * @returns The array of every iteration's resolved result, in order.
     */
    async repeat<T>(
        action: (index: number) => Promise<T> | T,
        times: number,
        options?: { intervalMs?: number },
    ): Promise<T[]> {
        // Validate before logging (see pace); `!== undefined` so an intentional
        // `intervalMs: 0` still shows in the log line.
        if (!Number.isInteger(times) || times < 0) {
            throw new Error(`repeat(fn, times) requires a non-negative integer count, got ${times}`);
        }
        log.wait('Repeating action %d time(s)%s', times, options?.intervalMs !== undefined ? ` (every ${options.intervalMs}ms)` : '');
        return await this.utils.repeat(action, times, options);
    }

    /**
     * Executes an action and waits for a matching network response to complete.
     * @param urlPattern - A string substring or RegExp to match against the response URL.
     * @param action - An async function that triggers the network request.
     * @returns The captured Playwright Response object.
     */
    async waitForResponse(urlPattern: string | RegExp, action: () => Promise<void>): Promise<Response> {
        this.requireWeb('waitForResponse');
        log.wait('Waiting for response matching "%s"', urlPattern);
        return await this.navigate.waitForResponse(urlPattern, action);
    }

    /**
     * Asserts that **no** network request matching `urlPattern` fires while
     * `action` runs (and for an observation window afterwards). Negative
     * companion to {@link waitForResponse}.
     *
     * Use to prove a client-side block — HTML5 `required`, native `type=email`
     * validation, custom JS guards — short-circuits before any XHR is issued.
     * URL-unchanged and cookie-unset surrogates prove the outcome; this
     * asserts the mechanism.
     *
     * Matching delegates to Playwright's own URL matcher (via `page.route`),
     * so strings are interpreted as **glob patterns** — same as
     * {@link waitForResponse}, not naive substrings. Reach for a RegExp when
     * you want a contains-style match.
     *
     * If `action` throws, the route handler is removed and the action's error
     * is propagated; the observation window is skipped and any matches
     * captured before the throw are discarded.
     *
     * **Secret-leak surface**: on failure, the offender URL is embedded
     * verbatim in the thrown error — which flows into runner output, reporter
     * artifacts, and Playwright traces (often uploaded as CI artifacts). If
     * your URLs carry secrets in query parameters, pass `{ redactQuery: true }`.
     *
     * @param urlPattern - Playwright glob string or RegExp matched against the request URL.
     * @param action - The action whose absence-of-request is being asserted.
     * @param options - `timeout` is the observation window after `action`
     *   resolves (default 1000ms). `methods` restricts to specific HTTP
     *   methods (e.g. `['POST']`) so a permitted GET preflight doesn't trip
     *   the assertion. `redactQuery` scrubs query strings from the failure
     *   message when offender URLs may carry secrets.
     *
     * @example
     * ```ts
     * // HTML5 required blocks submission — no XHR fires.
     * await steps.expectNoRequest(/\/api\/auth\/signup/, async () => {
     *   await steps.click('submitButton', 'SignupPage');
     * });
     *
     * // Restrict to POST so a permitted GET preflight doesn't trip.
     * await steps.expectNoRequest('**\/api/users', async () => {
     *   await steps.click('saveButton', 'ProfilePage');
     * }, { methods: ['POST'], timeout: 500 });
     *
     * // Scrub query strings from the failure message when URLs may
     * // carry tokens or API keys.
     * await steps.expectNoRequest('**\/api/signed', async () => {
     *   await steps.click('downloadButton', 'ReportsPage');
     * }, { redactQuery: true });
     * ```
     */
    async expectNoRequest(
        urlPattern: string | RegExp,
        action: () => Promise<void>,
        options?: ExpectNoRequestOptions,
    ): Promise<void> {
        this.requireWeb('expectNoRequest');
        log.verify('Expecting no request matching "%s" during action (window %dms)', urlPattern, options?.timeout ?? 1000);
        await this.navigate.expectNoRequest(urlPattern, action, options);
    }

    /**
     * Retries an action until a verification passes, or until the maximum number of
     * attempts is reached.
     * @param action - An async function performing the interaction.
     * @param verification - An async function performing the assertion. Must throw on failure.
     * @param maxRetries - Maximum number of retry attempts. Defaults to `3`.
     * @param delayMs - Milliseconds to wait between retry attempts. Defaults to `1000`.
     */
    async retryUntil(
        action: () => Promise<void>,
        verification: () => Promise<void>,
        maxRetries: number = 3,
        delayMs: number = 1000
    ): Promise<void> {
        log.interact('Retrying action up to %d times (delay: %dms)', maxRetries, delayMs);
        let lastError: Error | undefined;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            await action();
            try {
                await verification();
                return;
            } catch (e) {
                lastError = e as Error;
                if (attempt < maxRetries) {
                    // Web keeps the page's own timer; other families have no page.
                    if (this.page) await this.page.waitForTimeout(delayMs);
                    else await this.utils.pace(delayMs);
                }
            }
        }

        throw lastError;
    }

    // ==========================================
    // SCREENSHOT
    // ==========================================

    /**
     * Captures a screenshot of the full page or a specific element.
     * @param elementNameOrOptions - Either an element name string or `ScreenshotOptions`.
     * @param pageName - The page name (required when first arg is an element name).
     * @param options - Optional screenshot configuration.
     * @returns The screenshot image as a Buffer.
     */
    async screenshot(elementNameOrOptions?: string | ScreenshotOptions, pageName?: string, options?: ScreenshotOptions): Promise<Buffer> {
        if (typeof elementNameOrOptions === 'string' && pageName) {
            log.extract('Taking screenshot of "%s" in "%s"', elementNameOrOptions, pageName);
            const element = await this.getElement(elementNameOrOptions, pageName);
            return await this.extract.screenshot(element, options);
        }

        const opts = typeof elementNameOrOptions === 'object' ? elementNameOrOptions : options;
        log.extract('Taking page screenshot');
        return await this.extract.screenshot(undefined, opts);
    }

    // ==========================================
    // VISUAL REGRESSION
    // ==========================================

    /**
     * Asserts the current page (or a named element) matches its stored
     * baseline screenshot. Dynamic regions — clocks, generated ids, live
     * counters, "updated N minutes ago" badges, avatars — can be masked
     * by name so the pixel diff stays stable across runs.
     *
     * Two call shapes:
     *
     *   // page-level
     *   await steps.verifyVisualMatch('dashboard.png', {
     *     mask: [
     *       { elementName: 'currentTime',   pageName: 'dashboard' },
     *       { elementName: 'transactionId', pageName: 'dashboard' },
     *     ],
     *   });
     *
     *   // element-level (scope = the named element)
     *   await steps.verifyVisualMatch('header.png', {
     *     elementName: 'header',
     *     pageName:    'dashboard',
     *     mask: [{ elementName: 'liveCounter', pageName: 'dashboard' }],
     *   });
     *
     * Mask entries may also use a raw selector when the masked region
     * isn't worth a ElementRepository entry:
     *
     *   mask: [{ selector: '[data-testid="current-time"]' }]
     *
     * Behaviour notes (inherited from Playwright's `toHaveScreenshot`):
     *   • CSS animations are disabled during the snapshot — no need to
     *     freeze them manually.
     *   • The first run writes the baseline; subsequent runs diff.
     *   • Masked regions are painted with a solid colour (pink by
     *     default) BEFORE the pixel diff, so dynamic content there
     *     doesn't fail the comparison.
     *
     * @param snapshotName  — baseline file name (e.g. `dashboard.png`).
     *                        Playwright derives OS/browser sub-paths.
     * @param options       — see {@link VisualMatchOptions}; the
     *                        `elementName`/`pageName` pair below is the
     *                        step-level extension over the lower-level
     *                        Verifications shape (which only knows
     *                        page vs element via its argument).
     */
    async verifyVisualMatch(
        snapshotName: string,
        options?: VisualMatchOptions & { elementName?: string; pageName?: string },
    ): Promise<void> {
        const page = this.webPage('verifyVisualMatch');
        // 1. Pick the assertion target — element vs page.
        const target =
            options?.elementName && options?.pageName
                ? await this.getElement(options.elementName, options.pageName)
                : page;

        // 2. Resolve mask targets to Playwright Locators via the
        //    ElementRepository fixture (for elementName entries) or
        //    page.locator (for selector entries).
        const maskLocators = options?.mask
            ? await this.resolveVisualMaskLocators(options.mask)
            : [];

        // 3. Hand off to the assertion layer.
        if (options?.elementName && options?.pageName) {
            log.verify('Visual-match "%s" of "%s" in "%s" (mask=%d)',
                snapshotName, options.elementName, options.pageName, maskLocators.length);
        } else {
            log.verify('Visual-match "%s" of full page (mask=%d)', snapshotName, maskLocators.length);
        }

        await this.verify.visuallyMatches(target, snapshotName, {
            mask: maskLocators,
            maskColor: options?.maskColor,
            fullPage: options?.fullPage,
            maxDiffPixelRatio: options?.maxDiffPixelRatio,
            maxDiffPixels: options?.maxDiffPixels,
            timeout: options?.timeout,
            errorMessage: options?.errorMessage,
        });
    }

    /**
     * Resolve {@link VisualMaskTarget} entries to Playwright Locators.
     * `{ elementName, pageName }` entries are looked up through the
     * ElementRepository (the canonical, page-aware path); `{ selector }`
     * entries are passed straight to `page.locator`.
     */
    private async resolveVisualMaskLocators(mask: VisualMaskTarget[]): Promise<Locator[]> {
        const page = this.webPage('verifyVisualMatch');
        const locators: Locator[] = [];
        for (const m of mask) {
            if ('selector' in m) {
                locators.push(page.locator(m.selector));
                continue;
            }
            const el = await this.getElement(m.elementName, m.pageName);
            requireWebElement('Steps.verifyVisualMatch', el);
            locators.push(el.locator);
        }
        return locators;
    }

    // ==========================================
    // EMAIL STEPS
    // ==========================================

    /**
     * Sends an email using the configured SMTP credentials.
     * @param options - The email configuration.
     */
    async sendEmail(options: EmailSendOptions): Promise<void> {
        if (!this.email) {
            throw new Error('Email client is not configured. Pass emailCredentials to baseFixture() options when setting up your test fixture.');
        }

        log.email('Sending email to "%s" with subject "%s"', options.to, options.subject);
        await this.email.send(options);
    }

    /**
     * Polls the inbox and returns the latest email matching the provided filters.
     * @param options - The receive options, including mandatory filters.
     * @returns The matched email.
     */
    async receiveEmail(options: EmailReceiveOptions): Promise<ReceivedEmail> {
        if (!this.email) {
            throw new Error('Email client is not configured. Pass emailCredentials to baseFixture() options when setting up your test fixture.');
        }

        log.email('Receiving email with %d filter(s)', options.filters.length);
        return await this.email.receive(options);
    }

    /**
     * Polls the inbox and returns all emails matching the provided filters.
     * @param options - The receive options, including mandatory filters.
     * @returns An array of matched emails.
     */
    async receiveAllEmails(options: EmailReceiveOptions): Promise<ReceivedEmail[]> {
        if (!this.email) {
            throw new Error('Email client is not configured. Pass emailCredentials to baseFixture() options when setting up your test fixture.');
        }

        log.email('Receiving all matching emails with %d filter(s)', options.filters.length);
        return await this.email.receiveAll(options);
    }

    /**
     * Deletes emails from the inbox.
     * @param options - Optional receive options containing filters to target specific emails.
     */
    async cleanEmails(options?: EmailReceiveOptions): Promise<number> {
        if (!this.email) {
            throw new Error('Email client is not configured. Pass emailCredentials to baseFixture() options when setting up your test fixture.');
        }

        const filterCount = options?.filters?.length ?? 0;
        if (filterCount > 0) {
            log.email('Cleaning specific emails matching %d filter(s)', filterCount);
        } else {
            log.email('Cleaning ALL emails from the inbox');
        }
        return await this.email.clean(options);
    }

    /**
     * Marks emails in the mailbox with a specific action.
     * @param action - The marking action to apply.
     * @param options - Optional options to target specific emails with filters.
     * @returns The number of emails successfully marked.
     */
    async markEmail(
        action: EmailMarkAction | string[],
        options?: { filters?: EmailFilter[]; folder?: string; archiveFolder?: string }
    ): Promise<number> {
        if (!this.email) {
            throw new Error('Email client is not configured. Pass emailCredentials to baseFixture() options when setting up your test fixture.');
        }

        const markOptions: EmailMarkOptions = {
            action,
            filters: options?.filters,
            folder: options?.folder,
            archiveFolder: options?.archiveFolder,
        };

        log.email('Marking emails with action "%s"', Array.isArray(action) ? action.join(',') : action);
        const result = await this.email.mark(markOptions);
        log.email('Successfully marked %d email(s)', result);
        return result;
    }

    // ==========================================
    // API INTERACTION STEPS
    // ==========================================

    /**
     * Resolves the named `WasapiClient` from the internal registry. Defaults to
     * the `'default'` client (configured via `apiBaseUrl`). Named providers come
     * from `apiProviders` on the fixture options.
     */
    private getApiClient(name?: string): WasapiClient {
        const clientName = name ?? 'default';
        const client = this.apiClients.get(clientName);
        if (!client) {
            if (clientName === 'default') {
                throw new Error('API client is not configured. Pass apiBaseUrl to baseFixture() options when setting up your test fixture.');
            }
            throw new Error(`API provider "${clientName}" is not configured. Pass it in apiProviders to baseFixture() options. Available: ${[...this.apiClients.keys()].join(', ')}`);
        }
        return client;
    }

    /**
     * Issues an HTTP GET against the default API client, or the named provider
     * when the first argument matches a key in `apiProviders`.
     *
     * `actor` labels the call in the API transcript (who made it, e.g. `'Employee'`); it is never sent.
     *
     * @example
     * ```ts
     * const res = await steps.apiGet<User>('/users/42');
     * const res = await steps.apiGet<User[]>('billing', '/users', { query: { active: 'true' } });
     * const res = await steps.apiGet<Payslip[]>('/payslips', { headers: { Authorization: `Bearer ${token}` }, actor: 'Employee' });
     * ```
     */
    async apiGet<T>(pathOrProvider: string, pathOrOptions?: string | ApiCallOptions, maybeOptions?: ApiCallOptions): Promise<ApiResponse<T>> {
        const { client, path, options } = this.resolveApiArgs(pathOrProvider, pathOrOptions, maybeOptions);
        log.api('GET %s', path);
        const res = await this.apiTranscript.actingAs(options?.actor, () => client.execute<T>({
            method: 'GET',
            path,
            queryParams: options?.query,
            headers: options?.headers,
        }));
        return res;
    }

    /**
     * Issues an HTTP POST with an optional JSON body against the default API
     * client, or the named provider when the first argument matches a key in
     * `apiProviders`. `actor` labels the call in the API transcript; it is never sent.
     */
    async apiPost<T>(pathOrProvider: string, bodyOrPath?: unknown, optionsOrBody?: unknown, maybeOptions?: ApiCallOptions & { pathParams?: Record<string, string> }): Promise<ApiResponse<T>> {
        const { client, path, body, options } = this.resolveApiArgsWithBody(pathOrProvider, bodyOrPath, optionsOrBody, maybeOptions);
        log.api('POST %s', path);
        const res = await this.apiTranscript.actingAs(options?.actor, () => client.execute<T>({
            method: 'POST',
            path,
            body,
            pathParams: options?.pathParams,
            queryParams: options?.query,
            headers: options?.headers,
        }));
        return res;
    }

    /**
     * Issues an HTTP PUT with an optional JSON body against the default API
     * client, or the named provider when the first argument matches a key in
     * `apiProviders`. `actor` labels the call in the API transcript; it is never sent.
     */
    async apiPut<T>(pathOrProvider: string, bodyOrPath?: unknown, optionsOrBody?: unknown, maybeOptions?: { pathParams?: Record<string, string>; headers?: Record<string, string>; actor?: string }): Promise<ApiResponse<T>> {
        const { client, path, body, options } = this.resolveApiArgsWithBody(pathOrProvider, bodyOrPath, optionsOrBody, maybeOptions);
        log.api('PUT %s', path);
        const res = await this.apiTranscript.actingAs(options?.actor, () => client.execute<T>({
            method: 'PUT',
            path,
            body,
            pathParams: options?.pathParams,
            headers: options?.headers,
        }));
        return res;
    }

    /**
     * Issues an HTTP DELETE against the default API client, or the named
     * provider when the first argument matches a key in `apiProviders`.
     * `actor` labels the call in the API transcript; it is never sent.
     */
    async apiDelete<T>(pathOrProvider: string, pathOrOptions?: string | { pathParams?: Record<string, string>; headers?: Record<string, string>; actor?: string }, maybeOptions?: { pathParams?: Record<string, string>; headers?: Record<string, string>; actor?: string }): Promise<ApiResponse<T>> {
        const { client, path, options } = this.resolveApiArgs(pathOrProvider, pathOrOptions, maybeOptions);
        log.api('DELETE %s', path);
        const res = await this.apiTranscript.actingAs(options?.actor, () => client.execute<T>({
            method: 'DELETE',
            path,
            pathParams: options?.pathParams,
            headers: options?.headers,
        }));
        return res;
    }

    /**
     * Issues an HTTP PATCH with an optional JSON body against the default API
     * client, or the named provider when the first argument matches a key in
     * `apiProviders`. `actor` labels the call in the API transcript; it is never sent.
     */
    async apiPatch<T>(pathOrProvider: string, bodyOrPath?: unknown, optionsOrBody?: unknown, maybeOptions?: { pathParams?: Record<string, string>; headers?: Record<string, string>; actor?: string }): Promise<ApiResponse<T>> {
        const { client, path, body, options } = this.resolveApiArgsWithBody(pathOrProvider, bodyOrPath, optionsOrBody, maybeOptions);
        log.api('PATCH %s', path);
        const res = await this.apiTranscript.actingAs(options?.actor, () => client.execute<T>({
            method: 'PATCH',
            path,
            body,
            pathParams: options?.pathParams,
            headers: options?.headers,
        }));
        return res;
    }

    /**
     * Issues an HTTP HEAD and returns the response headers as a flat record.
     */
    async apiHead(pathOrProvider: string, maybePath?: string): Promise<Record<string, string>> {
        let client: WasapiClient;
        let path: string;
        if (maybePath !== undefined) {
            client = this.getApiClient(pathOrProvider);
            path = maybePath;
        } else {
            client = this.getApiClient();
            path = pathOrProvider;
        }
        log.api('HEAD %s', path);
        const response = await client.execute<unknown>({ method: 'HEAD', path });
        return response.headers;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private resolveApiArgs(pathOrProvider: string, pathOrOptions?: any, maybeOptions?: any): { client: WasapiClient; path: string; options?: any } {
        if (typeof pathOrOptions === 'string') {
            return { client: this.getApiClient(pathOrProvider), path: pathOrOptions, options: maybeOptions };
        }
        return { client: this.getApiClient(), path: pathOrProvider, options: pathOrOptions };
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private resolveApiArgsWithBody(pathOrProvider: string, bodyOrPath?: any, optionsOrBody?: any, maybeOptions?: any): { client: WasapiClient; path: string; body?: unknown; options?: any } {
        if (typeof bodyOrPath === 'string') {
            return { client: this.getApiClient(pathOrProvider), path: bodyOrPath, body: optionsOrBody, options: maybeOptions };
        }
        return { client: this.getApiClient(), path: pathOrProvider, body: bodyOrPath, options: optionsOrBody };
    }

    /**
     * Asserts that an `ApiResponse` returned the expected HTTP status code.
     * Throws with the response body (redacted, capped at 2 KB) on failure.
     * The check is recorded on the call in the API transcript, passed or failed.
     */
    async verifyApiStatus(response: ApiResponse<unknown>, expectedStatus: number): Promise<void> {
        log.verify('Verifying API response status is %d (actual: %d)', expectedStatus, response.status);
        const pass = response.status === expectedStatus;
        const message = pass ? undefined : `Expected API status ${expectedStatus} but got ${response.status}. Body: ${redactedBody(response.rawBody)}`;
        this.apiTranscript.addCheck(response, { kind: 'status', path: 'status', expected: expectedStatus, actual: response.status, pass, ...(message ? { message } : {}) });
        if (message) throw new Error(message);
    }

    /**
     * Asserts that an `ApiResponse` contains the given header (case-insensitive),
     * and optionally matches the expected value exactly. Secret headers
     * (authorization, cookies, tokens) are masked in the failure message.
     * The check is recorded on the call in the API transcript, passed or failed.
     */
    async verifyApiHeader(response: ApiResponse<unknown>, headerName: string, expectedValue?: string): Promise<void> {
        const lowerName = headerName.toLowerCase();
        const actual = Object.entries(response.headers).find(([k]) => k.toLowerCase() === lowerName);
        const r = new Redactor();
        const shown = (v: string) => (isSecretHeader(headerName) ? r.secret(v) : r.text(v));

        if (!actual) {
            const message = `Expected API response to contain header "${headerName}" but it was not found. Headers: ${capText(JSON.stringify(r.headers(response.headers)))}`;
            this.apiTranscript.addCheck(response, { kind: 'header', path: headerName, expected: expectedValue ?? null, actual: null, pass: false, message });
            throw new Error(message);
        }

        log.verify('Verifying API header "%s" is present (value: "%s")', headerName, shown(actual[1]));

        const pass = expectedValue === undefined || actual[1] === expectedValue;
        const message = pass ? undefined : `Expected header "${headerName}" to be "${capText(shown(expectedValue!))}" but got "${capText(shown(actual[1]))}"`;
        this.apiTranscript.addCheck(response, { kind: 'header', path: headerName, expected: expectedValue ?? null, actual: actual[1], pass, ...(message ? { message } : {}) });
        if (message) throw new Error(message);
    }

    /**
     * Asserts one field of an `ApiResponse` body with deep equality. `path` is dot notation over the
     * response body; numeric segments index arrays, and `*` means every element must match
     * (`items.*.employeeId`). On failure the message names the first offending concrete path
     * (`items.1.employeeId`), with values redacted and capped at 2 KB.
     *
     * Prefer it to a raw `expect(res.body.x)`: the check is recorded on the call in the API transcript,
     * so the flow view shows what each call proved.
     *
     * @example
     * ```ts
     * await steps.verifyApiField(res, 'error.code', 'forbidden');
     * await steps.verifyApiField(res, 'items.*.employeeId', 3307);
     * ```
     */
    async verifyApiField(response: ApiResponse<unknown>, path: string, expected: unknown): Promise<void> {
        log.verify('Verifying API field "%s"', path);
        const result = evaluateField(responseBody(response), path, expected);
        let message: string | undefined;
        if (!result.pass) {
            const r = new Redactor();
            const secret = path.split('.').some(seg => seg !== '*' && !/^\d+$/.test(seg) && isSecretKey(seg));
            const show = (v: unknown) => capText(JSON.stringify(r.value(v === undefined ? null : v, secret)) ?? 'undefined');
            const where = result.failAt ? ` (first failing element: ${result.failAt})` : '';
            message = `Expected API field "${path}" to equal ${show(expected)} but got ${show(result.actual)}${where}${result.message ? `: ${result.message}` : ''}`;
        }
        this.apiTranscript.addCheck(response, {
            kind: 'field',
            path,
            expected,
            actual: result.actual,
            pass: result.pass,
            ...(result.failAt ? { failAt: result.failAt } : {}),
            ...(result.message || message ? { message: message ?? result.message } : {}),
        });
        if (message) throw new Error(message);
    }

    /**
     * Resolves the named `SqlClient` from the internal registry. Defaults to the
     * `'default'` client (configured via `dbUrl`). Named connections come from
     * `dbProviders` on the fixture options.
     */
    private getDbClient(name?: string): SqlClient {
        const clientName = name ?? 'default';
        const cached = this.dbClients.get(clientName);
        if (cached) return cached;

        const connectionString = this.dbConfigs.get(clientName);
        if (!connectionString) {
            if (clientName === 'default') {
                throw new Error('SQL client is not configured. Pass dbUrl to baseFixture() options when setting up your test fixture.');
            }
            throw new Error(`SQL provider "${clientName}" is not configured. Pass it in dbProviders to baseFixture() options. Available: ${[...this.dbConfigs.keys()].join(', ')}`);
        }

        // Built lazily on first use. element-interactions does not bundle SQL engine
        // drivers (pg/mysql2/better-sqlite3/mssql/oracledb) — the agent/project must
        // install the one for the engine it targets. Surface that as an actionable
        // error at the first DB step rather than an opaque MODULE_NOT_FOUND.
        let client: SqlClient;
        try {
            client = new SqlClient({ connectionString, connectTimeoutMs: this.dbConnectTimeoutMs });
        } catch (err) {
            if (err instanceof UnsupportedEngineException) {
                throw new UnsupportedEngineException(
                    `SQL steps need a database driver that is not installed. ${err.message} ` +
                    `element-interactions does not bundle SQL drivers — install the one for your engine and re-run.`
                );
            }
            throw err;
        }
        this.dbClients.set(clientName, client);
        return client;
    }

    /**
     * Splits `(sqlOrProvider, sql?, params?)` into a resolved client + sql + params.
     * If the second arg is a string, the first is treated as a provider name.
     */
    private resolveSqlArgs(sqlOrProvider: string, sql?: string | unknown[], params?: unknown[]): { client: SqlClient; sql: string; params: unknown[] } {
        if (typeof sql === 'string') {
            return { client: this.getDbClient(sqlOrProvider), sql, params: params ?? [] };
        }
        return { client: this.getDbClient(), sql: sqlOrProvider, params: (sql as unknown[]) ?? [] };
    }

    /**
     * Runs a parametrised read query (SELECT) against the default SQL client, or
     * the named provider when the first argument matches a key in `dbProviders`.
     *
     * @example
     * ```ts
     * const res = await steps.sqlQuery<{ title: string }>('SELECT title FROM books WHERE genre = $1', ['Fiction']);
     * const res = await steps.sqlQuery('analytics', 'SELECT count(*) FROM orders');
     * ```
     */
    async sqlQuery<T = Record<string, unknown>>(sqlOrProvider: string, sql?: string | unknown[], params?: unknown[]): Promise<SqlResult<T>> {
        const resolved = this.resolveSqlArgs(sqlOrProvider, sql, params);
        log.sql('QUERY %s %o', resolved.sql, resolved.params);
        return await resolved.client.query<T>(resolved.sql, resolved.params);
    }

    /**
     * Runs a parametrised write statement (INSERT/UPDATE/DELETE) and returns the
     * affected `rowCount`. Same provider-overload as {@link sqlQuery}.
     */
    async sqlExecute(sqlOrProvider: string, sql?: string | unknown[], params?: unknown[]): Promise<SqlResult> {
        const resolved = this.resolveSqlArgs(sqlOrProvider, sql, params);
        log.sql('EXECUTE %s %o', resolved.sql, resolved.params);
        return await resolved.client.execute(resolved.sql, resolved.params);
    }

    /**
     * Runs `fn` inside a transaction (BEGIN/COMMIT, auto-ROLLBACK on throw).
     * Pass a provider name as the first argument to target a named connection:
     * `steps.sqlTransaction('analytics', async (tx) => { ... })`.
     */
    async sqlTransaction<R>(fnOrProvider: string | ((tx: import('@civitas-cerebrum/sql-client').SqlTransaction) => Promise<R>), fn?: (tx: import('@civitas-cerebrum/sql-client').SqlTransaction) => Promise<R>): Promise<R> {
        if (typeof fnOrProvider === 'string') {
            log.sql('TRANSACTION (provider=%s)', fnOrProvider);
            return await this.getDbClient(fnOrProvider).transaction(fn!);
        }
        log.sql('TRANSACTION (default)');
        return await this.getDbClient().transaction(fnOrProvider);
    }

    /**
     * Connectivity probe against the default (or named) SQL client — runs the
     * engine-correct `SELECT 1` and throws if the database is unreachable. Use in
     * a Playwright `globalSetup` so a misconfigured `dbUrl` fails the run up front
     * with a clear error instead of a hung first query.
     */
    async sqlPing(provider?: string): Promise<void> {
        log.sql('PING (provider=%s)', provider ?? 'default');
        await this.getDbClient(provider).ping();
    }

    /**
     * Execute a multi-statement SQL script (schema/seed file) against the default
     * or named client. The script is split with the engine's rules (Oracle `/`,
     * SQL Server `GO`, comment/quote aware) and each statement runs in order.
     * Provider-overloaded like {@link sqlQuery}:
     * `steps.sqlScript(readFileSync('seed.sql','utf8'))` or
     * `steps.sqlScript('analytics', schemaSql)`.
     */
    async sqlScript(sqlTextOrProvider: string, maybeSqlText?: string): Promise<void> {
        const usingProvider = typeof maybeSqlText === 'string';
        const client = usingProvider ? this.getDbClient(sqlTextOrProvider) : this.getDbClient();
        const sqlText = usingProvider ? maybeSqlText : sqlTextOrProvider;
        log.sql('SCRIPT (provider=%s, %d chars)', usingProvider ? sqlTextOrProvider : 'default', sqlText.length);
        await client.runScript(sqlText);
    }

    /** Begin a fluent SELECT builder pre-bound to the default (or named) client. */
    sqlSelect(table: string, provider?: string): QueryBuilder & { run<T = Record<string, unknown>>(): Promise<SqlResult<T>> } {
        return this.bindBuilder(QueryBuilder.select(table), provider);
    }
    /** Begin a fluent INSERT builder. Call `.values({...}).run()`. */
    sqlInsert(table: string, provider?: string): QueryBuilder & { run<T = Record<string, unknown>>(): Promise<SqlResult<T>> } {
        return this.bindBuilder(QueryBuilder.insert(table), provider);
    }
    /** Begin a fluent UPDATE builder. Call `.set({...}).where(...).run()`. */
    sqlUpdate(table: string, provider?: string): QueryBuilder & { run<T = Record<string, unknown>>(): Promise<SqlResult<T>> } {
        return this.bindBuilder(QueryBuilder.update(table), provider);
    }
    /** Begin a fluent DELETE builder. Call `.where(...).run()`. */
    sqlDelete(table: string, provider?: string): QueryBuilder & { run<T = Record<string, unknown>>(): Promise<SqlResult<T>> } {
        return this.bindBuilder(QueryBuilder.delete(table), provider);
    }

    /**
     * Rebinds a builder's `.run()` so the test author needs no client argument:
     * `.run()` dispatches through the resolved SqlClient.
     */
    private bindBuilder(builder: QueryBuilder, provider?: string): QueryBuilder & { run<T = Record<string, unknown>>(): Promise<SqlResult<T>> } {
        const client = this.getDbClient(provider);
        const bound = builder as QueryBuilder & { run<T = Record<string, unknown>>(): Promise<SqlResult<T>> };
        bound.run = (<T = Record<string, unknown>>() => {
            const { text, values } = builder.toSql(client.dialect);
            log.sql('BUILD %s %o', text, values);
            // QueryBuilder only emits plain SELECT/INSERT/UPDATE/DELETE; a leading SELECT → read path.
            // If the builder ever gains CTEs (WITH ... SELECT) or RETURNING, revisit this dispatch.
            return /^\s*select/i.test(text) ? client.query<T>(text, values) : (client.execute(text, values) as Promise<SqlResult<T>>);
        }) as QueryBuilder['run'] & (<T>() => Promise<SqlResult<T>>);
        return bound;
    }

    /** Closes all open SQL connection pools. Called by the fixture in teardown. Safe to call more than once. */
    async closeDbConnections(): Promise<void> {
        const clients = [...this.dbClients.values()];
        this.dbClients.clear();
        for (const client of clients) {
            await client.end();
        }
    }

    /** Asserts the result row count equals `expected`, or falls within `{min,max}`. */
    async verifySqlRowCount(result: SqlResult<unknown>, expected: number | { min?: number; max?: number }): Promise<void> {
        const actual = result.rowCount;
        if (typeof expected === 'number') {
            log.sql('verify rowCount === %d (actual %d)', expected, actual);
            if (actual !== expected) throw new Error(`Expected SQL row count ${expected} but got ${actual}.`);
            return;
        }
        if (expected.min !== undefined && actual < expected.min) throw new Error(`Expected SQL row count >= ${expected.min} but got ${actual}.`);
        if (expected.max !== undefined && actual > expected.max) throw new Error(`Expected SQL row count <= ${expected.max} but got ${actual}.`);
    }

    /** Asserts a single cell at `rowIndex`/`column` equals `expected` (loose `==` after String()). */
    async verifySqlValue(result: SqlResult<Record<string, unknown>>, rowIndex: number, column: string, expected: unknown): Promise<void> {
        const row = result.rows[rowIndex];
        if (!row) throw new Error(`Expected a row at index ${rowIndex} but the result has ${result.rows.length} row(s).`);
        const actual = row[column];
        log.sql('verify row[%d].%s === %o (actual %o)', rowIndex, column, expected, actual);
        if (String(actual) !== String(expected)) {
            throw new Error(`Expected row[${rowIndex}].${column} to be "${expected}" but got "${actual}".`);
        }
    }

    /** Asserts at least one row matches every column/value pair in `partialRow`. */
    async verifySqlContains(result: SqlResult<Record<string, unknown>>, partialRow: Record<string, unknown>): Promise<void> {
        const entries = Object.entries(partialRow);
        const found = result.rows.some((row) => entries.every(([k, v]) => String(row[k]) === String(v)));
        log.sql('verify contains %o (found=%s)', partialRow, found);
        if (!found) {
            throw new Error(`Expected a row matching ${JSON.stringify(partialRow)} but none of the ${result.rows.length} row(s) did.`);
        }
    }

    /** Asserts the ordered values of `column` across all rows equal `expected`. */
    async verifySqlColumn(result: SqlResult<Record<string, unknown>>, column: string, expected: unknown[]): Promise<void> {
        const actual = result.rows.map((r) => r[column]);
        log.sql('verify column %s order %o (actual %o)', column, expected, actual);
        if (actual.length !== expected.length || actual.some((v, i) => String(v) !== String(expected[i]))) {
            throw new Error(`Expected column "${column}" to be [${expected.join(', ')}] but got [${actual.join(', ')}].`);
        }
    }

    /** Asserts the result has zero rows. */
    async verifySqlEmpty(result: SqlResult<unknown>): Promise<void> {
        log.sql('verify empty (actual %d)', result.rowCount);
        if (result.rowCount !== 0 || result.rows.length !== 0) {
            throw new Error(`Expected an empty SQL result but got ${result.rowCount} row(s).`);
        }
    }

    /** Asserts the result has at least one row. */
    async verifySqlNotEmpty(result: SqlResult<unknown>): Promise<void> {
        log.sql('verify not empty (actual %d)', result.rowCount);
        if (result.rows.length === 0) {
            throw new Error('Expected a non-empty SQL result but got 0 rows.');
        }
    }
}
