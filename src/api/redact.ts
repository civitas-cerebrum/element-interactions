/**
 * Redaction of API exchanges, for the API transcript and for the failure messages of the
 * `verifyApi*` steps. One rule set, applied wherever an exchange leaves the test process:
 *
 * - header names: authorization, proxy-authorization, cookie, set-cookie, x-api-key, x-auth-token,
 *   and any header whose name matches /token|secret|session|api[-_]?key/i;
 * - body and query keys matching /pass(word|wd)?|secret|token|api[-_]?key|client[-_]?secret|credential/i;
 * - any JWT-shaped string anywhere (eyJ… three base64url segments);
 * - the exact values of the env vars named in `E2E_SECRET_ENV` (comma list) and of every env var whose
 *   name matches /PASSWORD|SECRET|TOKEN|API_KEY/ with a value of 6 characters or more, anywhere.
 *
 * A masked value reads `••••` plus its last 4 characters (`••••` alone under 8 characters); a
 * `Bearer <value>` keeps its `Bearer ` prefix. Every masking is counted.
 */

export const MASK = '••••';
export const REDACTION_RULES = ['header-names', 'body-keys', 'jwt', 'env-values'] as const;

const SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token']);
const SECRET_HEADER_PATTERN = /token|secret|session|api[-_]?key/i;
const SECRET_KEY_PATTERN = /pass(word|wd)?|secret|token|api[-_]?key|client[-_]?secret|credential/i;
const SECRET_ENV_NAME = /PASSWORD|SECRET|TOKEN|API_KEY/;
const JWT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

/** `••••` plus the last 4 characters, or `••••` alone for a value under 8 characters. */
export function maskValue(value: string): string {
    return value.length < 8 ? MASK : `${MASK}${value.slice(-4)}`;
}

export function isSecretHeader(name: string): boolean {
    const lower = name.toLowerCase();
    return SECRET_HEADERS.has(lower) || SECRET_HEADER_PATTERN.test(lower);
}

export function isSecretKey(key: string): boolean {
    return SECRET_KEY_PATTERN.test(key);
}

/** The env values that are masked wherever they appear, longest first. */
export function secretEnvValues(env: NodeJS.ProcessEnv = process.env): string[] {
    const named = new Set((env.E2E_SECRET_ENV ?? '').split(',').map(s => s.trim()).filter(Boolean));
    const values = new Set<string>();
    for (const [name, value] of Object.entries(env)) {
        // E2E_SECRET_ENV holds names, not a secret (its own name matches the pattern).
        if (typeof value !== 'string' || value === '' || name === 'E2E_SECRET_ENV') continue;
        if (named.has(name)) values.add(value);
        else if (SECRET_ENV_NAME.test(name) && value.length >= 6) values.add(value);
    }
    return [...values].sort((a, b) => b.length - a.length);
}

export class Redactor {
    /** How many values were masked so far. */
    count = 0;
    private readonly envValues: string[];

    constructor(env: NodeJS.ProcessEnv = process.env) {
        this.envValues = secretEnvValues(env);
    }

    /** Masks a whole secret value (a secret header's or key's), keeping a `Bearer ` / `Basic ` prefix. */
    secret(value: unknown): string {
        this.count++;
        const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
        const scheme = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(text);
        return scheme ? `${scheme[1]} ${maskValue(scheme[2])}` : maskValue(text);
    }

    /** Masks secret env values and JWT-shaped strings inside free text. */
    text(value: string): string {
        let out = value;
        for (const secret of this.envValues) {
            if (!out.includes(secret)) continue;
            const parts = out.split(secret);
            this.count += parts.length - 1;
            out = parts.join(maskValue(secret));
        }
        out = out.replace(JWT, jwt => { this.count++; return maskValue(jwt); });
        return out;
    }

    /**
     * Free text that may hold JSON whose keys cannot be read structurally (a truncated body, a
     * failure message): `"password": "…"` style pairs are masked by key, then env values and JWTs.
     */
    looseText(value: string): string {
        const byKey = value.replace(/("([^"\\]*)"\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (whole, lead: string, key: string, inner: string) => {
            if (!isSecretKey(key)) return whole;
            return `${lead}"${this.secret(inner)}"`;
        });
        return this.text(byKey);
    }

    /** A JSON-like value: secret keys masked whole, every other string scanned as text. */
    value(value: unknown, secretContext = false): unknown {
        if (value === null || value === undefined) return value;
        if (typeof value === 'string') return secretContext ? this.secret(value) : this.text(value);
        // A flag under a secret key (`tokenExpired: true`) holds nothing to hide; a number may (a PIN).
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number' || typeof value === 'bigint') {
            return secretContext ? this.secret(String(value)) : value;
        }
        if (Array.isArray(value)) return value.map(v => this.value(v, secretContext));
        if (typeof value === 'object') {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                out[k] = this.value(v, secretContext || isSecretKey(k));
            }
            return out;
        }
        return value;
    }

    headers(headers: Record<string, string> | undefined): Record<string, string> {
        const out: Record<string, string> = {};
        for (const [name, v] of Object.entries(headers ?? {})) {
            out[name] = isSecretHeader(name) ? this.secret(v) : this.text(String(v));
        }
        return out;
    }

    /** A URL: query parameters with secret names masked, then env values and JWTs. */
    url(raw: string): string {
        const q = raw.indexOf('?');
        if (q < 0) return this.text(raw);
        const head = raw.slice(0, q);
        const [query, hash = ''] = raw.slice(q + 1).split('#');
        const params = query.split('&').map(pair => {
            const eq = pair.indexOf('=');
            if (eq < 0) return pair;
            const key = safeDecode(pair.slice(0, eq));
            return isSecretKey(key) ? `${pair.slice(0, eq)}=${encodeURIComponent(this.secret(safeDecode(pair.slice(eq + 1))))}` : pair;
        });
        return this.text(`${head}?${params.join('&')}${hash ? `#${hash}` : ''}`);
    }
}

function safeDecode(s: string): string {
    try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

/** Caps text at `max` characters (2 KB by default) with a note of what was cut. */
export function capText(text: string, max = 2048): string {
    if (text.length <= max) return text;
    return `${text.slice(0, max)}… (${text.length - max} more characters not shown)`;
}

/** A response body for a failure message: parsed JSON redacted by key, otherwise loose text; capped at 2 KB. */
export function redactedBody(rawBody: string, env: NodeJS.ProcessEnv = process.env): string {
    const r = new Redactor(env);
    let text: string;
    try {
        text = JSON.stringify(r.value(JSON.parse(rawBody)));
    } catch {
        text = r.looseText(rawBody ?? '');
    }
    return capText(text);
}
