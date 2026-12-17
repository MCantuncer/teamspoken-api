import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { shareTags, withShareTags } from '../src/routes/share.ts'
import { as, call, invite, join, setup } from './helpers.ts'

const SHELL = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Speik</title>
    <!-- share -->
    <meta property="og:title" content="Speik" />
    <!-- /share -->
  </head>
  <body><div id="root"></div></body>
</html>`

/** A tiny 8 by 8 WebP, as the web app uploads channel icons. */
const WEBP = Buffer.from(
  'UklGRjoAAABXRUJQVlA4IC4AAADwAQCdASoIAAgAAUAmJaACdLoB+AAEyAAA/q4X/zYEDND6YP/SbPE2eJs+OYAA',
  'base64',
)

const isJpeg = (bytes: Buffer) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff

/** The web container, as the API sees it: the app's page with its security headers. */
async function webServer(t: { after: (fn: () => Promise<void>) => void }) {
  const server = createServer((request, response) => {
    // Like the web server: `/` is the landing page for a visitor with no session, so the API asks
    // for the app shell by its file name.
    if (request.url !== '/index.html') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy': "default-src 'self'",
      'x-frame-options': 'DENY',
    })
    response.end(SHELL)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise<void>((done) => server.close(() => done())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function withInvite(t: Parameters<typeof setup>[0]) {
  const app = await setup(t, { WEB_URL: await webServer(t) })
  const owner = await join(app, app.ownerCode, 'Owner')
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, {
    name: 'Weekend <crew>',
  })
  return { app, owner, code: await invite(app, owner.session, app.channelId) }
}

const ogImage = (html: string) => /property="og:image" content="([^"]+)"/.exec(html)?.[1]

test('the share tags replace the page’s own and its title, escaped', () => {
  const html = withShareTags(
    SHELL,
    shareTags({
      title: 'Join A "B" on Speik',
      description: 'd',
      image: 'https://x/card.jpg',
      imageAlt: 'a',
      url: 'https://x/invite/c',
    }),
  )
  assert.equal(html.match(/<title>/g)?.length, 1)
  assert.match(html, /<title>Join A &quot;B&quot; on Speik<\/title>/)
  assert.equal(html.match(/og:title/g)?.length, 1)
  assert.match(html, /<meta property="og:image" content="https:\/\/x\/card.jpg" \/>/)
  assert.match(html, /<meta name="twitter:card" content="summary_large_image" \/>/)
})

test('an invite page names the channel and points at its card; the web app’s headers stay', async (t) => {
  const { app, code } = await withInvite(t)
  const res = await app.inject({ method: 'GET', url: `/api/pages/invite/${code}` })
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'] as string, /^text\/html/)
  assert.equal(res.headers['cache-control'], 'no-cache')
  assert.equal(res.headers['content-security-policy'], "default-src 'self'")
  assert.equal(res.headers['x-frame-options'], 'DENY')
  assert.match(res.body, /<title>Join Weekend &lt;crew&gt; on Speik<\/title>/)
  assert.match(res.body, /<div id="root"><\/div>/)
  assert.match(res.body, /name="robots" content="noindex"/)
  const image = ogImage(res.body)
  assert.match(
    image ?? '',
    new RegExp(`^http://localhost:5173/api/invites/${code}/card\\.jpg\\?v=[\\w-]{10}$`),
  )
})

test('a used up or unknown invite gets the page as it is, saying nothing about the channel', async (t) => {
  const { app } = await withInvite(t)
  const res = await app.inject({ method: 'GET', url: '/api/pages/invite/nope' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body, SHELL)
})

test('without WEB_URL the invite page is not served here', async (t) => {
  const app = await setup(t)
  assert.equal(
    (await app.inject({ method: 'GET', url: `/api/pages/invite/${app.ownerCode}` })).statusCode,
    404,
  )
})

test('cards are JPEGs at 1200 by 630, small enough for WhatsApp; a new name is a new card', async (t) => {
  const { app, owner, code } = await withInvite(t)
  const home = await app.inject({ method: 'GET', url: '/api/cards/home.jpg' })
  assert.equal(home.statusCode, 200)
  assert.equal(home.headers['content-type'], 'image/jpeg')
  assert.ok(isJpeg(home.rawPayload))
  assert.ok(home.rawPayload.byteLength < 300 * 1024, `${home.rawPayload.byteLength} bytes`)

  const card = await app.inject({ method: 'GET', url: `/api/invites/${code}/card.jpg` })
  assert.equal(card.statusCode, 200)
  assert.ok(isJpeg(card.rawPayload))
  assert.equal(card.headers['cache-control'], 'public, max-age=3600')
  assert.notDeepEqual(card.rawPayload, home.rawPayload)

  const before = ogImage(
    (await app.inject({ method: 'GET', url: `/api/pages/invite/${code}` })).body,
  )
  await call(app, owner.session, 'PATCH', `/api/channels/${app.channelId}`, { name: 'Night shift' })
  const after = ogImage(
    (await app.inject({ method: 'GET', url: `/api/pages/invite/${code}` })).body,
  )
  assert.notEqual(after, before)

  // An invite that no longer works shows the plain card, briefly cached.
  const gone = await app.inject({ method: 'GET', url: '/api/invites/nope/card.jpg' })
  assert.deepEqual(gone.rawPayload, home.rawPayload)
  assert.equal(gone.headers['cache-control'], 'public, max-age=300')
})

test('a channel’s WebP icon is drawn on its card', async (t) => {
  const { app, owner, code } = await withInvite(t)
  const plain = await app.inject({ method: 'GET', url: `/api/invites/${code}/card.jpg` })
  const put = await app.inject({
    method: 'PUT',
    url: `/api/channels/${app.channelId}/icon`,
    ...as(owner.session),
    headers: { 'content-type': 'image/webp' },
    payload: WEBP,
  })
  assert.equal(put.statusCode, 200, put.body)
  const withIcon = await app.inject({ method: 'GET', url: `/api/invites/${code}/card.jpg` })
  assert.equal(withIcon.statusCode, 200)
  assert.notDeepEqual(withIcon.rawPayload, plain.rawPayload)
})
