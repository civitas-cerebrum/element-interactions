import { test, expect } from '@playwright/test';
import type { Element, ElementRepository } from '@civitas-cerebrum/element-repository';
import { Steps } from '../src/steps/CommonSteps';
import { AppiumFactory } from '../src/appium';
import { mockDriver, mockElement, type Call } from './appium/mocks';

/**
 * Unit tests (no device, no browser) for `steps.whenItAppears` on a device platform: a screen that may or may not
 * appear (a prompt a few seconds after launch, a screen some launches open on) is handled when it appears, and no
 * step waits out a timeout for one that never comes. Found on a live Android run (2026-12-18): a test waited 8 s for
 * each of two such screens that never came, twice per test; 32 s of a 95 s recording was an unchanged screen.
 */

const CAPS = { platformName: 'Android', 'appium:appPackage': 'org.example.app' };

/**
 * A screen with a `prompt` that covers it from `promptAtMs` (never when undefined) until the handler puts it away,
 * and a `target` that answers a wait only while the prompt is not covering it.
 */
function app(options: { promptAtMs?: number; timeout?: number } = {}) {
    const t0 = Date.now();
    const state = { promptGone: false, lookups: [] as string[] };
    const promptShown = () => options.promptAtMs !== undefined && Date.now() - t0 >= options.promptAtMs && !state.promptGone;
    const calls: Call[] = [];
    const prompt = mockElement({ selector: '~notNow', visible: () => promptShown() }, calls);
    (prompt as unknown as Record<string, unknown>).click = async () => { calls.push(['click', 'prompt']); state.promptGone = true; return prompt; };
    const target = mockElement({
        selector: '~search',
        visible: () => !promptShown(),
        waitFor: async ({ timeout }: { timeout?: number }) => {
            const end = Date.now() + (timeout ?? 0);
            for (;;) {
                if (!promptShown()) return;
                if (Date.now() >= end) throw new Error(`waitFor: ~search not visible within ${timeout} ms`);
                await new Promise((r) => setTimeout(r, 20));
            }
        },
    } as never, calls);
    const repo = {
        get: async (name: string) => { state.lookups.push(name); return (name === 'notNow' ? prompt : target) as Element; },
        getAll: async () => target, getRandom: async () => target, getByText: async () => target, getByIndex: async () => target,
        getVisible: async () => target, getSelector: () => '~selector', getElementMeta: () => ({}),
    } as unknown as ElementRepository;
    const mock = mockDriver({ capabilities: CAPS });
    const steps = new Steps(new AppiumFactory(mock.driver, 'android', { timeout: options.timeout ?? 8_000 }), repo);
    return { steps, calls, state, t0 };
}

test.describe('whenItAppears on a device', () => {
    test('a screen that appears while a step waits is handled, and the step goes on at once', async () => {
        const { steps, calls, t0 } = app({ promptAtMs: 0 });
        await steps.whenItAppears('notNow', 'HomeScreen', () => steps.click('notNow', 'HomeScreen'));
        await steps.click('search', 'HomeScreen');
        expect(calls.filter((c) => c[0] === 'click').map((c) => c[1] ?? 'target')).toEqual(['prompt', expect.anything()]);
        expect(Date.now() - t0, 'no timeout waited out').toBeLessThan(2_500);
    });

    test('a screen that never comes costs nothing: the step is not slowed, and no timeout is waited out', async () => {
        const { steps, t0 } = app({});
        await steps.whenItAppears('notNow', 'HomeScreen', () => steps.click('notNow', 'HomeScreen'));
        await steps.click('search', 'HomeScreen');
        await steps.click('search', 'HomeScreen');
        expect(Date.now() - t0).toBeLessThan(500);
    });

    test('a screen that arrives after the step\'s own element is already there is caught before the next step, inside watchMs', async () => {
        const { steps, calls } = app({ promptAtMs: 150 });
        await steps.whenItAppears('notNow', 'HomeScreen', () => steps.click('notNow', 'HomeScreen'), { watchMs: 5_000 });
        await steps.click('search', 'HomeScreen'); // the prompt is not there yet
        await new Promise((r) => setTimeout(r, 200)); // it arrives between two steps
        await steps.click('search', 'HomeScreen');
        expect(calls.filter((c) => c[0] === 'click' && c[1] === 'prompt')).toHaveLength(1);
    });

    test('after watchMs a step no longer checks before it acts (no read per step), but a waiting step still does', async () => {
        const { steps, state } = app({});
        await steps.whenItAppears('notNow', 'HomeScreen', () => steps.click('notNow', 'HomeScreen'), { watchMs: 0 });
        await steps.click('search', 'HomeScreen');
        expect(state.lookups, 'no check before the step: only its own element is looked up').toEqual(['search']);
    });

    test('the handler\'s own steps never run a handler; times limits how often it runs; stopWatching removes it', async () => {
        const once = app({ promptAtMs: 0 });
        let runs = 0;
        await once.steps.whenItAppears('notNow', 'HomeScreen', async () => { runs += 1; await once.steps.click('notNow', 'HomeScreen'); }, { times: 1 });
        await once.steps.click('search', 'HomeScreen');
        expect(runs).toBe(1);

        const stopped = app({ promptAtMs: 0, timeout: 600 });
        await stopped.steps.whenItAppears('notNow', 'HomeScreen', () => stopped.steps.click('notNow', 'HomeScreen'));
        await stopped.steps.stopWatching('notNow', 'HomeScreen');
        await expect(stopped.steps.click('search', 'HomeScreen')).rejects.toThrow(/not visible/);
        expect(stopped.calls.some((c) => c[1] === 'prompt')).toBe(false);
    });

    test('steps.waitForState handles a registered screen while it waits (outside watchMs too)', async () => {
        const { steps, calls, t0 } = app({ promptAtMs: 0 });
        await steps.whenItAppears('notNow', 'HomeScreen', () => steps.click('notNow', 'HomeScreen'), { watchMs: 0 });
        expect(await steps.waitForState('search', 'HomeScreen', 'visible', { timeout: 6_000 })).toBe(true);
        expect(calls.filter((c) => c[1] === 'prompt')).toHaveLength(1);
        expect(Date.now() - t0, 'handled after the first one-second slice, not at the timeout').toBeLessThan(2_500);
    });

    test('a verification waiting for its element handles a registered screen too (steps.verifyPresence, outside watchMs)', async () => {
        const { steps, calls, t0 } = app({ promptAtMs: 0 });
        await steps.whenItAppears('notNow', 'HomeScreen', () => steps.click('notNow', 'HomeScreen'), { watchMs: 0 });
        await steps.verifyPresence('search', 'HomeScreen');
        expect(calls.filter((c) => c[1] === 'prompt')).toHaveLength(1);
        expect(Date.now() - t0).toBeLessThan(3_000);
    });

    test('an action or extraction waiting for its element handles a registered screen too, outside watchMs (click, fill, check, getText, steps.on(…).click)', async () => {
        // the actions' and extractions' own waits (AppiumInteractions / AppiumExtractions) run the check, not only
        // steps.waitForState: without it a prompt that covers the screen after the window made the step time out
        const run: Array<[string, (s: Steps) => Promise<unknown>]> = [
            ['click', (s) => s.click('search', 'HomeScreen')],
            ['fill', (s) => s.fill('search', 'HomeScreen', 'pizza')],
            ['check', (s) => s.check('search', 'HomeScreen')],
            ['getText', (s) => s.getText('search', 'HomeScreen')],
            ['on(…).click', (s) => s.on('search', 'HomeScreen').click()],
        ];
        for (const [name, step] of run) {
            const { steps, calls, t0 } = app({ promptAtMs: 0, timeout: 6_000 });
            await steps.whenItAppears('notNow', 'HomeScreen', () => steps.click('notNow', 'HomeScreen'), { watchMs: 0 });
            await step(steps);
            expect(calls.filter((c) => c[1] === 'prompt'), `${name}: the prompt was handled`).toHaveLength(1);
            expect(Date.now() - t0, `${name}: handled after the first one-second slice, not at the timeout`).toBeLessThan(2_500);
        }
    });

    test('after stopWatching of the last screen, an action\'s wait no longer checks it', async () => {
        const { steps, calls } = app({ promptAtMs: 0, timeout: 1_200 });
        await steps.whenItAppears('notNow', 'HomeScreen', () => steps.click('notNow', 'HomeScreen'), { watchMs: 0 });
        await steps.stopWatching('notNow', 'HomeScreen');
        await expect(steps.fill('search', 'HomeScreen', 'pizza')).rejects.toThrow(/not visible/);
        expect(calls.some((c) => c[1] === 'prompt')).toBe(false);
    });

    test('a handler still running when its step times out ends before the next step sends a command', async () => {
        // the verification's poll runs the handler inside a probe; the poll gives up at its timeout while the
        // handler goes on. The next step must not interleave its commands with the handler's.
        const calls: Call[] = [];
        const events: string[] = [];
        let promptGone = false;
        const prompt = mockElement({ selector: '~notNow', visible: () => !promptGone }, calls);
        const target = mockElement({ selector: '~search', visible: () => promptGone }, calls);
        const other = mockElement({ selector: '~other', visible: true }, calls);
        (other as unknown as Record<string, unknown>).click = async () => { events.push('next step tap'); return other; };
        const repo = {
            get: async (name: string) => (name === 'notNow' ? prompt : name === 'other' ? other : target) as Element,
            getAll: async () => target, getRandom: async () => target, getByText: async () => target, getByIndex: async () => target,
            getVisible: async () => target, getSelector: () => '~selector', getElementMeta: () => ({}),
        } as unknown as ElementRepository;
        const steps = new Steps(new AppiumFactory(mockDriver({ capabilities: CAPS }).driver, 'android', { timeout: 1_000 }), repo);
        await steps.whenItAppears('notNow', 'HomeScreen', async () => {
            events.push('handler start');
            await new Promise((r) => setTimeout(r, 2_000));
            promptGone = true;
            events.push('handler end');
        });
        await expect(steps.verifyPresence('search', 'HomeScreen', { timeout: 800 } as never)).rejects.toThrow();
        events.push('step failed');
        await steps.click('other', 'HomeScreen');
        expect(events).toEqual(['handler start', 'step failed', 'handler end', 'next step tap']);
    });

    test('steps running at the same time run a handler once, and its own steps are not held up by the others', async () => {
        const { steps, calls } = app({ promptAtMs: 0 });
        let runs = 0;
        await steps.whenItAppears('notNow', 'HomeScreen', async () => {
            runs += 1;
            await new Promise((r) => setTimeout(r, 150));
            await steps.click('notNow', 'HomeScreen');
        });
        await Promise.all([
            steps.click('search', 'HomeScreen'),
            steps.verifyPresence('search', 'HomeScreen'),
            steps.getText('search', 'HomeScreen'),
        ]);
        expect(runs).toBe(1);
        expect(calls.filter((c) => c[0] === 'click' && c[1] === 'prompt')).toHaveLength(1);
    });

    test('a screen whose times are used up is no longer checked by any wait', async () => {
        const { steps, state } = app({ promptAtMs: 0, timeout: 1_200 });
        await steps.whenItAppears('notNow', 'HomeScreen', async () => { state.promptGone = true; }, { times: 1, watchMs: 0 });
        await steps.click('search', 'HomeScreen'); // handled once while it waits
        state.promptGone = false; // the screen comes back
        state.lookups.length = 0;
        await expect(steps.click('search', 'HomeScreen')).rejects.toThrow(/not visible/);
        expect(state.lookups, 'no check of the used-up screen').toEqual(['search']);
    });

    test('bad options are refused', async () => {
        const { steps } = app({});
        await expect(steps.whenItAppears('notNow', 'HomeScreen', async () => {}, { times: 0 })).rejects.toThrow(/times must be a positive number/);
        await expect(steps.whenItAppears('notNow', 'HomeScreen', async () => {}, { watchMs: -1 })).rejects.toThrow(/watchMs must be zero or more/);
    });
});

test.describe('whenItAppears on the web', () => {
    test('Playwright\'s locator handler: an overlay that covers the page after a delay is put away before the click', async ({ page }) => {
        await page.setContent(`
            <button id="search" onclick="window.__searched = (window.__searched || 0) + 1">Search</button>
            <div id="prompt" hidden style="position:fixed;inset:0;background:rgba(0,0,0,.6)"><button id="notNow" onclick="this.parentElement.hidden = true">Not now</button></div>
            <script>setTimeout(() => { document.getElementById('prompt').hidden = false; }, 300);</script>`);
        const { PlaywrightFactory } = await import('../src/playwright/PlaywrightFactory');
        const { WebElement } = await import('@civitas-cerebrum/element-repository');
        const repo = {
            driver: page,
            get: async (name: string) => new WebElement(page.locator(`#${name}`)),
            getSelector: () => '#selector', getElementMeta: () => ({}),
        } as unknown as ElementRepository;
        const steps = new Steps(new PlaywrightFactory(page, { timeout: 5_000 }), repo);
        let handled = 0;
        await steps.whenItAppears('notNow', 'HomeScreen', async () => { handled += 1; await steps.click('notNow', 'HomeScreen'); });
        await page.waitForTimeout(500); // the prompt now covers the page
        const t0 = Date.now();
        await steps.click('search', 'HomeScreen');
        expect(handled).toBe(1);
        expect(await page.evaluate(() => (window as unknown as { __searched?: number }).__searched)).toBe(1);
        expect(Date.now() - t0).toBeLessThan(3_000);
        // removed: a second prompt is no longer handled
        await steps.stopWatching('notNow', 'HomeScreen');
        await page.evaluate(() => { document.getElementById('prompt')!.hidden = false; });
        await expect(new PlaywrightFactory(page, { timeout: 800, interceptionRetry: false }).createInteractions().click(new WebElement(page.locator('#search')))).rejects.toThrow();
        expect(handled).toBe(1);
    });
});

test.describe('device actions wait for their element', () => {
    /** A target that becomes visible `visibleAtMs` after it is built; its waitFor honours the timeout it is given. */
    function slowTarget(visibleAtMs: number, timeout: number) {
        const t0 = Date.now();
        const calls: Call[] = [];
        const el = mockElement({
            selector: '~slow',
            waitFor: async ({ timeout: limit }: { timeout?: number }) => {
                const end = Date.now() + (limit ?? 0);
                while (Date.now() - t0 < visibleAtMs) {
                    if (Date.now() >= end) throw new Error(`waitFor: ~slow not visible within ${limit} ms`);
                    await new Promise((r) => setTimeout(r, 20));
                }
            },
        } as never, calls);
        const mock = mockDriver({ capabilities: CAPS });
        const factory = new AppiumFactory(mock.driver, 'android', { timeout });
        return { el, calls, t0, interact: factory.createInteractions(), extract: factory.createExtractions() };
    }

    test('fill, typeSequentially, doubleClick, check, uncheck and clearInput act once the element shows, past the old 2 s probe', async () => {
        const actions: Array<[string, (i: ReturnType<typeof slowTarget>['interact'], e: Element) => Promise<unknown>]> = [
            ['fill', (i, e) => i.fill(e, 'x')], ['pressSequentially', (i, e) => i.typeSequentially(e, 'x')],
            ['doubleClick', (i, e) => i.doubleClick(e)], ['check', (i, e) => i.check(e)],
            ['uncheck', (i, e) => i.uncheck(e)], ['clear', (i, e) => i.clearInput(e)],
        ];
        await Promise.all(actions.map(async ([command, act]) => {
            const { el, calls, t0, interact } = slowTarget(2_300, 6_000);
            await act(interact, el);
            const done = calls.find((c) => c[0] === command);
            expect(done, `${command} ran`).toBeTruthy();
            expect(Date.now() - t0, `${command} waited for the element`).toBeGreaterThanOrEqual(2_250);
        }));
    });

    test('the wait and the command share the step timeout: the command gets only what is left of it', async () => {
        const { el, calls, interact } = slowTarget(1_000, 1_500);
        await interact.fill(el, 'x');
        const fill = calls.find((c) => c[0] === 'fill');
        const { timeout } = fill![2] as { timeout: number };
        expect(timeout).toBeLessThanOrEqual(600);
        expect(timeout).toBeGreaterThan(0);
    });

    test('getText, getAttribute and getInputValue wait until the element is attached, and an element that never comes fails at the timeout', async () => {
        const slow = slowTarget(2_300, 6_000);
        expect(await slow.extract.getText(slow.el)).toBe('text');
        expect(Date.now() - slow.t0).toBeGreaterThanOrEqual(2_250);
        const never = slowTarget(60_000, 1_000);
        const t0 = Date.now();
        await expect(never.extract.getAttribute(never.el, 'name')).rejects.toThrow(/within 1000ms/);
        await expect(never.extract.getInputValue(never.el)).rejects.toThrow(/within 1000ms/);
        expect(Date.now() - t0).toBeLessThan(3_500);
    });
});
