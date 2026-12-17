import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { getChannel, getChannelIcon } from '../db/channels.ts'
import { findUsableInvite } from '../db/invites.ts'
import { AppError, parse } from '../errors.ts'
import { CARD_HEIGHT, CARD_WIDTH } from '../share/card.ts'
import { type CardChannel, CardRenderer } from '../share/cards.ts'

/**
 * Link previews. Apps that unfurl a shared link (WhatsApp, iMessage, Telegram, Slack, Discord, X)
 * read the page's Open Graph tags without running any script, so an invite link's tags are written
 * here, on the server: the web app's own page with the invite's title, description and card.
 */

const codeParams = z.object({ code: z.string().min(1).max(128) })

/** Response headers of the web app's page that this copy of it keeps. */
const SHELL_HEADERS = [
  'content-security-policy',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'permissions-policy',
] as const

const SHELL_TTL_MS = 30_000

const escapeHtml = (text: string) =>
  text.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  )

type Share = { title: string; description: string; image: string; imageAlt: string; url: string }

/** The tags for one page: Open Graph for most apps, the Twitter card for X. */
export function shareTags(share: Share): string {
  const tags: [string, string, string][] = [
    ['name', 'description', share.description],
    ['name', 'robots', 'noindex'],
    ['property', 'og:type', 'website'],
    ['property', 'og:site_name', 'Speik'],
    ['property', 'og:url', share.url],
    ['property', 'og:title', share.title],
    ['property', 'og:description', share.description],
    ['property', 'og:image', share.image],
    ['property', 'og:image:type', 'image/jpeg'],
    ['property', 'og:image:width', String(CARD_WIDTH)],
    ['property', 'og:image:height', String(CARD_HEIGHT)],
    ['property', 'og:image:alt', share.imageAlt],
    ['name', 'twitter:card', 'summary_large_image'],
  ]
  return [
    `<title>${escapeHtml(share.title)}</title>`,
    ...tags.map(([key, name, value]) => `<meta ${key}="${name}" content="${escapeHtml(value)}" />`),
  ].join('\n    ')
}

/**
 * The web app's page with its share tags swapped for these. The page marks its own (the home
 * card's) between `<!-- share -->` and `<!-- /share -->`; the title goes too, so there is one.
 */
export function withShareTags(shell: string, tags: string): string {
  const marked = /<!-- share -->[\s\S]*?<!-- \/share -->/
  const page = shell.replace(/<title>[\s\S]*?<\/title>\s*/i, '')
  const block = `<!-- share -->\n    ${tags}\n    <!-- /share -->`
  return marked.test(page)
    ? page.replace(marked, block)
    : page.replace(/<\/head>/i, `    ${block}\n  </head>`)
}

function sendCard(reply: FastifyReply, bytes: Buffer, maxAge: number) {
  return reply
    .header('Content-Type', 'image/jpeg')
    .header('Content-Length', String(bytes.byteLength))
    .header('X-Content-Type-Options', 'nosniff')
    .header('Cache-Control', `public, max-age=${maxAge}`)
    .send(bytes)
}

export async function shareRoutes(app: FastifyInstance) {
  const { db, config } = app
  const cards = new CardRenderer()
  app.addHook('onClose', () => cards.close())

  let shell: { at: number; html: string; headers: Record<string, string> } | undefined

  /**
   * The web app's page, fetched from the web container and kept for half a minute. Asked for by
   * file name: the web server answers `/` with the pre-rendered landing page for visitors with no
   * session cookie, as this request is.
   */
  async function loadShell() {
    if (shell && Date.now() - shell.at < SHELL_TTL_MS) return shell
    if (!config.WEB_URL) throw new AppError(404, 'not_found', 'Page not found')
    const response = await fetch(`${config.WEB_URL}/index.html`, {
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new AppError(502, 'web_unavailable', 'The web app did not answer')
    const headers: Record<string, string> = {}
    for (const name of SHELL_HEADERS) {
      const value = response.headers.get(name)
      if (value) headers[name] = value
    }
    shell = { at: Date.now(), html: await response.text(), headers }
    return shell
  }

  /** The channel an invite shows, or undefined when the invite is unknown, expired or used up. */
  function invitedChannel(code: string): CardChannel | undefined {
    const invite = findUsableInvite(db, code)
    const channel = invite && getChannel(db, invite.channel_id)
    if (!channel) return undefined
    const icon = app.files ? getChannelIcon(db, channel.id) : undefined
    return {
      id: channel.id,
      name: channel.name,
      initials: channel.initials,
      color: channel.color,
      iconKey: icon?.key ?? null,
    }
  }

  app.get('/cards/home.jpg', async (_request, reply) => sendCard(reply, await cards.home(), 86_400))

  /** An invite's card; a link that no longer works gets the plain Speik card, which says nothing about it. */
  app.get(
    '/invites/:code/card.jpg',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const { code } = parse(codeParams, request.params)
      const channel = invitedChannel(code)
      if (!channel) return sendCard(reply, await cards.home(), 300)
      const bytes = await cards.invite(channel, async () => {
        const icon = getChannelIcon(db, channel.id)
        const data = icon && app.files ? await app.files.get(icon.key) : null
        return icon && data ? { mime: icon.mime, bytes: data } : null
      })
      return sendCard(reply, bytes, 3600)
    },
  )

  /**
   * The page at /invite/:code (Caddy sends it here). The same app as every other page; for a usable
   * invite, its tags name the channel and show its card.
   */
  app.get(
    '/pages/invite/:code',
    { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const { code } = parse(codeParams, request.params)
      const page = await loadShell()
      const channel = invitedChannel(code)
      const url = `${config.PUBLIC_URL}/invite/${encodeURIComponent(code)}`
      const html = channel
        ? withShareTags(
            page.html,
            shareTags({
              title: `Join ${channel.name} on Speik`,
              description:
                'You’re invited to a channel on Speik. Voice, chat and screen share, free in your browser.',
              image: `${config.PUBLIC_URL}/api/invites/${encodeURIComponent(code)}/card.jpg?v=${CardRenderer.version(channel)}`,
              imageAlt: `${channel.name} on Speik`,
              url,
            }),
          )
        : page.html
      return reply
        .headers(page.headers)
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Cache-Control', 'no-cache')
        .send(html)
    },
  )
}
