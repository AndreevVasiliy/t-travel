import {
  ApiError,
  NetworkError,
  type Api,
  type CreateTripResponse,
  type FaultMode,
  type Faults,
  type Reservations,
  type Supplier,
  type Trip,
  type TripEvent,
  type TripRequest,
  type TripSummary,
} from './types'

/** Реальный бэкенд. base — например http://localhost:8000/api/v1 */
export class HttpApi implements Api {
  readonly kind = 'http' as const
  constructor(private base: string) {}

  private async req<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    let res: Response
    try {
      res = await fetch(this.base.replace(/\/$/, '') + path, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    } catch {
      // обрыв сети / бэкенд перезапускается — это не ошибка заказа
      throw new NetworkError('Нет связи с API')
    }
    const text = await res.text()
    const data = text ? safeJson(text) : null
    if (!res.ok) throw new ApiError(res.status, formatDetail(data) ?? res.statusText)
    return data as T
  }

  createTrip(key: string, body: TripRequest) {
    // 202 — новый заказ, 200 — повтор с тем же ключом: тело одинаковое, различает поле duplicate
    return this.req<CreateTripResponse>('POST', '/trips', body, { 'Idempotency-Key': key })
  }
  getTrip(id: string) {
    return this.req<Trip>('GET', `/trips/${id}`)
  }
  getEvents(id: string) {
    return this.req<TripEvent[]>('GET', `/trips/${id}/events`)
  }
  listTrips(limit = 20) {
    return this.req<TripSummary[]>('GET', `/trips?limit=${limit}`)
  }
  cancelTrip(id: string) {
    return this.req<{ tripId: string; status: Trip['status']; cancelRequested: boolean }>('POST', `/trips/${id}/cancel`)
  }
  retryCompensation(id: string) {
    return this.req<{ tripId: string; status: Trip['status'] }>('POST', `/trips/${id}/retry-compensation`)
  }
  getFaults() {
    return this.req<Faults>('GET', '/demo/faults')
  }
  setFault(supplier: Supplier, mode: FaultMode, count: number) {
    return this.req<Faults>('POST', '/demo/faults', { supplier: supplier.toLowerCase(), mode, count })
  }
  resetFaults() {
    return this.req<Faults>('POST', '/demo/reset-faults')
  }
  getReservations() {
    return this.req<Reservations>('GET', '/demo/supplier-reservations')
  }
}

function safeJson(t: string): unknown {
  try {
    return JSON.parse(t)
  } catch {
    return t
  }
}

/** {"detail": "текст"} или {"detail": [{loc, msg}, ...]} (422) → читаемая строка. */
export function formatDetail(data: unknown): string | null {
  if (!data || typeof data !== 'object') return typeof data === 'string' ? data : null
  const d = (data as { detail?: unknown }).detail
  if (typeof d === 'string') return d
  if (Array.isArray(d)) {
    return d
      .map((x: { loc?: unknown[]; msg?: string }) => {
        const where = (x.loc ?? []).filter((p) => p !== 'body').join('.')
        const msg = (x.msg ?? '').replace(/^Value error, /, '')
        return where ? `${where}: ${msg}` : msg
      })
      .join('; ')
  }
  return null
}
