import type { Element, Platform } from '@civitas-cerebrum/element-repository';
import type { IInteractions } from '../interfaces/IInteractions';
import type {
    ActionTimeoutOptions,
    ClickOptions,
    DragAndDropOptions,
    DropdownSelectOptions,
    ListedElementMatch,
    TextMatcher,
} from '../enum/Options';
import type { AppiumDriver } from './platform/PlatformStrategy';
import { Utils } from '../utils/ElementUtilities';
import { touchDrag } from './touch';
import { stopIfAborted } from '../utils/poll';
import { devicePoll } from './devicePoll';
import { webOnly } from './unsupported';
import { ELEMENT_NO_ANSWER_HINT } from './entry';
import { readVisible } from '../utils/visibility';
import { withProbeSignal } from './ReResolvingElement';

/** Finger travel time of an offset drag, in ms. */
const DRAG_DURATION_MS = 600;

/** A string matcher is a substring; an object matcher is a regular expression. */
function textMatches(actual: string, matcher: TextMatcher, caseInsensitive = false): boolean {
    if (typeof matcher === 'string') {
        return caseInsensitive ? actual.toLowerCase().includes(matcher.toLowerCase()) : actual.includes(matcher);
    }
    return new RegExp(matcher.regex, matcher.flags).test(actual);
}

/** Whitespace runs collapsed to one space, ends trimmed (Playwright's text normalisation). */
function normaliseWhitespace(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

/**
 * The text rule of a listed-element match, exactly the web family's
 * `filter({ hasText })`: a string matcher is a substring of the item's text,
 * ignoring case, with whitespace normalised on both sides; a regex matcher is
 * tested on the text as is. The first item in list order that passes wins
 * (there are no tiers: `{ text: 'Apple' }` on ["Apple pie", "Apple"] picks
 * "Apple pie", as on web). {@link AppiumInteractions.getByText} keeps its
 * exact-first tiers: it mirrors element-repository's TEXT strategy instead.
 */
function listedTextMatches(actual: string, matcher: TextMatcher): boolean {
    if (typeof matcher !== 'string') return textMatches(actual, matcher);
    return normaliseWhitespace(actual).toLowerCase().includes(normaliseWhitespace(matcher).toLowerCase());
}

/**
 * Time left until `deadline`, in ms, never below 1: the waits and the
 * primitive of one action share a single timeout, and `0` must not reach a
 * primitive (where it can mean "no timeout").
 */
function remainingUntil(deadline: number): number {
    return Math.max(1, deadline - Date.now());
}

/**
 * Element interactions for the Appium family. Each action delegates to the
 * element's own primitive (element-repository `PlatformElement`) with the
 * timeout filled in; list resolution (`getByText`, `getListedElement`)
 * iterates the matches because platform elements have no lazy text filter.
 * Web-only actions throw `PlatformNotSupportedError(method, platform)`.
 */
export class AppiumInteractions implements IInteractions {
    private readonly utils: Utils;

    constructor(
        private readonly driver: AppiumDriver,
        private readonly platform: Platform,
        private readonly timeout: number = 30000,
    ) {
        this.utils = new Utils(timeout);
    }

    /** See {@link IInteractions.setInterruptCheck}: the waits of these actions check the screens `Steps.whenItAppears` registered. */
    setInterruptCheck(check: (() => Promise<boolean>) | undefined): void {
        this.utils.setInterruptCheck(check);
    }

    /**
     * Taps the element once it is visible.
     * - `ifPresent`: taps only when the element is displayed now; resolves `false` otherwise.
     *   Only a no-match answer (no element matches) is "not displayed"; any
     *   other driver error (an `unknown error`, a stale reference twice in a
     *   row, a dead session) is thrown, never read as a skip.
     * - `force`: taps the element's centre with a positional tap (`Element.tapAt`)
     *   instead of the element click command.
     * - `withoutScrolling`: passed to the element's `click` primitive, where a
     *   device tap never scrolls first (element-repository's `ClickOptions`).
     */
    async click(element: Element, options?: ClickOptions): Promise<boolean | void> {
        const timeout = options?.timeout ?? this.timeout;
        if (options?.ifPresent) {
            if (!(await readVisible(() => element.isVisible()))) return false;
            await this.tap(element, timeout, options);
            return true;
        }
        const deadline = Date.now() + timeout;
        await this.utils.waitForState(element, 'visible', timeout);
        await this.tap(element, remainingUntil(deadline), options);
    }

    private async tap(element: Element, timeout: number, options?: ClickOptions): Promise<void> {
        if (!options?.force) {
            await element.click(options?.withoutScrolling ? { timeout, withoutScrolling: true } : { timeout });
            return;
        }
        const box = await element.boundingBox();
        if (!box) throw new Error('click({ force }): the element has no bounds to tap.');
        await element.tapAt({ x: Math.floor(box.width / 2), y: Math.floor(box.height / 2) }, { timeout });
    }

    async clickIfPresent(element: Element, options?: ActionTimeoutOptions): Promise<boolean> {
        return await this.click(element, { ifPresent: true, timeout: options?.timeout }) as boolean;
    }

    // A device command does not wait for its element (the driver's implicit wait is 0) and a device lookup returns
    // at once, so each action waits here, up to the timeout and only as long as the element takes to appear.
    async fill(element: Element, text: string): Promise<void> {
        const deadline = Date.now() + this.timeout;
        await this.utils.waitForState(element, 'visible', this.timeout);
        await element.fill(text, { timeout: remainingUntil(deadline) });
    }

    async scrollIntoView(element: Element): Promise<void> {
        await element.scrollIntoView({ timeout: this.timeout });
    }

    /**
     * Drags onto `target` with the element's `dragTo` primitive, or, given only
     * `xOffset` / `yOffset`, drags the element's centre by that offset with a
     * W3C touch gesture.
     */
    async dragAndDrop(element: Element, options: DragAndDropOptions): Promise<void> {
        const timeout = options.timeout ?? this.timeout;
        const deadline = Date.now() + timeout;
        await this.utils.waitForState(element, 'visible', timeout);
        const target = options.target as Element | undefined;
        if (target) {
            await this.utils.waitForState(target, 'visible', remainingUntil(deadline));
            await element.dragTo(target, { timeout: remainingUntil(deadline) });
            return;
        }
        if (options.xOffset !== undefined && options.yOffset !== undefined) {
            const box = await element.boundingBox();
            if (!box) throw new Error('[Action] Error -> Unable to get bounding box for element to perform drag action.');
            const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
            const to = { x: from.x + options.xOffset, y: from.y + options.yOffset };
            await touchDrag(this.driver, from, to, DRAG_DURATION_MS);
            return;
        }
        throw new Error(`[Action] Error -> You must provide either 'target', or both 'xOffset' and 'yOffset' in DragAndDropOptions.`);
    }

    /**
     * The first match of `base` whose trimmed text matches `desiredText`, in
     * the web family's order: equal, then containing it, then containing it
     * ignoring case (element-repository's TEXT strategy on a device).
     * `null` when none matches, or an error listing the texts seen when `strict`.
     */
    async getByText(base: Element, desiredText: string, strict: boolean = false): Promise<Element | null> {
        const all = await base.all();
        const texts = await Promise.all(all.map(async e => (await e.textContent()) ?? ''));
        const tiers: Array<(t: string) => boolean> = [
            t => t === desiredText,
            t => textMatches(t, desiredText),
            t => textMatches(t, desiredText, true),
        ];
        for (const tier of tiers) {
            const index = texts.findIndex(tier);
            if (index >= 0) return all[index];
        }
        if (strict) {
            const available = texts.filter(t => t.length > 0);
            throw new Error(
                `getByText: element with text "${desiredText}" not found.\nAvailable texts: ` +
                (available.length > 0 ? `\n- ${available.join('\n- ')}` : 'None'),
            );
        }
        return null;
    }

    async typeSequentially(element: Element, text: string, delay?: number): Promise<void> {
        const deadline = Date.now() + this.timeout;
        await this.utils.waitForState(element, 'visible', this.timeout);
        await element.pressSequentially(text, delay, { timeout: remainingUntil(deadline) });
    }

    async doubleClick(element: Element): Promise<void> {
        const deadline = Date.now() + this.timeout;
        await this.utils.waitForState(element, 'visible', this.timeout);
        await element.doubleClick({ timeout: remainingUntil(deadline) });
    }

    async check(element: Element): Promise<void> {
        const deadline = Date.now() + this.timeout;
        await this.utils.waitForState(element, 'visible', this.timeout);
        await element.check({ timeout: remainingUntil(deadline) });
    }

    async uncheck(element: Element): Promise<void> {
        const deadline = Date.now() + this.timeout;
        await this.utils.waitForState(element, 'visible', this.timeout);
        await element.uncheck({ timeout: remainingUntil(deadline) });
    }

    async clearInput(element: Element): Promise<void> {
        const deadline = Date.now() + this.timeout;
        await this.utils.waitForState(element, 'visible', this.timeout);
        await element.clear({ timeout: remainingUntil(deadline) });
    }

    /**
     * The first item of the list `base` that matches every given criterion,
     * polled (the list re-read on every poll) until the instance timeout, then
     * waited on until visible within what is left of it, as on web:
     *
     * - `text`: the item's text (element-repository's `rawText`, untrimmed
     *   as web's `hasText` sees it: on iOS the label, falling back to the
     *   value; on Android its own text or, when that is empty, its
     *   descendants' text joined with spaces) by the web `hasText` rule:
     *   a substring ignoring case, whitespace normalised; a regex is tested
     *   as is. The first item in list order wins.
     * - `attribute`: the exact value, or a regex.
     * - `withDescendant`: the item has a descendant matching `child` (a
     *   selector, or a repository reference), searched INSIDE the item only
     *   (element-repository's `locateChild` is scoped to its parent); with
     *   `text`, one such descendant's text passes the same `hasText` rule.
     * - `child`: the returned element is that descendant of the matched item,
     *   scoped to the item.
     */
    async getListedElement(
        base: Element,
        options: ListedElementMatch,
        repo?: { getSelector(elementName: string, pageName: string): string },
    ): Promise<Element> {
        if (!options.text && !options.attribute && !options.withDescendant) {
            throw new Error('ListedElementOptions requires "text", "attribute", or "withDescendant" to identify the element.');
        }
        const selectorOf = (ref: string | { pageName: string; elementName: string }, option: string): string => {
            if (typeof ref === 'string') return ref;
            if (!repo) throw new Error(`An ElementRepository instance is required when "${option}" is a page-repository reference.`);
            return repo.getSelector(ref.elementName, ref.pageName);
        };
        const descendant = options.withDescendant;
        const descendantSelector = descendant ? selectorOf(descendant.child, 'withDescendant.child') : undefined;
        const childSelector = options.child !== undefined ? selectorOf(options.child, 'child') : undefined;

        const matchesAttribute = async (e: Element): Promise<boolean> => {
            if (!options.attribute) return true;
            const actual = await e.getAttribute(options.attribute.name);
            if (actual === null) return false;
            const { value } = options.attribute;
            return typeof value === 'string' ? actual === value : new RegExp(value.regex, value.flags).test(actual);
        };
        const hasDescendant = async (e: Element, signal: AbortSignal): Promise<boolean> => {
            if (descendantSelector === undefined) return true;
            const found = await e.locateChild(descendantSelector).all();
            if (descendant?.text === undefined) return found.length > 0;
            for (const d of found) {
                stopIfAborted(signal, 'the reads of a listed item');
                if (listedTextMatches((await d.rawText()) ?? '', descendant.text)) return true;
            }
            return false;
        };

        // The items are elements already resolved: they do not carry the
        // probe's signal, so the probe checks it before each of its reads.
        const pick = async (signal: AbortSignal): Promise<Element | undefined> => {
            const all = await withProbeSignal(base, signal).all();
            const text = options.text;
            stopIfAborted(signal, 'the reads of the listed items');
            const texts = text !== undefined ? await Promise.all(all.map(async e => (await e.rawText()) ?? '')) : [];
            for (let i = 0; i < all.length; i++) {
                if (text !== undefined && !listedTextMatches(texts[i], text)) continue;
                stopIfAborted(signal, 'the reads of a listed item');
                if (!(await matchesAttribute(all[i]))) continue;
                stopIfAborted(signal, 'the reads of a listed item');
                if (!(await hasDescendant(all[i], signal))) continue;
                return all[i];
            }
            return undefined;
        };

        const deadline = Date.now() + this.timeout;
        const matched = await devicePoll(this.driver, pick, found => found !== undefined, {
            timeout: this.timeout,
            message: `No listed element matched ${JSON.stringify(options)}`,
            noAnswerHint: ELEMENT_NO_ANSWER_HINT,
        }) as Element;
        await this.utils.waitForState(matched, 'visible', remainingUntil(deadline));
        return childSelector === undefined ? matched : matched.locateChild(childSelector);
    }

    // ── Web only ──

    async uploadFile(_element: Element, _filePath: string | string[], _options?: ActionTimeoutOptions): Promise<void> { webOnly('uploadFile', this.platform); }
    async dropFiles(_element: Element, _filenames: string[], _options?: { mimeType?: string } & ActionTimeoutOptions): Promise<void> { webOnly('dropFiles', this.platform); }
    async selectDropdown(_element: Element, _options?: DropdownSelectOptions): Promise<string> { return webOnly('selectDropdown', this.platform); }
    async hover(_element: Element): Promise<void> { webOnly('hover', this.platform); }
    async rightClick(_element: Element, _options?: ActionTimeoutOptions): Promise<void> { webOnly('rightClick', this.platform); }
    async setSliderValue(_element: Element, _value: number, _options?: ActionTimeoutOptions): Promise<void> { webOnly('setSliderValue', this.platform); }
    async pressKey(_key: string): Promise<void> { webOnly('pressKey', this.platform); }
    async pressKeys(_keys: string[]): Promise<void> { webOnly('pressKeys', this.platform); }
    async dispatchEvent(_element: Element, _type: string, _eventInit?: Record<string, unknown>): Promise<void> { webOnly('dispatchEvent', this.platform); }
    async selectMultiple(_element: Element, _values: string[], _options?: ActionTimeoutOptions): Promise<string[]> { return webOnly('selectMultiple', this.platform); }
}
