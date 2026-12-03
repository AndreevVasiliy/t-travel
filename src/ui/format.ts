import type { StepStatus, StepType, TripEvent, TripStatus, TripStep } from '../api/types'

export type Tone = 'idle' | 'busy' | 'warn' | 'ok' | 'bad'

export const STEP_LABEL: Record<StepType, string> = {
  flight: 'Авиабилет',
  hotel: 'Отель',
  insurance: 'Страховка',
  transfer: 'Трансфер',
}

export const STEP_STATUS: Record<StepStatus, { label: string; tone: Tone }> = {
  PENDING: { label: 'Ожидает', tone: 'idle' },
  BOOKING: { label: 'Бронируем…', tone: 'busy' },
  UNKNOWN: { label: 'Уточняем у поставщика', tone: 'warn' },
  CONFIRMED: { label: 'Подтверждено', tone: 'ok' },
  FAILED: { label: 'Отказ', tone: 'bad' },
  CANCELLING: { label: 'Отменяем…', tone: 'warn' },
  CANCELLED: { label: 'Отменено', tone: 'idle' },
}

export const TRIP_STATUS: Record<TripStatus, { label: string; tone: Tone; hint: string }> = {
  NEW: { label: 'Создан', tone: 'busy', hint: 'Заказ принят, начинаем бронирование' },
  IN_PROGRESS: { label: 'Бронируем', tone: 'busy', hint: 'Позиции подтверждаются по очереди' },
  CONFIRMED: { label: 'Подтверждён', tone: 'ok', hint: 'Все позиции подтверждены' },
  COMPENSATING: { label: 'Откатываем', tone: 'warn', hint: 'Отменяем сделанные брони — от последней к первой' },
  CANCELLED: { label: 'Отменён', tone: 'idle', hint: 'Заказ отменён, брони сняты' },
  FAILED: { label: 'Нужен ручной разбор', tone: 'bad', hint: 'Отмена у поставщика не прошла 5 раз' },
}

export const HOTEL_NAMES: Record<string, string> = {
  'H-101': 'Морской бриз 4★',
  'H-102': 'Лазурный берег 4★',
  'H-103': 'Центральная 3★',
  'H-104': 'Гавань 3★',
}

export const PLAN_LABEL: Record<string, string> = { basic: 'Базовый', standard: 'Стандарт', premium: 'Премиум' }

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
export function shortDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  return m ? `${+m[3]} ${MONTHS[+m[2] - 1]}` : iso
}

export function timeOf(iso: string): string {
  const d = new Date(iso)
  return isNaN(+d) ? iso : d.toLocaleTimeString('ru-RU', { hour12: false })
}

export function stepDetails(s: TripStep): string {
  const d = s.details as Record<string, string | number>
  switch (s.type) {
    case 'flight':
      return `${d.from} → ${d.to} · ${shortDate(String(d.date))} · ${d.passengers} пасс.`
    case 'hotel': {
      const name = HOTEL_NAMES[String(d.hotelId)]
      return `${d.hotelId}${name ? ' ' + name : ''} · ${shortDate(String(d.checkIn))} – ${shortDate(String(d.checkOut))}`
    }
    case 'insurance':
      return `Тариф «${PLAN_LABEL[String(d.plan)] ?? d.plan}»`
    case 'transfer':
      return `${d.from} → ${d.to}`
  }
}

const REASONS: Record<string, string> = {
  NO_AVAILABILITY: 'нет мест',
  timeout: 'таймаут',
  processing: 'в обработке',
  '500': 'ошибка 500',
  UNKNOWN_TIMEOUT: 'поставщик так и не ответил',
}
export const reasonText = (r: string | null) => (r ? REASONS[r] ?? r : '')

export interface EventView {
  title: string
  text: string
  tone: Tone
}

const VERB: Record<string, string> = { book: 'Бронь', check: 'Уточнение статуса', cancel: 'Отмена' }
const FINAL_TITLE: Record<string, string> = { CONFIRMED: 'Заказ подтверждён', CANCELLED: 'Заказ отменён', FAILED: 'Отмена не удалась' }

/** Журнал бэкенда → человеческий текст. */
export function describeEvent(e: TripEvent): EventView {
  if (e.event === 'CREATED') return { title: 'Заказ создан', text: '', tone: 'idle' }
  if (!e.step) {
    return { title: FINAL_TITLE[e.event] ?? e.event, text: '', tone: e.event === 'CONFIRMED' ? 'ok' : e.event === 'FAILED' ? 'bad' : 'idle' }
  }
  const title = VERB[e.event] ?? e.event
  const raw = e.details ?? ''
  const [head, ...restParts] = raw.split(';')
  const swap = restParts.join(';').trim().replace('->', '→')
  const [kind, ...args] = head.trim().split(' ')
  const arg = args.join(' ')
  const withSwap = (t: string) => (swap ? `${t} · ${swap}` : t)
  switch (kind) {
    case 'CONFIRMED':
      return { title, text: `подтверждено · ${arg}`, tone: 'ok' }
    case 'REJECTED':
      return { title, text: withSwap(`отказ: ${reasonText(arg)}`), tone: 'bad' }
    case 'UNKNOWN':
      return { title, text: `нет определённого ответа (${reasonText(arg)})`, tone: 'warn' }
    case 'ERROR':
      return { title, text: `ошибка поставщика (${reasonText(arg)})`, tone: 'bad' }
    case 'CANCELLED':
      return { title, text: 'бронь снята', tone: 'idle' }
    case 'NOT_FOUND':
      return { title, text: 'у поставщика брони нет', tone: 'idle' }
    default:
      return { title, text: raw, tone: 'idle' }
  }
}
