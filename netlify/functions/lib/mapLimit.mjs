/**
 * 목록을 동시에 최대 limit개씩 처리한다. 결과 순서는 입력 순서와 같다.
 * 하나라도 던지면 전체가 던진다 — 샤드 읽기 실패를 삼키면 데이터 유실로 이어진다.
 * 이때 새 항목은 시작하지 않고 진행 중이던 것만 끝낸 뒤 던진다. 호출자가 실패로
 * 처리한 뒤에 뒤에서 쓰기가 계속되면 안 된다.
 */
export async function mapLimit(list, limit, fn) {
  const out = new Array(list.length)
  let next = 0
  let failure = null
  const worker = async () => {
    while (!failure && next < list.length) {
      const i = next++
      try {
        out[i] = await fn(list[i], i)
      } catch (e) {
        failure ||= { error: e }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker))
  if (failure) throw failure.error
  return out
}
