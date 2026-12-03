import type { FaultMode, StepType } from '../api/types'

/** Имитатор одного поставщика. Брони идемпотентны по requestId. Реальных броней и платежей нет. */

export interface Res {
  requestId: string
  tripId: string
  status: 'CONFIRMED' | 'REJECTED' | 'PENDING' | 'CANCELLED'
  bookingRef: string | null
  reason: string | null
  /** для ambiguous / slow: момент, когда «в обработке» превращается в CONFIRMED */
  confirmAt?: number
}

export type BookResult =
  | { kind: 'CONFIRMED'; ref: string }
  | { kind: 'REJECTED'; reason: string }
  | { kind: 'UNKNOWN'; reason: string }
  | { kind: 'ERROR'; reason: string }
  | { kind: 'NOT_FOUND' }

export type CheckResult =
  | { kind: 'CONFIRMED'; ref: string }
  | { kind: 'REJECTED'; reason: string }
  | { kind: 'UNKNOWN'; reason: string }
  | { kind: 'CANCELLED' }
  | { kind: 'NOT_FOUND' }

export interface Clock {
  sleep(ms: number): Promise<void>
  now(): number
  /** множитель времени: 1 — как на показе, 0.01 — для тестов */
  scale: number
}

const PREFIX: Record<StepType, string> = { flight: 'FL', hotel: 'HT', insurance: 'IN', transfer: 'TR' }
const BOOK_MODES: FaultMode[] = ['reject', 'timeout', 'error500', 'ambiguous', 'slow']

export class SupplierSim {
  fault: { mode: FaultMode; count: number } = { mode: 'ok', count: 0 }
  res = new Map<string, Res>()
  private seq = 1000

  constructor(public type: StepType) {}

  setFault(mode: FaultMode, count: number) {
    this.fault = mode === 'ok' ? { mode: 'ok', count: 0 } : { mode, count }
  }

  /** Взять сбой для ближайшего вызова: count уменьшается, -1 — пока не выключат. */
  private take(forCancel: boolean): FaultMode {
    const { mode, count } = this.fault
    const applies = forCancel ? mode === 'cancel_error' : BOOK_MODES.includes(mode)
    if (!applies || count === 0) return 'ok'
    if (count > 0) {
      this.fault.count -= 1
      if (this.fault.count === 0) this.fault = { mode: 'ok', count: 0 }
    }
    return mode
  }

  private newRef() {
    return `${PREFIX[this.type]}-${++this.seq}`
  }

  private refresh(r: Res, clock: Clock) {
    if (r.status === 'PENDING' && r.confirmAt !== undefined && clock.now() >= r.confirmAt) {
      r.status = 'CONFIRMED'
    }
  }

  async book(requestId: string, tripId: string, clock: Clock): Promise<BookResult> {
    const T = clock.scale
    const existing = this.res.get(requestId)
    if (existing) {
      // тот же requestId — это повтор: возвращаем то, что уже решено, брони не плодим
      return this.view(existing, clock) as BookResult
    }
    const mode = this.take(false)
    await clock.sleep(1500 * T)

    const create = (status: Res['status'], extra: Partial<Res> = {}): Res => {
      const r: Res = { requestId, tripId, status, bookingRef: null, reason: null, ...extra }
      this.res.set(requestId, r)
      return r
    }

    switch (mode) {
      case 'reject':
        create('REJECTED', { reason: 'NO_AVAILABILITY' })
        return { kind: 'REJECTED', reason: 'NO_AVAILABILITY' }
      case 'error500':
        return { kind: 'ERROR', reason: '500' } // брони нет
      case 'timeout': {
        create('CONFIRMED', { bookingRef: this.newRef() }) // бронь создана, ответ придёт через 10 с
        await clock.sleep(3000 * T) // оркестратор ждёт 3 с и сдаётся
        return { kind: 'UNKNOWN', reason: 'timeout' }
      }
      case 'ambiguous':
        create('PENDING', { bookingRef: this.newRef(), confirmAt: clock.now() + 3000 * T })
        return { kind: 'UNKNOWN', reason: 'processing' }
      case 'slow': {
        const r = create('PENDING', { bookingRef: this.newRef(), confirmAt: clock.now() + 2000 * T })
        await clock.sleep(2000 * T)
        this.refresh(r, clock)
        return { kind: 'CONFIRMED', ref: r.bookingRef! }
      }
      default: {
        const r = create('CONFIRMED', { bookingRef: this.newRef() })
        return { kind: 'CONFIRMED', ref: r.bookingRef! }
      }
    }
  }

  async check(requestId: string, clock: Clock): Promise<CheckResult> {
    await clock.sleep(500 * clock.scale)
    const r = this.res.get(requestId)
    if (!r) return { kind: 'NOT_FOUND' }
    return this.view(r, clock)
  }

  /** Идемпотентная отмена. cancel_error — поставщик отвечает 500. */
  async cancel(requestId: string, clock: Clock): Promise<'CANCELLED' | 'NOT_FOUND'> {
    const mode = this.take(true)
    await clock.sleep(900 * clock.scale)
    if (mode === 'cancel_error') throw new Error('500')
    const r = this.res.get(requestId)
    if (!r) return 'NOT_FOUND'
    if (r.status !== 'REJECTED') r.status = 'CANCELLED'
    return 'CANCELLED'
  }

  private view(r: Res, clock: Clock): CheckResult {
    this.refresh(r, clock)
    switch (r.status) {
      case 'CONFIRMED':
        return { kind: 'CONFIRMED', ref: r.bookingRef! }
      case 'REJECTED':
        return { kind: 'REJECTED', reason: r.reason ?? 'REJECTED' }
      case 'CANCELLED':
        return { kind: 'CANCELLED' }
      default:
        return { kind: 'UNKNOWN', reason: 'processing' }
    }
  }

  reservations(): Res[] {
    return [...this.res.values()]
  }
}
