/**
 * 목록을 동시에 최대 limit개씩 처리한다. 결과 순서는 입력 순서와 같다.
 * 하나라도 던지면 전체가 던진다 — 샤드 읽기 실패를 삼키면 데이터 유실로 이어진다.
 */
export async function mapLimit(list, limit, fn) {
  const out = new Array(list.length)
  let next = 0
  const worker = async () => {
    while (next < list.length) {
      const i = next++
      out[i] = await fn(list[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker))
  return out
}
