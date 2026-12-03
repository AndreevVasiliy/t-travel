import type { TripRequest } from '../api/types'
import { uuid } from '../uuid'

const ymd = (d: Date) => d.toISOString().slice(0, 10)
const plusDays = (n: number) => {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return ymd(d)
}

export const newKey = () => uuid()

/** Тела заказов для показа: «с заменой» (есть запасной отель) и «без замены». */
export function presetBody(withSwap: boolean): TripRequest {
  return {
    customer: { name: 'Иван Петров', email: 'ivan@example.com' },
    flight: { from: 'OMS', to: 'LED', date: plusDays(18), passengers: 1 },
    hotel: {
      city: 'LED',
      checkIn: plusDays(18),
      checkOut: plusDays(23),
      hotelId: 'H-101',
      ...(withSwap ? { alternativeHotelIds: ['H-102'] } : {}),
    },
    insurance: { plan: 'basic' },
    transfer: { from: 'LED airport', to: 'hotel' },
  }
}
