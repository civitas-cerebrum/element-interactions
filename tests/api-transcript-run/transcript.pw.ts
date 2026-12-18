import { test as base } from '@playwright/test';
import { baseFixture } from '../../src/fixture/BaseFixture';

const url = process.env.EI_TRANSCRIPT_API_URL ?? 'http://127.0.0.1:9';
const test = baseFixture(base, 'tests/api-transcript-run/page-repository.json', { platform: 'web', apiBaseUrl: url });

test.describe('payslips', () => {
    test('passing chain', async ({ steps }) => {
        const login = await steps.apiPost<{ token: string }>('/auth/token', { username: 'sam.k', password: 'pw-invented-2' }, { actor: 'Employee' });
        await steps.verifyApiStatus(login, 200);
        const mine = await steps.apiGet('/me/payslips', { headers: { Authorization: `Bearer ${login.body!.token}` }, actor: 'Employee' });
        await steps.verifyApiField(mine, 'employeeId', 3307);
    });

    test('failing field check', async ({ steps }) => {
        const login = await steps.apiPost<{ token: string }>('/auth/token', { username: 'sam.k', password: 'pw-invented-2' }, { actor: 'Employee' });
        const mine = await steps.apiGet('/me/payslips', { headers: { Authorization: `Bearer ${login.body!.token}` }, actor: 'Employee' });
        await steps.verifyApiField(mine, 'items.*.employeeId', 3307);
    });

    test('no API call', async ({ steps }) => {
        void steps;
    });
});
