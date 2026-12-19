// 실거래 갱신 한 사이클. 스케줄 수집과 수동 트리거가 **같은 코드**를 쓴다
// (refreshAuctions.mjs와 같은 이유 — 한쪽만 고쳐지는 일을 막는다).
import { getStore } from '@netlify/blobs'
import { collectTrades } from './collect.mjs'
import { progressFrom, mergeWithStored, readShard, writeShardsToStore } from './storage.mjs'
import { ALL_SGG } from './regionCodes.mjs'

/**
 * @param {object} opts
 * @param {string} opts.serviceKey MOLIT_API_KEY
 * @param {number} [opts.months] collectTrades 참고
 * @param {number} [opts.maxCalls]
 * @param {number} [opts.maxSeconds] 수집 단계의 시간 예산. 병합·저장 시간은 별도다.
 * @param {string[]} [opts.sidoFilter]
 * @param {(msg: string) => void} [opts.log]
 */
export async function runTradeRefresh({ serviceKey, months, maxCalls, maxSeconds, sidoFilter, log = () => {} }) {
  // 읽기 실패를 "없음"으로 치면 지역별 진행 기록이 빈 채로 덮여 쓰이므로 던지게 둔다.
  const index = await readShard('index.json', { requireExists: true })

  const { payload, completedSgg, errors, fatal } = await collectTrades({
    serviceKey,
    months,
    maxCalls,
    maxSeconds,
    sidoFilter,
    progress: progressFrom(index),
    knownTypes: Object.keys(index?.type_totals || {}),
    onProgress: log,
  })

  // 키 문제 등 치명적 오류면 기존 데이터를 덮어쓰지 않는다.
  if (fatal) return { ok: false, fatal, ...payload.stats, errors: errors.slice(0, 5) }
  if (payload.items.length === 0) {
    return { ok: false, detail: '수집 0건 — 기존 데이터를 유지합니다.', ...payload.stats, errors: errors.slice(0, 5) }
  }

  // 한 번에 전국을 다 돌지 못하므로 반드시 병합한다. 기존 데이터를 온전히 읽지
  // 못하면 이번 수집분을 버려서라도 저장하지 않는다 — 못 읽은 지역이 사라진다.
  const merged = await mergeWithStored(payload, log, ALL_SGG)
  if (!merged) {
    return {
      ok: false,
      reason: 'merge_check_failed',
      detail: '기존 데이터를 온전히 읽지 못해 저장을 건너뛰었습니다.',
      ...payload.stats,
      errors: errors.slice(0, 5),
    }
  }

  const save = writeShardsToStore(
    getStore('trades'),
    merged,
    {
      // index에서 빠져 있던 지역을 되찾았거나 첫 적재라면 전부 다시 쓴다.
      touched:
        !index || merged.reclaimed
          ? null
          : {
              sggCodes: new Set(payload.items.map((it) => it.sgg_code)),
              sidos: new Set(payload.items.map((it) => it.sido)),
            },
    }
  )
  // 던지면 이번에 쓴 호출 수가 기록되지 않아 같은 날 한도를 넘길 수 있다.
  const shards = await save.catch((e) => e)
  if (shards instanceof Error) {
    return { ok: false, reason: 'save_failed', detail: shards.message, ...payload.stats, errors: errors.slice(0, 5) }
  }

  log(
    `샤드 ${shards}개 저장 — ${payload.stats.deduped}건 수집, 시군구 ${completedSgg.length}곳 완료 ` +
      `(호출 ${payload.stats.calls}회, 실패 ${payload.stats.errors}건, ${payload.stats.elapsed_sec}초` +
      `${payload.stats.stopped ? `, 중단 사유 ${payload.stats.stopped}` : ''})`
  )
  if (errors.length) log(`실패 예시: ${errors.slice(0, 3).join(' | ')}`)

  return { ok: true, shards, total_items: merged.items.length, ...payload.stats, errors: errors.slice(0, 5) }
}
