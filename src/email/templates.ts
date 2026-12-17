import type { Email } from './mailer.ts'

/*
 * Speik's transactional emails: one layout, one message, one link.
 *
 * Email HTML is its own world. Gmail, Outlook and Apple Mail each keep a different subset of CSS,
 * so the layout is tables with inline styles, and the <style> block only adds what can safely be
 * lost: dark mode, phone padding and link colours. Light is the default, because Gmail on the web
 * and Outlook on Windows never apply a dark media query; Apple Mail, iOS Mail and Outlook on the
 * web and Mac do, and Gmail's apps invert the light design on their own.
 */

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace"

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

type Letter = {
  to: string
  nickname: string
  subject: string
  /** The few words in the inbox list after the subject. */
  preview: string
  title: string
  lead: string
  button: string
  url: string
  /** Small print under the button: how long the link works, what to do if it was not you. */
  notes: string[]
  /** Why this person got the email, at the very bottom. */
  reason: string
}

const STYLE = `
:root { color-scheme: light dark; supported-color-schemes: light dark; }
body { margin: 0; padding: 0; width: 100% !important; -webkit-text-size-adjust: 100%; }
a { color: #0f766e; }
.sp-link a { color: #52525b !important; text-decoration: none; }
@media (max-width: 520px) {
  .sp-outer { padding: 24px 12px !important; }
  .sp-card { padding: 32px 24px !important; }
  .sp-title { font-size: 22px !important; line-height: 28px !important; }
}
@media (prefers-color-scheme: dark) {
  .sp-bg { background: #0b0b0c !important; }
  .sp-card { background: #131316 !important; border-color: #232327 !important; border-top-color: #2e2e33 !important; }
  .sp-text { color: #ededef !important; }
  .sp-soft { color: #c9c9ce !important; }
  .sp-faint { color: #85858d !important; }
  .sp-rule { border-top-color: #232327 !important; }
  .sp-link, .sp-link a { color: #a1a1a8 !important; }
  .sp-foot a { color: #a1a1a8 !important; }
}
[data-ogsc] .sp-bg { background: #0b0b0c !important; }
[data-ogsc] .sp-card { background: #131316 !important; border-color: #232327 !important; }
[data-ogsc] .sp-text { color: #ededef !important; }
[data-ogsc] .sp-soft { color: #c9c9ce !important; }
[data-ogsc] .sp-link a, [data-ogsc] .sp-foot a { color: #a1a1a8 !important; }
[data-ogsc] .sp-faint { color: #85858d !important; }
`

/** The wordmark: the name in type and the app's accent as a dot, so it shows with images off. */
const wordmark = (site: string) =>
  `<a href="${escapeHtml(site)}" style="text-decoration:none;font-family:${FONT};font-size:19px;line-height:24px;font-weight:700;letter-spacing:-0.4px;color:#0b0b0c" class="sp-text"><span class="sp-text" style="color:#0b0b0c">Speik</span><span style="color:#14b8a6">.</span></a>`

/** A button built from a table cell, so Outlook on Windows keeps its colour and padding. */
const button = (
  label: string,
  url: string,
) => `<table role="presentation" border="0" cellspacing="0" cellpadding="0" style="border-collapse:separate">
<tr><td align="center" bgcolor="#4fe3c1" style="border-radius:999px;background:#4fe3c1">
<!--[if mso]><table role="presentation" border="0" cellspacing="0" cellpadding="0"><tr><td style="padding:12px 26px"><![endif]-->
<a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;padding:12px 26px;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:#0b0b0c;text-decoration:none;border-radius:999px;mso-padding-alt:0">${escapeHtml(label)}</a>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>`

function html(letter: Letter, site: string, host: string) {
  const { subject, preview, title, nickname, lead, url, notes, reason } = letter
  const p = (text: string, extra = '') =>
    `<p class="sp-soft" style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:24px;color:#3f3f46${extra}">${text}</p>`
  return `<!doctype html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>${STYLE}</style>
</head>
<body class="sp-bg" style="margin:0;padding:0;background:#f4f4f5">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#f4f4f5;opacity:0">${escapeHtml(preview)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" class="sp-bg" bgcolor="#f4f4f5" style="background:#f4f4f5">
<tr><td align="center" class="sp-outer" style="padding:48px 16px">
<!--[if mso]><table role="presentation" width="480" border="0" cellspacing="0" cellpadding="0"><tr><td><![endif]-->
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:480px">
<tr><td style="padding:0 4px 20px">${wordmark(site)}</td></tr>
<tr><td class="sp-card" bgcolor="#ffffff" style="background:#ffffff;border:1px solid #e4e4e7;border-radius:16px;padding:40px">
<h1 class="sp-title sp-text" style="margin:0 0 20px;font-family:${FONT};font-size:24px;line-height:30px;font-weight:600;letter-spacing:-0.4px;color:#0b0b0c">${escapeHtml(title)}</h1>
${p(`Hi ${escapeHtml(nickname)},`)}
${p(escapeHtml(lead), ';margin-bottom:28px')}
${button(letter.button, url)}
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0"><tr><td height="28" style="height:28px;font-size:0;line-height:0">&nbsp;</td></tr></table>
${notes.map((note) => `<p class="sp-faint" style="margin:0 0 8px;font-family:${FONT};font-size:13px;line-height:20px;color:#71717a">${escapeHtml(note)}</p>`).join('\n')}
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0"><tr><td class="sp-rule" style="padding-top:20px;border-top:1px solid #e4e4e7;font-size:0;line-height:0">&nbsp;</td></tr></table>
<p class="sp-faint" style="margin:0 0 6px;font-family:${FONT};font-size:12px;line-height:18px;color:#71717a">If the button does not work, paste this link into your browser:</p>
<p class="sp-link" style="margin:0;font-family:${MONO};font-size:12px;line-height:18px;color:#52525b;word-break:break-all"><a href="${escapeHtml(url)}" target="_blank" style="color:#52525b;text-decoration:none">${escapeHtml(url)}</a></p>
</td></tr>
<tr><td class="sp-foot" style="padding:24px 4px 0">
<p class="sp-faint" style="margin:0 0 4px;font-family:${FONT};font-size:12px;line-height:18px;color:#71717a">${escapeHtml(reason)}</p>
<p class="sp-faint" style="margin:0;font-family:${FONT};font-size:12px;line-height:18px;color:#71717a">Sent by <a href="${escapeHtml(site)}" style="color:#52525b;text-decoration:none">${escapeHtml(host)}</a>. Replies to this address are not read.</p>
</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`
}

function text(letter: Letter, host: string) {
  return [
    `Hi ${letter.nickname},`,
    '',
    letter.lead,
    '',
    `${letter.button}:`,
    letter.url,
    '',
    ...letter.notes,
    '',
    '--',
    letter.reason,
    `Sent by ${host}. Replies to this address are not read.`,
  ].join('\n')
}

function letter(letter: Letter): Email {
  const { origin, host } = new URL(letter.url)
  return {
    to: letter.to,
    subject: letter.subject,
    text: text(letter, host),
    html: html(letter, origin, host),
  }
}

export const verificationEmail = (to: string, nickname: string, url: string) =>
  letter({
    to,
    nickname,
    subject: 'Confirm your email for Speik',
    preview: 'One click, so you can always get back into your account.',
    title: 'Confirm your email',
    lead: 'Confirm that this is your email address, so you can get back into Speik if you ever forget your password.',
    button: 'Confirm email',
    url,
    notes: [
      'This link works for 24 hours.',
      'If you did not sign up for Speik, you can ignore this email.',
    ],
    reason: 'You got this email because this address was added to a Speik account.',
  })

export const passwordResetEmail = (to: string, nickname: string, url: string) =>
  letter({
    to,
    nickname,
    subject: 'Reset your Speik password',
    preview: 'Pick a new password. The link works for 30 minutes.',
    title: 'Reset your password',
    lead: 'Someone asked to reset the password of your Speik account. If it was you, pick a new one below.',
    button: 'Reset password',
    url,
    notes: [
      'This link works once, for 30 minutes. Resetting logs you out on every device.',
      'If it was not you, ignore this email. Your password stays as it is.',
    ],
    reason: 'You got this email because a password reset was requested for your Speik account.',
  })

/** The work email's code: no link, six digits to type back into Speik. */
export function workEmailCodeEmail(
  to: string,
  nickname: string,
  code: string,
  site: string,
): Email {
  const { origin, host } = new URL(site)
  const subject = `${code} is your Speik work email code`
  const lines = [
    'Type this code in Speik to use this address as your work email. Work channels show it on your member card.',
  ]
  const notes = [
    'The code works for 15 minutes.',
    'If you did not ask for it, you can ignore this email. Nothing changes.',
  ]
  const reason = 'You got this email because this address was entered as a work email on Speik.'
  const p = (text: string, extra = '') =>
    `<p class="sp-soft" style="margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:24px;color:#3f3f46${extra}">${text}</p>`
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<style>${STYLE}</style>
</head>
<body class="sp-bg" style="margin:0;padding:0;background:#f4f4f5">
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" class="sp-bg" bgcolor="#f4f4f5" style="background:#f4f4f5">
<tr><td align="center" class="sp-outer" style="padding:48px 16px">
<table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:480px">
<tr><td style="padding:0 4px 20px">${wordmark(origin)}</td></tr>
<tr><td class="sp-card" bgcolor="#ffffff" style="background:#ffffff;border:1px solid #e4e4e7;border-radius:16px;padding:40px">
<h1 class="sp-title sp-text" style="margin:0 0 20px;font-family:${FONT};font-size:24px;line-height:30px;font-weight:600;letter-spacing:-0.4px;color:#0b0b0c">Confirm your work email</h1>
${p(`Hi ${escapeHtml(nickname)},`)}
${p(escapeHtml(lines[0] ?? ''), ';margin-bottom:24px')}
<p class="sp-text" style="margin:0 0 28px;font-family:${FONT};font-size:32px;line-height:40px;font-weight:600;letter-spacing:8px;font-variant-numeric:tabular-nums;color:#0b0b0c">${escapeHtml(code)}</p>
${notes.map((note) => `<p class="sp-faint" style="margin:0 0 8px;font-family:${FONT};font-size:13px;line-height:20px;color:#71717a">${escapeHtml(note)}</p>`).join('\n')}
</td></tr>
<tr><td class="sp-foot" style="padding:24px 4px 0">
<p class="sp-faint" style="margin:0 0 4px;font-family:${FONT};font-size:12px;line-height:18px;color:#71717a">${escapeHtml(reason)}</p>
<p class="sp-faint" style="margin:0;font-family:${FONT};font-size:12px;line-height:18px;color:#71717a">Sent by <a href="${escapeHtml(origin)}" style="color:#52525b;text-decoration:none">${escapeHtml(host)}</a>. Replies to this address are not read.</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`
  const text = [
    `Hi ${nickname},`,
    '',
    lines[0],
    '',
    `Your code: ${code}`,
    '',
    ...notes,
    '',
    '--',
    reason,
    `Sent by ${host}. Replies to this address are not read.`,
  ].join('\n')
  return { to, subject, text, html }
}
