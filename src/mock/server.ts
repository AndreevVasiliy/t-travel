import {
  ApiError,
  FAULT_MODES,
  NetworkError,
  STEP_ORDER,
  SUPPLIERS,
  type Api,
  type CreateTripResponse,
  type FaultMode,
  type Faults,
  type Reservations,
  type StepType,
  type Supplier,
  type Trip,
  type TripEvent,
  type TripRequest,
  type TripStep,
  type TripSummary,
} from '../api/types'
import { uuid } from '../uuid'
import { SupplierSim, type Clock } from './suppliers'

/**
 * Имитатор бэкенда целиком в браузере: те же эндпоинты, статусы, ошибки и сбои,
 * что в контракте. Нужен как запасной вариант для показа, если настоящий бэк недоступен.
 */

interface Rec {
  trip: Trip
  key: string
  bodyHash: string
  req: TripRequest
  events: TripEvent[]
}

class Crashed extends Error {}

export interface MockOptions {
  timeScale?: number
  sleep?: (ms: number) => Promise<void>
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
  storageKey?: string
  /** сколько API «молчит» после падения оркестратора, мс (до масштаба) */
  downtimeMs?: number
}

const MAX_CANCEL_ATTEMPTS = 5
const MAX_BOOK_ERRORS = 3
const MAX_UNKNOWN_CHECKS = 8

export class MockApi implements Api {
  readonly kind = 'mock' as const
  private recs = new Map<string, Rec>()
  private sup: Record<StepType, SupplierSim> = {
    flight: new SupplierSim('flight'),
    hotel: new SupplierSim('hotel'),
    insurance: new SupplierSim('insurance'),
    transfer: new SupplierSim('transfer'),
  }
  private gen = 0
  private running = new Map<string, number>()
  private down = false
  private clock: Clock
  private storage: MockOptions['storage']
  private storageKey: string
  private downtimeMs: number

  constructor(opts: MockOptions = {}) {
    const scale = opts.timeScale ?? 1
    this.clock = {
      scale,
      now: () => Date.now(),
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    }
    this.storage = opts.storage ?? null
    this.storageKey = opts.storageKey ?? 't-travel:mock:v1'
    this.downtimeMs = opts.downtimeMs ?? 3500
    this.load()
    this.recover()
  }

  // ---------------------------------------------------------------- публичный API

  async createTrip(key: string, body: TripRequest): Promise<CreateTripResponse> {
    this.guard()
    if (!key || key.length < 8 || key.length > 128) {
      throw new ApiError(400, 'Нужен заголовок Idempotency-Key длиной 8–128 символов')
    }
    const bodyHash = stable(body)
    for (const r of this.recs.values()) {
      if (r.key === key) {
        if (r.bodyHash !== bodyHash) throw new ApiError(409, 'Ключ уже использован с другим телом запроса')
        return { tripId: r.trip.tripId, status: r.trip.status, duplicate: true }
      }
    }
    validate(body)

    const now = iso()
    const tripId = uuid()
    const steps: TripStep[] = STEP_ORDER.filter((t) => body[t]).map((type) => ({
      type,
      status: 'PENDING',
      bookingRef: null,
      attempts: 0,
      details: detailsOf(type, body),
      note: null,
      lastError: null,
    }))
    const rec: Rec = {
      trip: {
        tripId,
        status: 'NEW',
        customer: { ...body.customer },
        cancelRequested: false,
        steps,
        createdAt: now,
        updatedAt: now,
      },
      key,
      bodyHash,
      req: JSON.parse(JSON.stringify(body)),
      events: [{ at: now, step: null, event: 'CREATED', details: null }],
    }
    this.recs.set(tripId, rec)
    this.persist()
    this.launch(tripId, (g) => this.drive(rec, g))
    return { tripId, status: 'NEW', duplicate: false }
  }

  async getTrip(id: string): Promise<Trip> {
    this.guard()
    return clone(this.rec(id).trip)
  }

  async getEvents(id: string): Promise<TripEvent[]> {
    this.guard()
    return clone(this.rec(id).events)
  }

  async listTrips(limit = 20): Promise<TripSummary[]> {
    this.guard()
    return [...this.recs.values()]
      .sort((a, b) => b.trip.createdAt.localeCompare(a.trip.createdAt))
      .slice(0, Math.min(limit, 100))
      .map((r) => ({ tripId: r.trip.tripId, idempotencyKey: r.key, status: r.trip.status, createdAt: r.trip.createdAt }))
  }

  async cancelTrip(id: string) {
    this.guard()
    const rec = this.rec(id)
    const t = rec.trip
    if (!['NEW', 'IN_PROGRESS', 'CONFIRMED'].includes(t.status)) {
      throw new ApiError(409, `Отмена недоступна в статусе ${t.status}`)
    }
    t.cancelRequested = true
    t.updatedAt = iso()
    this.persist()
    if (t.status === 'CONFIRMED') {
      this.launch(id, (g) => this.beginCompensation(rec, g))
    }
    return { tripId: id, status: t.status, cancelRequested: true }
  }

  async retryCompensation(id: string) {
    this.guard()
    const rec = this.rec(id)
    if (rec.trip.status !== 'FAILED') {
      throw new ApiError(409, `Повтор отмены доступен только в статусе FAILED, сейчас ${rec.trip.status}`)
    }
    rec.trip.status = 'COMPENSATING'
    rec.trip.updatedAt = iso()
    this.persist()
    this.launch(id, (g) => this.compensate(rec, g))
    return { tripId: id, status: rec.trip.status }
  }

  async getFaults(): Promise<Faults> {
    this.guard()
    return this.faults()
  }

  async setFault(supplier: Supplier, mode: FaultMode, count: number): Promise<Faults> {
    this.guard()
    if (!SUPPLIERS.includes(supplier)) throw new ApiError(422, `supplier: неизвестный поставщик ${supplier}`)
    if (!FAULT_MODES.includes(mode)) throw new ApiError(422, `mode: неизвестный режим ${mode}`)
    this.sup[supplier.toLowerCase() as StepType].setFault(mode, count)
    this.persist()
    return this.faults()
  }

  async resetFaults(): Promise<Faults> {
    this.guard()
    Object.values(this.sup).forEach((s) => s.setFault('ok', 0))
    this.persist()
    return this.faults()
  }

  async getReservations(): Promise<Reservations> {
    this.guard()
    const out = {} as Reservations
    for (const t of STEP_ORDER) {
      const items = this.sup[t].reservations().map((r) => ({
        requestId: r.requestId,
        status: r.status,
        bookingRef: r.bookingRef,
        reason: r.reason,
        tripId: r.tripId,
      }))
      out[t] = { total: items.length, items }
    }
    return out
  }

  /** Сценарий 8: оркестратор падает, API молчит несколько секунд, потом процесс поднимается и продолжает заказы. */
  async crashOrchestrator(): Promise<void> {
    this.gen += 1 // все выполняющиеся циклы «умирают» и больше ничего не пишут
    this.running.clear()
    this.down = true
    void this.clock.sleep(this.downtimeMs * this.clock.scale).then(() => {
      this.down = false
      this.recover()
    })
  }

  // ---------------------------------------------------------------- внутренняя кухня

  private guard() {
    if (this.down) throw new NetworkError('Нет связи с API')
  }

  private rec(id: string): Rec {
    const r = this.recs.get(id)
    if (!r) throw new ApiError(404, 'Заказ не найден')
    return r
  }

  private faults(): Faults {
    const f = {} as Faults
    for (const t of STEP_ORDER) f[t] = { ...this.sup[t].fault }
    return f
  }

  private launch(id: string, fn: (g: number) => Promise<void>) {
    const g = this.gen
    if (this.running.get(id) === g) return
    this.running.set(id, g)
    fn(g)
      .catch((e) => {
        if (!(e instanceof Crashed)) console.error('[mock] ошибка оркестратора', e)
      })
      .finally(() => {
        if (this.running.get(id) === g) this.running.delete(id)
      })
  }

  /** После запуска процесса подхватываем всё незавершённое. */
  private recover() {
    for (const rec of this.recs.values()) {
      const s = rec.trip.status
      if (s === 'NEW' || s === 'IN_PROGRESS') this.launch(rec.trip.tripId, (g) => this.drive(rec, g))
      else if (s === 'COMPENSATING') this.launch(rec.trip.tripId, (g) => this.compensate(rec, g))
    }
  }

  private alive(g: number) {
    if (g !== this.gen) throw new Crashed()
  }

  private save(rec: Rec, g: number) {
    this.alive(g) // «мёртвый» процесс писать не может
    rec.trip.updatedAt = iso()
    this.persist()
  }

  private event(rec: Rec, step: StepType | null, event: string, details: string | null) {
    rec.events.push({ at: iso(), step, event, details })
  }

  private async drive(rec: Rec, g: number) {
    const t = rec.trip
    if (t.status === 'NEW') {
      t.status = 'IN_PROGRESS'
      this.save(rec, g)
    }
    if (t.status === 'COMPENSATING') return this.compensate(rec, g)

    for (const step of t.steps) {
      if (step.status === 'CONFIRMED') continue
      this.alive(g)
      if (t.cancelRequested || step.status === 'FAILED') return this.beginCompensation(rec, g)
      const ok = await this.runStep(rec, step, g)
      if (!ok) return this.beginCompensation(rec, g)
    }
    if (t.cancelRequested) return this.beginCompensation(rec, g)

    t.status = 'CONFIRMED'
    this.event(rec, null, 'CONFIRMED', null)
    this.save(rec, g)
  }

  private requestId(rec: Rec, step: TripStep) {
    const base = `${rec.trip.tripId}:${step.type}`
    if (step.type !== 'hotel') return base
    const first = rec.req.hotel!.hotelId
    const cur = String(step.details.hotelId)
    return cur === first ? base : `${base}:${cur}`
  }

  /**
   * Одна позиция. true — подтверждена, false — окончательный отказ (нужна компенсация).
   * Главное правило: если неизвестно, дошёл ли запрос (BOOKING/UNKNOWN), сначала check у поставщика, а не повторная бронь.
   */
  private async runStep(rec: Rec, step: TripStep, g: number): Promise<boolean> {
    const sup = this.sup[step.type]
    let mode: 'book' | 'check' = step.status === 'BOOKING' || step.status === 'UNKNOWN' ? 'check' : 'book'
    let errors = 0
    let unknowns = 0

    for (;;) {
      const reqId = this.requestId(rec, step)
      let res
      if (mode === 'book') {
        step.status = 'BOOKING'
        step.attempts += 1
        this.save(rec, g)
        res = await sup.book(reqId, rec.trip.tripId, this.clock)
        this.alive(g)
        this.event(rec, step.type, 'book', describe(res))
      } else {
        res = await sup.check(reqId, this.clock)
        this.alive(g)
        this.event(rec, step.type, 'check', describe(res))
      }

      switch (res.kind) {
        case 'CONFIRMED':
          step.status = 'CONFIRMED'
          step.bookingRef = res.ref
          this.save(rec, g)
          return true

        case 'REJECTED': {
          step.lastError = res.reason
          const next = step.type === 'hotel' ? this.nextHotel(rec, step) : null
          if (next) {
            const prev = String(step.details.hotelId)
            step.details.hotelId = next
            step.note = `замена: ${prev} -> ${next}`
            const last = rec.events[rec.events.length - 1]
            last.details = `${last.details}; замена ${prev} -> ${next}`
            step.status = 'PENDING'
            this.save(rec, g)
            mode = 'book'
            continue
          }
          step.status = 'FAILED'
          this.save(rec, g)
          return false
        }

        case 'ERROR':
          step.lastError = res.reason
          if (++errors >= MAX_BOOK_ERRORS) {
            step.status = 'FAILED'
            this.save(rec, g)
            return false
          }
          this.save(rec, g)
          await this.clock.sleep(800 * this.clock.scale)
          this.alive(g)
          mode = 'book' // тот же requestId — дубля не будет
          continue

        case 'UNKNOWN':
          step.status = 'UNKNOWN'
          step.lastError = res.reason
          this.save(rec, g)
          if (++unknowns > MAX_UNKNOWN_CHECKS) {
            step.status = 'FAILED'
            step.lastError = 'UNKNOWN_TIMEOUT'
            this.save(rec, g)
            return false
          }
          await this.clock.sleep(1000 * this.clock.scale)
          this.alive(g)
          mode = 'check'
          continue

        case 'NOT_FOUND':
          mode = 'book' // поставщик подтвердил, что брони нет, — бронируем
          continue

        default:
          // CANCELLED у позиции, которую ещё бронируем, — считаем, что брони нет
          mode = 'book'
      }
    }
  }

  private nextHotel(rec: Rec, step: TripStep): string | null {
    const h = rec.req.hotel!
    const seq = [h.hotelId, ...(h.alternativeHotelIds ?? [])]
    const i = seq.indexOf(String(step.details.hotelId))
    return seq[i + 1] ?? null
  }

  private async beginCompensation(rec: Rec, g: number) {
    rec.trip.status = 'COMPENSATING'
    this.save(rec, g)
    return this.compensate(rec, g)
  }

  /** Откат в обратном порядке; отмена идемпотентна, до 5 попыток на позицию. */
  private async compensate(rec: Rec, g: number) {
    const t = rec.trip
    for (const step of [...t.steps].reverse()) {
      this.alive(g)
      if (step.status === 'CANCELLED') continue
      if (step.status === 'PENDING') {
        step.status = 'CANCELLED'
        step.note = 'не бронировалась'
        this.save(rec, g)
        continue
      }
      // отказ поставщика: отменять нечего, кроме случая «так и не дождались ответа» — бронь могла появиться
      const mayExist = step.status !== 'FAILED' || step.lastError === 'UNKNOWN_TIMEOUT'
      if (!mayExist) continue

      const wasFailed = step.status === 'FAILED'
      if (!wasFailed) step.status = 'CANCELLING'
      this.save(rec, g)

      let done = false
      for (let attempt = 1; attempt <= MAX_CANCEL_ATTEMPTS && !done; attempt++) {
        try {
          const r = await this.sup[step.type].cancel(this.requestId(rec, step), this.clock)
          this.alive(g)
          this.event(rec, step.type, 'cancel', r)
          if (!wasFailed) step.status = 'CANCELLED'
          this.save(rec, g)
          done = true
        } catch (e) {
          if (e instanceof Crashed) throw e
          this.alive(g)
          step.lastError = 'cancel ERROR 500'
          this.event(rec, step.type, 'cancel', 'ERROR 500')
          this.save(rec, g)
          if (attempt < MAX_CANCEL_ATTEMPTS) {
            await this.clock.sleep(1000 * this.clock.scale)
            this.alive(g)
          }
        }
      }
      if (!done) {
        t.status = 'FAILED'
        this.event(rec, null, 'FAILED', null)
        this.save(rec, g)
        return
      }
    }
    t.status = 'CANCELLED'
    this.event(rec, null, 'CANCELLED', null)
    this.save(rec, g)
  }

  // ---------------------------------------------------------------- хранение

  private persist() {
    if (!this.storage) return
    try {
      const data = {
        recs: [...this.recs.values()],
        sup: Object.fromEntries(STEP_ORDER.map((t) => [t, { fault: this.sup[t].fault, res: this.sup[t].reservations() }])),
      }
      this.storage.setItem(this.storageKey, JSON.stringify(data))
    } catch {
      /* хранилище недоступно — работаем в памяти */
    }
  }

  private load() {
    if (!this.storage) return
    try {
      const raw = this.storage.getItem(this.storageKey)
      if (!raw) return
      const data = JSON.parse(raw)
      for (const r of data.recs as Rec[]) this.recs.set(r.trip.tripId, r)
      for (const t of STEP_ORDER) {
        const s = data.sup?.[t]
        if (!s) continue
        this.sup[t].fault = s.fault
        for (const r of s.res) this.sup[t].res.set(r.requestId, r)
      }
    } catch {
      /* битое сохранение — начинаем с чистого листа */
    }
  }
}

// ---------------------------------------------------------------- утилиты

const iso = () => new Date().toISOString()
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x))

function stable(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']'
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return '{' + Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stable(o[k])).join(',') + '}'
  }
  return JSON.stringify(v)
}

function describe(r: { kind: string; ref?: string; reason?: string }): string {
  switch (r.kind) {
    case 'CONFIRMED':
      return `CONFIRMED ${r.ref}`
    case 'REJECTED':
    case 'UNKNOWN':
    case 'ERROR':
      return `${r.kind} ${r.reason}`
    default:
      return r.kind // CANCELLED | NOT_FOUND
  }
}

function detailsOf(type: StepType, b: TripRequest): Record<string, unknown> {
  switch (type) {
    case 'flight':
      return { ...b.flight }
    case 'hotel': {
      const { alternativeHotelIds: _alt, ...rest } = b.hotel!
      return rest
    }
    case 'insurance':
      return { ...b.insurance }
    case 'transfer':
      return { ...b.transfer }
  }
}

/** Проверки как у бэкенда (422): detail — читаемая строка со списком полей. */
function validate(b: TripRequest) {
  const errs: string[] = []
  const c = b.customer
  if (!c || !c.name || c.name.length > 200) errs.push('customer.name: 1–200 символов')
  if (!c || !c.email || c.email.length < 3 || c.email.length > 200) errs.push('customer.email: 3–200 символов')
  if (!b.flight && !b.hotel && !b.insurance && !b.transfer) errs.push('В поездке должен быть хотя бы один компонент')
  const f = b.flight
  if (f) {
    if (f.from?.length !== 3) errs.push('flight.from: код из 3 символов')
    if (f.to?.length !== 3) errs.push('flight.to: код из 3 символов')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date ?? '')) errs.push('flight.date: формат YYYY-MM-DD')
    if (!(f.passengers >= 1 && f.passengers <= 9)) errs.push('flight.passengers: от 1 до 9')
  }
  const h = b.hotel
  if (h) {
    if (!(h.checkOut > h.checkIn)) errs.push('hotel.checkOut: должен быть позже checkIn')
    const alts = h.alternativeHotelIds ?? []
    if (alts.length > 3) errs.push('hotel.alternativeHotelIds: не больше 3')
    if (new Set(alts).size !== alts.length || alts.includes(h.hotelId)) {
      errs.push('hotel.alternativeHotelIds: без повторов и без hotelId')
    }
  }
  if (b.insurance && !['basic', 'standard', 'premium'].includes(b.insurance.plan)) {
    errs.push('insurance.plan: basic, standard или premium')
  }
  if (errs.length) throw new ApiError(422, errs.join('; '))
}

