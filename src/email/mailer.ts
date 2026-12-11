import type { FastifyBaseLogger } from 'fastify'
import type { Config } from '../config.ts'

export type Email = { to: string; subject: string; text: string; html: string }

/** Sends an email; resolves once the provider has taken it, throws if it refused. */
export type Mailer = { send: (email: Email) => Promise<void> }

/**
 * Resend's HTTP API when RESEND_API_KEY is set. Without it (development) the
 * email is written to the log instead, so a reset link can still be followed.
 */
export function createMailer(config: Config, log: FastifyBaseLogger): Mailer {
  const key = config.RESEND_API_KEY
  if (!key) {
    log.warn('RESEND_API_KEY is not set: emails are written to this log, not sent')
    return {
      send: async (email) => {
        log.info(
          { to: email.to, subject: email.subject },
          `Email not sent (no RESEND_API_KEY):\n${email.text}`,
        )
      },
    }
  }
  const from = config.EMAIL_FROM ?? `Speik <no-reply@${new URL(config.PUBLIC_URL).hostname}>`
  return {
    send: async (email) => {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from, ...email }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) {
        throw new Error(
          `Resend refused the email: ${res.status} ${(await res.text()).slice(0, 300)}`,
        )
      }
    },
  }
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

type Letter = {
  to: string
  nickname: string
  subject: string
  lead: string
  button: string
  url: string
  foot: string
}

/** One message, one link: plain text and simple dark HTML in the app's accent. */
function letter({ to, nickname, subject, lead, button, url, foot }: Letter): Email {
  const text = [`Hi ${nickname},`, '', lead, '', url, '', foot].join('\n')
  const html = `<!doctype html><html><body style="margin:0;padding:32px 16px;background:#0b0b0c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#e8e8ea">
<div style="max-width:420px;margin:0 auto">
<p style="font-size:15px;line-height:22px;margin:0 0 16px">Hi ${escapeHtml(nickname)},</p>
<p style="font-size:15px;line-height:22px;margin:0 0 24px">${escapeHtml(lead)}</p>
<p style="margin:0 0 24px"><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 20px;border-radius:999px;background:#4fe3c1;color:#0b0b0c;font-size:13px;font-weight:600;text-decoration:none">${escapeHtml(button)}</a></p>
<p style="font-size:13px;line-height:20px;margin:0;color:#9a9aa1">${escapeHtml(foot)}</p>
</div></body></html>`
  return { to, subject, text, html }
}

export const verificationEmail = (to: string, nickname: string, url: string) =>
  letter({
    to,
    nickname,
    subject: 'Confirm your email for Speik',
    lead: 'Confirm this is your email, so you can get back into Speik if you ever forget your password.',
    button: 'Confirm email',
    url,
    foot: 'The link works for 24 hours. If you did not join Speik, ignore this email.',
  })

export const passwordResetEmail = (to: string, nickname: string, url: string) =>
  letter({
    to,
    nickname,
    subject: 'Reset your Speik password',
    lead: 'Someone asked to reset the password of your Speik account. If it was you, pick a new one.',
    button: 'Reset password',
    url,
    foot: 'The link works once and for 30 minutes. If it was not you, ignore this email: your password stays as it is.',
  })
