/**
 * DSH trust fence shared by the browser-facing routes and the media proxy.
 *
 * Every /comfyui/* route goes through the host connection service first. It is
 * NOT loopback-only: this plugin is opened from LAN IPs and domains too, so the
 * fence decides trust and callers only fall back to their own same-origin
 * checks when no connection service is available.
 *
 * 0.3.x surface: connection.authentication.authenticate({headers, method, url})
 * returns a PeerAdmission -- { peer } admits, { rejection: 401|403|503 } rejects.
 * Older hosts (<= 0.2.x) still expose requestRejection({headers}), kept as a
 * compatibility branch; when neither exists, fall back.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { errorMessage, sendJson } from './http.js'

interface FenceConnection {
  requestRejection?: (input: { headers: IncomingMessage['headers'] }) => number | undefined
  authentication?: {
    authenticate?: (input: { headers: IncomingMessage['headers']; method?: string; url?: string }) =>
      { peer?: unknown; rejection?: number } | undefined
  }
}

/** Reject a request the connection service would not admit. Returns false
 * when the service is absent, so the caller keeps its same-origin checks. */
export function fenceReject(ctx: Context, request: IncomingMessage, response: ServerResponse): boolean {
  let conn: FenceConnection | null = null
  try { conn = (ctx.get('connection') as FenceConnection | undefined) ?? null } catch { conn = null }
  const reject = (status: number): boolean => {
    sendJson(response, status, { error: status === 401 ? 'unauthorized' : status === 503 ? 'service unavailable' : 'forbidden' })
    return true
  }
  // Old surface (<= 0.2.x): requestRejection returns a status code or undefined.
  if (conn !== null && typeof conn.requestRejection === 'function') {
    try {
      const rejection = conn.requestRejection({ headers: request.headers })
      if (rejection === undefined) return false
      return reject(typeof rejection === 'number' ? rejection : 403)
    } catch (error) {
      ctx.logger.warn(`comfyui: 信任栅栏出错，按不通过处理：${errorMessage(error)}`)
      return reject(403)
    }
  }
  // New surface (0.3.x): authenticate returns a PeerAdmission.
  const auth = conn?.authentication
  if (auth === undefined || typeof auth.authenticate !== 'function') return false
  try {
    const admission = auth.authenticate({ headers: request.headers, method: request.method, url: request.url })
    if (admission === undefined || admission.peer) return false
    return reject(typeof admission.rejection === 'number' ? admission.rejection : 403)
  } catch (error) {
    ctx.logger.warn(`comfyui: 信任栅栏出错，按不通过处理：${errorMessage(error)}`)
    return reject(403)
  }
}
