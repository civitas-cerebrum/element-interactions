import { test as base } from '@playwright/test';
import { baseFixture } from '../../src/fixture/BaseFixture';

const url = process.env.EI_TRANSCRIPT_API_URL ?? 'http://127.0.0.1:9';
const test = baseFixture(base, 'tests/api-transcript-run/page-repository.json', { platform: 'web', apiBaseUrl: url, apiTranscript: false });

test('option off', async ({ steps }) => {
    await steps.verifyApiStatus(await steps.apiGet('/ping'), 200);
});
