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
