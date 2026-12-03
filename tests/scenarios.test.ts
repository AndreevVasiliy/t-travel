import test from 'node:test'
import assert from 'node:assert/strict'
import { MockApi } from '../src/mock/server'
import { ApiError, NetworkError, isFinal, type Trip, type TripRequest } from '../src/api/types'

// 8 сценариев показа из документа бэкенда, на имитаторе (время ускорено в 100 раз).

const SCALE = 0.01
const mk = () => new MockApi({ timeScale: SCALE })

const withSwap = (alts = true): TripRequest => ({
  customer: { name: 'Иван Петров', email: 'ivan@example.com' },
  flight: { from: 'OMS', to: 'LED', date: '2026-12-20', passengers: 1 },
  hotel: {
    city: 'LED',
    checkIn: '2026-12-20',
    checkOut: '2026-12-25',
    hotelId: 'H-101',
    ...(alts ? { alternativeHotelIds: ['H-102'] } : {}),
  },
  insurance: { plan: 'basic' },
  transfer: { from: 'LED airport', to: 'hotel' },
})

const key = () => crypto.randomUUID()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function getTripSafe(api: MockApi, id: string): Promise<Trip | null> {
  try {
    return await api.getTrip(id)
  } catch (e) {
    if (e instanceof NetworkError) return null
    throw e
  }
}

async function waitFinal(api: MockApi, id: string, ms = 8000): Promise<Trip> {
  const t0 = Date.now()
  for (;;) {
    const t = await getTripSafe(api, id)
    if (t && isFinal(t.status)) return t
    if (Date.now() - t0 > ms) throw new Error(`не дождались итога: ${t?.status}`)
    await sleep(5)
  }
}

async function waitStep(api: MockApi, id: string, type: string, status: string, ms = 5000) {
  const t0 = Date.now()
  for (;;) {
    const t = await getTripSafe(api, id)
    if (t?.steps.find((s) => s.type === type)?.status === status) return
    if (Date.now() - t0 > ms) throw new Error(`шаг ${type} так и не стал ${status}`)
    await sleep(2)
  }
}

const step = (t: Trip, type: string) => t.steps.find((s) => s.type === type)!
const totals = async (api: MockApi, tripId: string) => {
  const r = await api.getReservations()
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(r)) out[k] = v.items.filter((i) => i.tripId === tripId && i.status !== 'REJECTED').length
  return out
}
const ONE_EACH = { flight: 1, hotel: 1, insurance: 1, transfer: 1 }

test('1. успешный заказ: CONFIRMED, у каждой позиции bookingRef', async () => {
  const api = mk()
  const { tripId, status, duplicate } = await api.createTrip(key(), withSwap())
  assert.equal(status, 'NEW')
  assert.equal(duplicate, false)
  const t = await waitFinal(api, tripId)
  assert.equal(t.status, 'CONFIRMED')
  assert.ok(t.steps.every((s) => s.status === 'CONFIRMED' && s.bookingRef))
  assert.deepEqual(t.steps.map((s) => s.type), ['flight', 'hotel', 'insurance', 'transfer'])
  const ev = await api.getEvents(tripId)
  assert.equal(ev[0].event, 'CREATED')
  assert.equal(ev.at(-1)!.event, 'CONFIRMED')
})

test('2. отказ гостиницы с заменой: CONFIRMED, note «замена», в журнале REJECTED; замена', async () => {
  const api = mk()
  await api.setFault('HOTEL', 'reject', 1)
  const { tripId } = await api.createTrip(key(), withSwap())
  const t = await waitFinal(api, tripId)
  assert.equal(t.status, 'CONFIRMED')
  assert.equal(step(t, 'hotel').note, 'замена: H-101 -> H-102')
  assert.equal(step(t, 'hotel').details.hotelId, 'H-102')
  const ev = await api.getEvents(tripId)
  assert.ok(ev.some((e) => e.step === 'hotel' && e.details === 'REJECTED NO_AVAILABILITY; замена H-101 -> H-102'))
  const r = await api.getReservations()
  assert.equal(r.hotel.total, 2)
  assert.ok(r.hotel.items[1].requestId.endsWith(':hotel:H-102'))
})

test('3. отказ гостиницы без замены: CANCELLED, билет отменён, гостиница FAILED', async () => {
  const api = mk()
  await api.setFault('HOTEL', 'reject', -1)
  const { tripId } = await api.createTrip(key(), withSwap(false))
  const t = await waitFinal(api, tripId)
  assert.equal(t.status, 'CANCELLED')
  assert.equal(step(t, 'flight').status, 'CANCELLED')
  assert.equal(step(t, 'hotel').status, 'FAILED')
  assert.equal(step(t, 'insurance').status, 'CANCELLED')
  assert.equal(step(t, 'insurance').note, 'не бронировалась')
  const ev = await api.getEvents(tripId)
  assert.ok(ev.some((e) => e.step === 'flight' && e.event === 'cancel' && e.details === 'CANCELLED'))
  assert.equal(ev.at(-1)!.event, 'CANCELLED')
})

test('4. повторный запрос: тот же tripId, duplicate:true, по одной брони на позицию', async () => {
  const api = mk()
  const k = key()
  const a = await api.createTrip(k, withSwap())
  const b = await api.createTrip(k, withSwap()) // двойной клик / повтор после обрыва
  assert.equal(b.duplicate, true)
  assert.equal(b.tripId, a.tripId)
  await waitFinal(api, a.tripId)
  const c = await api.createTrip(k, withSwap())
  assert.equal(c.tripId, a.tripId)
  assert.equal((await api.listTrips()).length, 1)
  assert.deepEqual(await totals(api, a.tripId), ONE_EACH)

  await assert.rejects(api.createTrip(k, withSwap(false)), (e: ApiError) => e.status === 409)
  await assert.rejects(api.createTrip('short', withSwap()), (e: ApiError) => e.status === 400)
})

test('5. таймаут поставщика: UNKNOWN → check → CONFIRMED, бронь одна', async () => {
  const api = mk()
  await api.setFault('INSURANCE', 'timeout', 1)
  const { tripId } = await api.createTrip(key(), withSwap())
  const t = await waitFinal(api, tripId)
  assert.equal(t.status, 'CONFIRMED')
  const ev = (await api.getEvents(tripId)).filter((e) => e.step === 'insurance')
  assert.deepEqual(ev.map((e) => `${e.event} ${e.details?.split(' ').slice(0, 2).join(' ')}`).slice(0, 2), [
    'book UNKNOWN timeout',
    'check CONFIRMED IN-1001',
  ])
  assert.deepEqual(await totals(api, tripId), ONE_EACH)
})

test('5b. неоднозначный ответ: несколько check, затем CONFIRMED; error500: повтор с тем же requestId', async () => {
  const api = mk()
  await api.setFault('HOTEL', 'ambiguous', 1)
  await api.setFault('TRANSFER', 'error500', 1)
  const { tripId } = await api.createTrip(key(), withSwap())
  const t = await waitFinal(api, tripId)
  assert.equal(t.status, 'CONFIRMED')
  const ev = await api.getEvents(tripId)
  assert.ok(ev.filter((e) => e.step === 'hotel' && e.event === 'check').length >= 2)
  assert.ok(ev.some((e) => e.step === 'transfer' && e.details === 'ERROR 500'))
  assert.equal(step(t, 'transfer').attempts, 2)
  assert.deepEqual(await totals(api, tripId), ONE_EACH)
})

test('6. отмена клиентом посреди бронирования: CANCELLED, откат в обратном порядке', async () => {
  const api = mk()
  await api.setFault('TRANSFER', 'slow', 1)
  const { tripId } = await api.createTrip(key(), withSwap())
  await waitStep(api, tripId, 'transfer', 'BOOKING')
  const r = await api.cancelTrip(tripId)
  assert.equal(r.cancelRequested, true)
  const t = await waitFinal(api, tripId)
  assert.equal(t.status, 'CANCELLED')
  assert.ok(t.steps.every((s) => s.status === 'CANCELLED'))
  const order = (await api.getEvents(tripId)).filter((e) => e.event === 'cancel').map((e) => e.step)
  assert.deepEqual(order, ['transfer', 'insurance', 'hotel', 'flight'])
  await assert.rejects(api.cancelTrip(tripId), (e: ApiError) => e.status === 409)
})

test('6b. отмена уже подтверждённого заказа', async () => {
  const api = mk()
  const { tripId } = await api.createTrip(key(), withSwap())
  await waitFinal(api, tripId)
  await api.cancelTrip(tripId)
  await sleep(5)
  await waitStep(api, tripId, 'flight', 'CANCELLED')
  assert.equal((await waitFinal(api, tripId)).status, 'CANCELLED')
})

test('7. отмена не удалась: FAILED после 5 попыток, затем retry-compensation → CANCELLED', async () => {
  const api = mk()
  await api.setFault('HOTEL', 'reject', -1)
  await api.setFault('FLIGHT', 'cancel_error', -1)
  const { tripId } = await api.createTrip(key(), withSwap(false))
  const t = await waitFinal(api, tripId)
  assert.equal(t.status, 'FAILED')
  const errs = (await api.getEvents(tripId)).filter((e) => e.step === 'flight' && e.event === 'cancel' && e.details === 'ERROR 500')
  assert.equal(errs.length, 5)

  await assert.rejects(api.cancelTrip(tripId), (e: ApiError) => e.status === 409)
  await api.resetFaults()
  const r = await api.retryCompensation(tripId)
  assert.equal(r.status, 'COMPENSATING')
  assert.equal((await waitFinal(api, tripId)).status, 'CANCELLED')
  await assert.rejects(api.retryCompensation(tripId), (e: ApiError) => e.status === 409)
})

test('8. падение оркестратора: API молчит, затем заказ продолжается, дублей нет', async () => {
  const api = mk()
  await api.setFault('TRANSFER', 'slow', 1)
  const { tripId } = await api.createTrip(key(), withSwap())
  await waitStep(api, tripId, 'transfer', 'BOOKING')
  await api.crashOrchestrator()
  await assert.rejects(api.getTrip(tripId), NetworkError)
  const t = await waitFinal(api, tripId)
  assert.equal(t.status, 'CONFIRMED')
  assert.deepEqual(await totals(api, tripId), ONE_EACH)
})

test('8b. падение в любой момент (в т. ч. при неоднозначных ответах и откате): итог корректен', async () => {
  for (let offset = 0; offset <= 160; offset += 7) {
    const api = mk()
    await api.setFault('HOTEL', 'ambiguous', 1)
    await api.setFault('TRANSFER', 'reject', -1)
    const { tripId } = await api.createTrip(key(), withSwap(false))
    await sleep(offset)
    await api.crashOrchestrator()
    const t = await waitFinal(api, tripId)
    assert.equal(t.status, 'CANCELLED', `offset ${offset}: ${t.status}`)
    const r = await api.getReservations()
    for (const s of ['flight', 'hotel', 'insurance'] as const) {
      const live = r[s].items.filter((i) => i.tripId === tripId && i.status !== 'CANCELLED')
      assert.equal(live.length, 0, `offset ${offset}: ${s} остался забронирован`)
      assert.equal(r[s].items.length, 1, `offset ${offset}: дубль брони у ${s}`)
    }
  }
})

test('422: ошибки валидации приходят строкой со списком полей', async () => {
  const api = mk()
  const bad = { customer: { name: 'Я', email: 'a@b.c' } } as TripRequest
  await assert.rejects(api.createTrip(key(), bad), (e: ApiError) => e.status === 422 && e.detail.includes('хотя бы один компонент'))
  const bad2 = withSwap()
  bad2.hotel!.alternativeHotelIds = ['H-101']
  await assert.rejects(api.createTrip(key(), bad2), (e: ApiError) => e.status === 422 && e.detail.includes('alternativeHotelIds'))
})
