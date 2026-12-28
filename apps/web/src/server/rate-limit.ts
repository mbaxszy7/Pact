import type { IncomingMessage } from 'node:http'

import { isIP, SocketAddress } from 'node:net'

export function normalizeIpAddress(raw: string | undefined): string {
  let ip = raw?.trim() ?? ''
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1)
  if (ip.includes(':')) ip = ip.replace(/%[A-Za-z0-9_.-]+$/u, '')
  if (ip.includes('%')) return ''
  const family = isIP(ip)
  if (family === 4) return ip
  if (family !== 6) return ''
  const normalized = new SocketAddress({ address: ip, family: 'ipv6' }).address
  return normalized.replace(/^::ffff:(?=\d+\.)/u, '')
}

export function isLoopbackIp(ip: string): boolean {
  return ip === '::1' || (ip.startsWith('127.') && isIP(ip) === 4)
}

export function extractClientIp(
  req: Pick<IncomingMessage, 'socket' | 'headers'>,
  trustedProxyIps: ReadonlySet<string>,
  capturedRemoteIp?: string,
): string {
  const peer = capturedRemoteIp ?? normalizeIpAddress(req.socket.remoteAddress)
  if (!peer || !trustedProxyIps.has(peer)) return peer
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded !== 'string') return peer
  const hops = forwarded.split(',')
  for (let i = hops.length - 1; i >= 0; i--) {
    const ip = normalizeIpAddress(hops[i])
    if (!ip) return peer
    if (!trustedProxyIps.has(ip)) return ip
  }
  return peer
}

function subnet(ip: string): string {
  if (!ip.includes(':')) return ip.split('.').slice(0, 3).join('.')
  const [prefix, suffix] = ip.split('::')
  const left = prefix ? prefix.split(':') : []
  const right = suffix ? suffix.split(':') : []
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  return groups.slice(0, 4).join(':')
}

const WINDOW_MS = 15 * 60_000
const IP_LIMIT = 5
const SUBNET_LIMIT = 15
const GLOBAL_LIMIT = 40
type Failures = Map<string, number[]>
type Blocked = { allowed: false; retryAfterSeconds: number }

function prune(times: number[], now: number): void {
  while (times.length && now - times[0]! >= WINDOW_MS) times.shift()
}

function append(times: number[], limit: number, now: number): void {
  prune(times, now)
  if (times.length === limit) times.shift()
  times.push(now)
}

function record(map: Failures, key: string, cap: number, limit: number, now: number): void {
  let times = map.get(key)
  if (!times) {
    if (map.size >= cap) {
      for (const [id, failures] of map) {
        if (!failures.length || now - failures[failures.length - 1]! >= WINDOW_MS) map.delete(id)
      }
      if (map.size >= cap) map.delete(map.keys().next().value!)
    }
    times = []
    map.set(key, times)
  }
  append(times, limit, now)
}

function retryAt(times: number[] | undefined, limit: number, now: number, inFlight = 0): number {
  if (times) prune(times, now)
  if ((times?.length ?? 0) + inFlight < limit) return 0
  return times?.length ? times[0]! + WINDOW_MS : now + 1000
}

function adjust(map: Map<string, number>, key: string, delta: 1 | -1): void {
  const count = (map.get(key) ?? 0) + delta
  if (count === 0) map.delete(key)
  else map.set(key, count)
}

export class LoginRateLimiter {
  private readonly ips: Failures = new Map()
  private readonly subnets: Failures = new Map()
  private readonly global: number[] = []
  // The global reservation limit bounds both maps, independent of failure-window eviction.
  private readonly activeIps = new Map<string, number>()
  private readonly activeSubnets = new Map<string, number>()
  private active = 0

  checkAllowed(ip: string, now = Date.now()): { allowed: true } | Blocked {
    const address = normalizeIpAddress(ip)
    const network = subnet(address)
    const until = Math.max(
      retryAt(this.ips.get(address), IP_LIMIT, now, this.activeIps.get(address)),
      retryAt(this.subnets.get(network), SUBNET_LIMIT, now, this.activeSubnets.get(network)),
      retryAt(this.global, GLOBAL_LIMIT, now, this.active),
    )
    return until > now
      ? { allowed: false, retryAfterSeconds: Math.ceil((until - now) / 1000) }
      : { allowed: true }
  }

  tryAcquire(
    ip: string,
    now = Date.now(),
  ): { allowed: true; release(failed: boolean, releaseNow?: number): void } | Blocked {
    const decision = this.checkAllowed(ip, now)
    if (!decision.allowed) return decision
    const address = normalizeIpAddress(ip)
    const network = subnet(address)
    adjust(this.activeIps, address, 1)
    adjust(this.activeSubnets, network, 1)
    this.active++
    let released = false
    return {
      allowed: true,
      release: (failed, releaseNow = Date.now()) => {
        if (released) return
        released = true
        adjust(this.activeIps, address, -1)
        adjust(this.activeSubnets, network, -1)
        this.active--
        if (failed) this.recordFailure(address, releaseNow)
      },
    }
  }

  recordFailure(ip: string, now = Date.now()): void {
    const address = normalizeIpAddress(ip)
    record(this.ips, address, 4096, IP_LIMIT, now)
    record(this.subnets, subnet(address), 2048, SUBNET_LIMIT, now)
    append(this.global, GLOBAL_LIMIT, now)
  }
}
