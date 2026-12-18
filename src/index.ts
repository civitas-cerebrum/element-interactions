// Enums
export * from './enum/Options';

// Supporting Action Classes (Playwright family; the historical names are kept)
export { Navigation, Navigation as PlaywrightNavigation } from './playwright/PlaywrightNavigation';
export { Verifications, Verifications as PlaywrightVerifications } from './playwright/PlaywrightVerifications';
export { Interactions, Interactions as PlaywrightInteractions } from './playwright/PlaywrightInteractions';
export { Extractions, Extractions as PlaywrightExtractions } from './playwright/PlaywrightExtractions';
export { BrowserRequest } from './playwright/BrowserRequest';
export type { BrowserResponse, BrowserRequestOptions } from './playwright/BrowserRequest';
export { PlaywrightFactory } from './playwright/PlaywrightFactory';
export type { PlaywrightFactoryOptions } from './playwright/PlaywrightFactory';

// Platform interfaces: family interfaces, platform vocabulary, not-supported error
export type {
    IInteractions,
    IVerifications,
    VerifiableState,
    IExtractions,
    INavigation,
    IUtils,
    IGestures,
    Direction,
    ScreenSwipeOptions,
    ScrollStepOptions,
    IDevice,
    Orientation,
    PermissionState,
    DeviceVerifyOptions,
    HideKeyboardOptions,
    EntryTarget,
    IInteractionFactory,
} from './interfaces';
// (vocabulary and error are element-repository's own; re-exported so `instanceof` works across packages)
export type { Platform, DriverFamily } from '@civitas-cerebrum/element-repository';
export { PLATFORMS, isPlatformName, familyOf, PlatformNotSupportedError } from '@civitas-cerebrum/element-repository';
// The error `hideKeyboard` throws when the keyboard is still shown after every dismissal step
export { KeyboardStillShownError } from '@civitas-cerebrum/element-repository';

// Utilities
export { reformatDateString } from './utils/DateUtilities';
export { Utils } from './utils/ElementUtilities';

// Element Interactions Facade
export { ElementInteractions } from './playwright/ElementInteractions';

// Re-exports from @civitas-cerebrum/element-repository
export type { Element, ElementResolutionOptions, ElementActionOptions } from '@civitas-cerebrum/element-repository';
// Gesture direction and option types (element-repository's, used by the gesture steps and the fluent chain)
export type {
    SwipeDirection,
    SwipeOptions,
    ScrollIntoViewOptions,
    LongPressOptions,
    TapOffset,
    TapAtOptions,
    PinchOptions,
    ZoomOptions,
} from '@civitas-cerebrum/element-repository';
export { ElementType, WebElement, PlatformElement, ElementChain, isWeb, isPlatform, SelectionStrategy } from '@civitas-cerebrum/element-repository';

// Test Steps Facade
export { Steps } from './steps/CommonSteps';
export type { StepsOptions, ApiCallOptions, WhenItAppearsOptions } from './steps/CommonSteps';

// API transcript (achilles/api-transcript@1): recorder, redaction, and the teardown attach
export { ApiTranscriptRecorder, attachApiTranscript, transcriptEnabled, evaluateField, inferLinks, isDistinctive, isProtocolHeaderPath, PROTOCOL_HEADERS, API_TRANSCRIPT_SCHEMA } from './api/ApiTranscript';
export type { ApiTranscript, ApiTranscriptCall, ApiTranscriptTest, ApiCheck, ApiLink, RecordedExchange, FieldResult } from './api/ApiTranscript';
export { Redactor, maskValue, REDACTION_RULES } from './api/redact';
export { ElementAction } from './steps/ElementAction';
export type { ElementActionFamily } from './steps/platformGuard';

// Expect Matcher Tree
export {
    ExpectBuilder,
    TextMatcher,
    ValueMatcher,
    CountMatcher,
    BooleanMatcher,
    AttributeMatcher,
    AttributesMatcher,
    CssMatcher,
    HtmlMatcher,
} from './steps/ExpectMatchers';
export type { ElementSnapshot, ExpectContext } from './steps/ExpectMatchers';

// Appium family: the factory and its public types. The per-family classes and
// platform strategies stay internal; `Steps` reaches them through the factory.
// (WebdriverIO is imported only by the session provider, on first use.)
export { AppiumFactory, AppNotInForegroundError, MissingAppIdError } from './appium';
export type { AppiumFactoryOptions, AppiumDriver } from './appium';

// Timeouts of the polling device steps, catchable by type
export { PollTimeoutError, ProbeTimeoutError } from './utils/poll';

// Session layer (platform runs)
export type { ServerOptions, SessionStartContext, SessionProvider, SessionOptions } from './session';
export { AppiumSessionProvider } from './session';
export type {
    AppiumSessionProviderOptions,
    AppiumClientOptions,
    WebdriverioLogLevel,
    WebdriverioModule,
} from './session';

// Test Fixture
export { baseFixture, BaseFixtureOptions, forwardMutationInjection, readMutationInjection, resolvePlatform, MUTATION_RUN_VAR } from './fixture/BaseFixture';
export type { BaseFixtureTest, MutationInjection, MutationInjectionOptions, MutationInjectionHandle } from './fixture/BaseFixture';
export { PlatformInteractions } from './fixture/PlatformInteractions';

// Re-exports from @civitas-cerebrum/email-client
export { EmailClient } from '@civitas-cerebrum/email-client';
export type {
    EmailClientConfig,
    SmtpCredentials,
    ImapCredentials,
    EmailFilter,
    EmailSendOptions,
    EmailReceiveOptions,
    ReceivedEmail,
    EmailMarkOptions,
} from '@civitas-cerebrum/email-client';
export { EmailFilterType, EmailMarkAction } from '@civitas-cerebrum/email-client';

// Re-exports from @civitas-cerebrum/wasapi
export { WasapiClient, ApiCall, ApiResponse, ResponsePair, FailedCallException, WasapiException, HttpMethod } from '@civitas-cerebrum/wasapi';
export type { RequestConfig, ClientConfig, CallOptions } from '@civitas-cerebrum/wasapi';
export { GET, POST, PUT, DELETE, PATCH, HTTP } from '@civitas-cerebrum/wasapi';

// Re-exports from @civitas-cerebrum/sql-client
export { SqlClient, QueryBuilder, PostgresDialect, SqlException, QueryFailedException } from '@civitas-cerebrum/sql-client';
export type { SqlResult, SqlField, SqlClientConfig, SqlTransaction, Dialect, RunnableClient } from '@civitas-cerebrum/sql-client';
