import { createMediaServiceClient } from "@level-insouciant/media-client"

const MEDIA_SERVICE_UNAVAILABLE = "MEDIA_SERVICE_UNAVAILABLE"

export type RemoteMediaServiceConfig = {
  baseUrl: string
  token: string
}

export function getRemoteMediaServiceConfig(): RemoteMediaServiceConfig {
  const baseUrl = process.env.MEDIA_SERVICE_URL?.trim().replace(/\/+$/, "")
  const token = process.env.MEDIA_SERVICE_TOKEN?.trim()

  if (!baseUrl || !token) {
    throw new Error(MEDIA_SERVICE_UNAVAILABLE)
  }

  return { baseUrl, token }
}

export function getRemoteMediaClient() {
  const config = getRemoteMediaServiceConfig()
  return createMediaServiceClient({
    baseUrl: config.baseUrl,
    token: config.token,
  })
}
