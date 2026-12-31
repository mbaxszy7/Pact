import type { IncomingMessage, ServerResponse } from 'node:http'

import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'

const APP_SHELL_CSP =
  "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.txt': 'text/plain; charset=utf-8',
}

// Check the raw path before a URL parser can normalize away traversal segments.
export function requestPath(url: string | undefined): string | undefined {
  if (!url?.startsWith('/') || /[\0\\]/u.test(url)) return undefined
  try {
    const path = decodeURIComponent(url.split('?', 1)[0]!)
    if (
      path.startsWith('//') ||
      /[\p{Cc}\\]/u.test(path) ||
      path.split('/').some((segment) => segment.startsWith('.'))
    )
      return undefined
    return path
  } catch {
    return undefined
  }
}

function setHeaders(res: ServerResponse, path: string): void {
  const extension = extname(path).toLowerCase()
  res.setHeader('Content-Type', contentTypes[extension] ?? 'application/octet-stream')
  if (path === '/sw.js') {
    res.setHeader('Service-Worker-Allowed', '/')
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
  } else if (extension === '.html') {
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Content-Security-Policy', APP_SHELL_CSP)
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  } else {
    if (extension === '.svg') {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      )
    }
    res.setHeader(
      'Cache-Control',
      path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    )
  }
}

async function resolveAsset(root: string, path: string): Promise<string | undefined> {
  try {
    return await realpath(resolve(root, '.' + path))
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return undefined
    throw error
  }
}

export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  staticRoot: Promise<string>,
  path: string,
): Promise<void> {
  try {
    const root = await staticRoot
    if (path === '/') path = '/index.html'
    let file = await resolveAsset(root, path)
    if (!file && !extname(path) && req.headers.accept?.includes('text/html')) {
      path = '/index.html'
      file = await resolveAsset(root, path)
    }
    if (!file) {
      res.writeHead(404).end()
      return
    }
    const local = relative(root, file)
    if (!local || isAbsolute(local) || local.split(/[/\\]/u).some((part) => part.startsWith('.'))) {
      res.writeHead(403).end()
      return
    }

    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) {
        res.writeHead(404).end()
        return
      }
      setHeaders(res, path)
      res.setHeader('Content-Length', stat.size)
      if (req.method === 'HEAD') res.end()
      else await pipeline(handle.createReadStream({ autoClose: false }), res)
    } finally {
      await handle.close()
    }
  } catch {
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.removeHeader('Content-Length')
    res.removeHeader('Content-Type')
    res.setHeader('Cache-Control', 'no-store')
    res.writeHead(404).end()
  }
}
