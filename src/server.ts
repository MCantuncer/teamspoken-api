import { buildApp } from './app.ts'
import { loadConfig } from './config.ts'
import { syncVoicePresence } from './livekit/sync.ts'

let config: ReturnType<typeof loadConfig>
try {
  config = loadConfig()
} catch (error) {
  console.error((error as Error).message)
  process.exit(1)
}

const app = await buildApp({ config })

syncVoicePresence(config, app.db, app.voice).catch((error: unknown) =>
  app.log.warn({ err: error }, 'could not sync voice presence from LiveKit'),
)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    app.log.info(`${signal} received, shutting down`)
    app
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1))
  })
}

try {
  await app.listen({ port: config.PORT, host: config.HOST })
} catch (error) {
  app.log.fatal({ err: error }, 'failed to start')
  process.exit(1)
}
