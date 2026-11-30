/**
 * Server-only SMTP mailer for the token-email feature.
 *
 * Configured purely by environment variables (nothing else is read, and the
 * mailer never logs credentials or email bodies):
 *   SMTP_HOST   — SMTP server host (e.g. smtp.gmail.com)
 *   SMTP_PORT   — SMTP port (e.g. 587 or 465)
 *   SMTP_USER   — SMTP login (the sending address)
 *   SMTP_PASS   — SMTP password (an app password for Gmail, Brevo, …)
 *   MAIL_FROM   — "From" address used on every message
 *
 * A send counts as successful only when the provider lists the recipient in
 * `accepted` and `rejected` is empty. Result strings are secret-free: provider
 * response text is truncated and redacted before it is stored or returned.
 */

import nodemailer from 'nodemailer';
import { redactSmtpSecrets } from './email-diagnostics';

export interface MailerSendInput {
    to: string;
    subject: string;
    text: string;
    html?: string;
}

export interface MailOptions {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
}

export interface MailInfo {
    messageId?: string;
    response?: string;
    accepted?: readonly string[];
    rejected?: readonly string[];
}

/** Narrow transport interface: lets tests inject a fake transporter without
 * opening a socket. nodemailer's Transporter satisfies it structurally. */
export interface MailTransport {
    verify(): Promise<unknown>;
    sendMail(options: MailOptions): Promise<MailInfo>;
}

export type TransporterFactory = (config: SmtpConfig) => MailTransport;

export type MailerSendResult =
    | {
          ok: true;
          messageId: string;
          response: string;
          accepted: string[];
          rejected: string[];
      }
    | { ok: false; error: string; response: string };

export interface SmtpConfig {
    host: string;
    port: number;
    user: string;
    pass: string;
    from: string;
}

const SMTP_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_CHARS = 500;
const MAILER_FROM_NAME = 'Trophy Games';

/** Read the SMTP configuration from the environment. Returns an object with
 * `error` naming the first missing or invalid variable, so callers get a
 * clear message. */
export function getSmtpConfig(): SmtpConfig | { error: string } {
    const host = process.env.SMTP_HOST;
    const portRaw = process.env.SMTP_PORT;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    const from = process.env.MAIL_FROM;
    if (!host) return { error: 'Missing required environment variable: SMTP_HOST' };
    if (!portRaw) return { error: 'Missing required environment variable: SMTP_PORT' };
    if (!user) return { error: 'Missing required environment variable: SMTP_USER' };
    if (!pass) return { error: 'Missing required environment variable: SMTP_PASS' };
    if (!from) return { error: 'Missing required environment variable: MAIL_FROM' };
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { error: `Invalid SMTP_PORT value: ${JSON.stringify(portRaw)}` };
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) {
        return { error: 'Invalid MAIL_FROM value: expected a full email address' };
    }
    return { host, port, user, pass, from };
}

export function normalizeRecipient(value: string): string {
    return value.trim().toLowerCase();
}

/** Nodemailer accepts addresses as `Name <user@example.com>`; compare the
 * bare address so a display name never causes a false rejection. */
export function emailAddressOf(value: string): string {
    const trimmed = value.trim();
    const bracketed = /<([^>]+)>/.exec(trimmed);
    return normalizeRecipient(bracketed ? bracketed[1] : trimmed);
}

/** Strict acceptance rule used by every caller before reporting "sent". */
export function isAcceptedByProvider(info: MailInfo, recipient: string): boolean {
    const wanted = emailAddressOf(recipient);
    if (!wanted) return false;
    const accepted = info.accepted ?? [];
    const rejected = info.rejected ?? [];
    return rejected.length === 0 && accepted.some((entry) => emailAddressOf(entry) === wanted);
}

/** Truncate and redact any provider text before it is stored or displayed. */
export function safeProviderText(value: string | undefined): string {
    if (typeof value !== 'string' || value.trim() === '') return '';
    const redacted = redactSmtpSecrets(value.trim());
    return redacted.length > MAX_RESPONSE_CHARS ? `${redacted.slice(0, MAX_RESPONSE_CHARS)}…` : redacted;
}

function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/\n/g, '<br/>');
}

/** Every message carries both a plain-text and an HTML part. */
export function htmlOrFallback(text: string, html?: string): string {
    return typeof html === 'string' && html.trim() !== '' ? html : `<p>${escapeHtml(text)}</p>`;
}

/** Explain SMTP failures in operator-friendly words, without secrets. */
export function explainSmtpError(error: unknown): string {
    const detail = redactSmtpSecrets(error instanceof Error ? error.message : String(error));
    if (/ECONNREFUSED|connection refused|refused/i.test(detail)) {
        return `Connection refused — check SMTP_HOST and SMTP_PORT, and whether the firewall allows outbound SMTP. (${detail})`;
    }
    if (/(^|\s)(535|534|EAUTH)\b|invalid login|authentication|application-specific password/i.test(detail)) {
        return `Authentication failed — for Gmail use a Google App Password as SMTP_PASS (not your account password). (${detail})`;
    }
    if (/ETIMEDOUT|ESOCKET|ECONNECTION|timeout|timed out/i.test(detail)) {
        return `Connection timed out — check the host, port and TLS mode (587 needs STARTTLS, 465 needs implicit TLS). (${detail})`;
    }
    if (/wrong version number|ssl|tls|STARTTLS/i.test(detail)) {
        return `Wrong port or TLS mode — use port 587 with STARTTLS or port 465 with implicit TLS. (${detail})`;
    }
    return `SMTP failed — ${detail}`;
}

/** Build the real SMTP transporter: implicit TLS only on 465, STARTTLS
 * elsewhere, and a 10-second limit on connect/greet/socket. */
export function createSmtpTransport(config: SmtpConfig): MailTransport {
    const transporter = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.port === 465,
        requireTLS: config.port !== 465,
        connectionTimeout: SMTP_TIMEOUT_MS,
        greetingTimeout: SMTP_TIMEOUT_MS,
        socketTimeout: SMTP_TIMEOUT_MS,
        auth: { user: config.user, pass: config.pass },
    });
    return {
        verify: async () => { await transporter.verify(); },
        sendMail: async (options) => await transporter.sendMail(options) as MailInfo,
    };
}

/** Verify the SMTP connection/login before sending a test message. */
export async function verifySmtp(options: { transporterFactory?: TransporterFactory } = {}): Promise<
    { ok: true } | { ok: false; error: string }
> {
    const config = getSmtpConfig();
    if ('error' in config) return { ok: false, error: config.error };
    const factory = options.transporterFactory ?? createSmtpTransport;
    try {
        await factory(config).verify();
        return { ok: true };
    } catch (error) {
        return { ok: false, error: explainSmtpError(error) };
    }
}

/** Send one email through the configured SMTP server. The optional factory
 * exists only for tests; production always uses createSmtpTransport. */
export async function sendMail(
    input: MailerSendInput,
    options: { transporterFactory?: TransporterFactory } = {},
): Promise<MailerSendResult> {
    const config = getSmtpConfig();
    if ('error' in config) return { ok: false, error: config.error, response: '' };

    const factory = options.transporterFactory ?? createSmtpTransport;
    const mailOptions: MailOptions = {
        from: `${MAILER_FROM_NAME} <${config.from}>`,
        to: normalizeRecipient(input.to),
        subject: input.subject,
        text: input.text,
        html: htmlOrFallback(input.text, input.html),
    };

    try {
        const info = await factory(config).sendMail(mailOptions);
        const response = safeProviderText(info.response);
        const rejected = (info.rejected ?? []).map((entry) => emailAddressOf(entry));
        if (!isAcceptedByProvider(info, mailOptions.to)) {
            return {
                ok: false,
                error: `Recipient was not accepted (rejected: ${rejected.length}). Check the address and the mail provider's logs.`,
                response,
            };
        }
        return {
            ok: true,
            messageId: typeof info.messageId === 'string' ? info.messageId.slice(0, 200) : '',
            response,
            accepted: (info.accepted ?? []).map((entry) => emailAddressOf(entry)),
            rejected,
        };
    } catch (error) {
        return { ok: false, error: explainSmtpError(error), response: '' };
    }
}
