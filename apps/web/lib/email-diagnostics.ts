/** Helpers for the admin email diagnostics. Only booleans, masked addresses,
 * redacted error strings and (never secret) connection settings leave the
 * server — SMTP credentials themselves are never returned or logged. */

export const SMTP_ENV_NAMES = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM'] as const;

export type SmtpEnvName = (typeof SMTP_ENV_NAMES)[number];

export function smtpConfigFlags(): Record<SmtpEnvName, boolean> {
    return {
        SMTP_HOST: Boolean(process.env.SMTP_HOST),
        SMTP_PORT: Boolean(process.env.SMTP_PORT),
        SMTP_USER: Boolean(process.env.SMTP_USER),
        SMTP_PASS: Boolean(process.env.SMTP_PASS),
        MAIL_FROM: Boolean(process.env.MAIL_FROM),
    };
}

/** Replace any configured SMTP value that happens to appear in an error with
 * '[redacted]'. The remaining message is forwarded verbatim. */
export function redactSmtpSecrets(message: string): string {
    let result = message;
    for (const name of SMTP_ENV_NAMES) {
        const value = process.env[name];
        if (value && value.length > 0) {
            result = result.split(value).join('[redacted]');
        }
    }
    return result;
}

/** a***@example.com — safe for admin diagnostics. */
export function maskAddress(value: string | null | undefined): string {
    if (typeof value !== 'string' || value.trim() === '') return '';
    const address = value.trim();
    const at = address.indexOf('@');
    if (at < 1) return `${address.slice(0, 1)}***`;
    return `${address.slice(0, 1)}***${address.slice(at)}`;
}

export interface SmtpDiagnostics {
    environment: string;
    config: Record<SmtpEnvName, boolean>;
    host: string;
    port: number | null;
    secure: boolean;
    smtpUserMasked: string;
    mailFromMasked: string;
    warnings: string[];
}

/**
 * Deployment/SMTP diagnostics for the admin Email status card. `port` and
 * `secure` describe what the mailer actually uses, not just the raw env.
 */
export function smtpDiagnostics(): SmtpDiagnostics {
    const host = process.env.SMTP_HOST ?? '';
    const portRaw = process.env.SMTP_PORT ?? '';
    const portNumber = Number(portRaw);
    const port = Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535 ? portNumber : null;
    const user = process.env.SMTP_USER ?? '';
    const from = process.env.MAIL_FROM ?? '';
    const warnings: string[] = [];

    if (host.trim().toLowerCase() === 'smtp.gmail.com' && from.trim().toLowerCase() !== user.trim().toLowerCase()) {
        warnings.push(
            'Gmail usually rejects a From address that differs from SMTP_USER. Set MAIL_FROM to the same Google account as SMTP_USER, or use a provider that allows a custom From address.',
        );
    }

    return {
        environment: process.env.VERCEL_ENV ?? 'development',
        config: smtpConfigFlags(),
        host,
        port,
        secure: port === 465,
        smtpUserMasked: maskAddress(user),
        mailFromMasked: maskAddress(from),
        warnings,
    };
}

/** Warning used by both the status endpoint and the test-send endpoint. */
export function gmailFromMismatchWarning(): string | null {
    const host = (process.env.SMTP_HOST ?? '').trim().toLowerCase();
    const user = (process.env.SMTP_USER ?? '').trim().toLowerCase();
    const from = (process.env.MAIL_FROM ?? '').trim().toLowerCase();
    if (host === 'smtp.gmail.com' && user !== from) {
        return 'MAIL_FROM differs from SMTP_USER; Gmail normally rejects this. Use the same Google account address for both.';
    }
    return null;
}
