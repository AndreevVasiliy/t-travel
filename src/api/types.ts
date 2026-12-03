// Типы строго по контракту бэкенда (docx «Подключение / Эндпоинты / Статусы»).

export type TripStatus = 'NEW' | 'IN_PROGRESS' | 'CONFIRMED' | 'COMPENSATING' | 'CANCELLED' | 'FAILED'
export const FINAL_STATUSES: TripStatus[] = ['CONFIRMED', 'CANCELLED', 'FAILED']
export const isFinal = (s: TripStatus) => FINAL_STATUSES.includes(s)

export type StepStatus =
  | 'PENDING'
  | 'BOOKING'
  | 'UNKNOWN'
  | 'CONFIRMED'
  | 'FAILED'
  | 'CANCELLING'
  | 'CANCELLED'

export type StepType = 'flight' | 'hotel' | 'insurance' | 'transfer'
export const STEP_ORDER: StepType[] = ['flight', 'hotel', 'insurance', 'transfer']

export type Supplier = 'FLIGHT' | 'HOTEL' | 'INSURANCE' | 'TRANSFER'
export const SUPPLIERS: Supplier[] = ['FLIGHT', 'HOTEL', 'INSURANCE', 'TRANSFER']
export const supplierOf = (t: StepType): Supplier => t.toUpperCase() as Supplier

export type FaultMode = 'ok' | 'reject' | 'timeout' | 'error500' | 'ambiguous' | 'slow' | 'cancel_error'
export const FAULT_MODES: FaultMode[] = ['ok', 'reject', 'timeout', 'error500', 'ambiguous', 'slow', 'cancel_error']

// ----- запрос -----

export interface TripRequest {
  customer: { name: string; email: string }
  flight?: { from: string; to: string; date: string; passengers: number }
  hotel?: {
    city: string
    checkIn: string
    checkOut: string
    hotelId: string
    alternativeHotelIds?: string[]
  }
  insurance?: { plan: 'basic' | 'standard' | 'premium' }
  transfer?: { from: string; to: string }
}

// ----- ответы -----

export interface CreateTripResponse {
  tripId: string
  status: TripStatus
  duplicate: boolean
}

export interface TripStep {
  type: StepType
  status: StepStatus
  bookingRef: string | null
  attempts: number
  details: Record<string, unknown>
  note: string | null
  lastError: string | null
}

export interface Trip {
  tripId: string
  status: TripStatus
  customer: { name: string; email: string }
  cancelRequested: boolean
  steps: TripStep[]
  createdAt: string
  updatedAt: string
}

export interface TripEvent {
  at: string
  step: StepType | null
  event: 'CREATED' | 'book' | 'check' | 'cancel' | 'CONFIRMED' | 'CANCELLED' | 'FAILED' | string
  details: string | null
}

export interface TripSummary {
  tripId: string
  idempotencyKey: string
  status: TripStatus
  createdAt: string
}

export type Faults = Record<Lowercase<Supplier>, { mode: FaultMode; count: number }>

export interface Reservation {
  requestId: string
  status: string
  bookingRef: string | null
  reason: string | null
  tripId: string
}
export type Reservations = Record<Lowercase<Supplier>, { total: number; items: Reservation[] }>

export class ApiError extends Error {
  constructor(public status: number, public detail: string) {
    super(`${status}: ${detail}`)
  }
}

/** Сетевая ошибка (нет ответа от API) — UI показывает «переподключаемся», а не «ошибка». */
export class NetworkError extends Error {}

export interface Api {
  readonly kind: 'http' | 'mock'
  createTrip(key: string, body: TripRequest): Promise<CreateTripResponse>
  getTrip(id: string): Promise<Trip>
  getEvents(id: string): Promise<TripEvent[]>
  listTrips(limit?: number): Promise<TripSummary[]>
  cancelTrip(id: string): Promise<{ tripId: string; status: TripStatus; cancelRequested: boolean }>
  retryCompensation(id: string): Promise<{ tripId: string; status: TripStatus }>
  getFaults(): Promise<Faults>
  setFault(supplier: Supplier, mode: FaultMode, count: number): Promise<Faults>
  resetFaults(): Promise<Faults>
  getReservations(): Promise<Reservations>
  /** Только в имитаторе: уронить и поднять оркестратор. На реальном бэке — docker compose kill. */
  crashOrchestrator?(): Promise<void>
}
