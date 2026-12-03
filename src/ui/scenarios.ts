import type { Api, Supplier } from '../api/types'
import { newKey, presetBody } from './presets'

export interface Scenario {
  id: number
  title: string
  what: string
  /** подсказка ведущему: что говорить / что смотреть */
  show: string
  run(api: Api, ctx: Ctx): Promise<string | void>
}

export interface Ctx {
  openTrip(id: string): void
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitStep(api: Api, id: string, type: string, status: string, timeoutMs: number) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const t = await api.getTrip(id)
      if (t.steps.find((s) => s.type === type)?.status === status) return true
    } catch {
      /* API может мигать */
    }
    await sleep(400)
  }
  return false
}

async function start(api: Api, ctx: Ctx, faults: [Supplier, string, number][], swap: boolean) {
  await api.resetFaults()
  for (const [s, mode, count] of faults) await api.setFault(s, mode as never, count)
  const r = await api.createTrip(newKey(), presetBody(swap))
  ctx.openTrip(r.tripId)
  return r.tripId
}

export const SCENARIOS: Scenario[] = [
  {
    id: 1,
    title: 'Успешный заказ',
    what: 'Все четыре позиции подтверждаются по очереди',
    show: 'Итог CONFIRMED, у каждой позиции свой номер брони.',
    run: async (api, ctx) => void (await start(api, ctx, [], true)),
  },
  {
    id: 2,
    title: 'Отказ гостиницы — замена',
    what: 'Основной отель отказывает, оркестратор берёт запасной',
    show: 'CONFIRMED; у отеля пометка «замена H-101 → H-102», в журнале отказ и замена.',
    run: async (api, ctx) => void (await start(api, ctx, [['HOTEL', 'reject', 1]], true)),
  },
  {
    id: 3,
    title: 'Отказ гостиницы — замены нет',
    what: 'Билет уже куплен, отель недоступен: билет отменяется',
    show: 'CANCELLED; в журнале отмена авиабилета, отель в статусе «Отказ», остальное не бронировалось.',
    run: async (api, ctx) => void (await start(api, ctx, [['HOTEL', 'reject', -1]], false)),
  },
  {
    id: 4,
    title: 'Повторный запрос',
    what: 'Тот же Idempotency-Key отправляется дважды',
    show: 'Второй ответ: duplicate: true и тот же tripId. В блоке «Брони у поставщиков» по одной брони.',
    run: async (api, ctx) => {
      await api.resetFaults()
      const key = newKey()
      const body = presetBody(true)
      const a = await api.createTrip(key, body)
      ctx.openTrip(a.tripId)
      const b = await api.createTrip(key, body) // повтор после «обрыва сети» / двойной клик
      return `Два запроса с одним ключом: duplicate = ${a.duplicate} и ${b.duplicate}, tripId ${a.tripId === b.tripId ? 'один и тот же' : 'РАЗНЫЙ'}`
    },
  },
  {
    id: 5,
    title: 'Таймаут поставщика',
    what: 'Страховка не ответила вовремя, но бронь создана',
    show: 'Позиция «Уточняем у поставщика», затем check → CONFIRMED. Бронь страховки одна.',
    run: async (api, ctx) => void (await start(api, ctx, [['INSURANCE', 'timeout', 1]], true)),
  },
  {
    id: 6,
    title: 'Отмена клиентом',
    what: 'Клиент жмёт «Отменить», пока бронируется трансфер',
    show: 'CANCELLED; подтверждённые позиции отменяются в обратном порядке.',
    run: async (api, ctx) => {
      const id = await start(api, ctx, [['TRANSFER', 'slow', 1]], true)
      await waitStep(api, id, 'transfer', 'BOOKING', 12000)
      await sleep(600)
      await api.cancelTrip(id)
    },
  },
  {
    id: 7,
    title: 'Отмена не удалась — ручной разбор',
    what: 'Отель отказал, а авиакомпания не принимает отмену',
    show: 'FAILED после 5 попыток. Затем «Сбросить сбои» и «Повторить отмену» → CANCELLED.',
    run: async (api, ctx) =>
      void (await start(api, ctx, [['HOTEL', 'reject', -1], ['FLIGHT', 'cancel_error', -1]], false)),
  },
  {
    id: 8,
    title: 'Падение оркестратора',
    what: 'Процесс падает посреди бронирования и поднимается заново',
    show: 'Связь пропадает на несколько секунд, потом заказ продолжается с той же позиции, дублей нет.',
    run: async (api, ctx) => {
      const id = await start(api, ctx, [['TRANSFER', 'slow', 1]], true)
      if (!api.crashOrchestrator) {
        return 'Теперь уроните оркестратор на бэкенде: docker compose kill orchestrator, через пару секунд start'
      }
      await waitStep(api, id, 'transfer', 'BOOKING', 12000)
      await api.crashOrchestrator()
    },
  },
]
