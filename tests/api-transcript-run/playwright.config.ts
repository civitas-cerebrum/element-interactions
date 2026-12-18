import { defineConfig } from '@playwright/test';
import * as os from 'os';
import * as path from 'path';

/**
 * Nested run for tests/api-transcript-run.spec.ts: drives baseFixture's API transcript end to end
 * (teardown attach, test status, the option and the env switch) against the local server whose URL
 * the parent passes in EI_TRANSCRIPT_API_URL. Not part of the main suite (`*.pw.ts`).
 */
export default defineConfig({
    testDir: '.',
    testMatch: '*.pw.ts',
    workers: 1,
    retries: 0,
    reporter: 'json',
    outputDir: process.env.EI_TRANSCRIPT_OUT ?? path.join(os.tmpdir(), 'ei-api-transcript-nested'),
    projects: [
        { name: 'api', testIgnore: 'off.pw.ts' },
        { name: 'off', testMatch: 'off.pw.ts' },
    ],
});
