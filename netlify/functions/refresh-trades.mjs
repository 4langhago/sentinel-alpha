// 실거래가 일일 수집 — Netlify Scheduled Function
// 매일 WIB(인도네시아) 07:30 = KST 09:30에 백그라운드 수집기를 깨운다.
import { triggerWorker } from './lib/triggerWorker.mjs'

export default () => triggerWorker('trades')

export const config = {
  // Netlify 스케줄은 UTC 기준.
  // WIB(인도네시아 서부, UTC+7) 07:30 = UTC 00:30 = KST 09:30
  schedule: '30 0 * * *',
}
