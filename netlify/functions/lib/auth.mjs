import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * X-Refresh-Token 헤더가 REFRESH_TOKEN과 같은지 상수 시간으로 비교한다.
 * 길이가 다르면 timingSafeEqual이 예외를 던지므로, 해시를 떠서 항상 같은 길이로 맞춘다.
 */
export function hasValidToken(req) {
  const expected = process.env.REFRESH_TOKEN || ''
  if (!expected) return false
  const hash = (v) => createHash('sha256').update(String(v)).digest()
  return timingSafeEqual(hash(req.headers.get('x-refresh-token') || ''), hash(expected))
}
