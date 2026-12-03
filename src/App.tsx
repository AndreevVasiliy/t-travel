import { useCallback, useEffect, useMemo, useState } from 'react'
import { createApi, loadSettings } from './api'
import { DemoPanel } from './ui/DemoPanel'
import { usePersistentState, usePoll } from './ui/hooks'
import { Plane, Sliders } from './ui/icons'
import { OrdersList } from './ui/OrdersList'
import { TripForm } from './ui/TripForm'
import { TripView } from './ui/TripView'

/** Маршрут в хэше (#/t/<id>), чтобы работало на GitHub Pages без настройки серверных путей. */
function readHash(): string | null {
  const m = /^#\/t\/([\w-]+)/.exec(location.hash)
  return m ? m[1] : null
}

export default function App() {
  const settings = useMemo(loadSettings, [])
  const api = useMemo(() => createApi(settings), [settings])
  const [tripId, setTripIdState] = useState<string | null>(readHash)
  const [last, setLast] = usePersistentState<string | null>('t-travel:last-trip', null)
  const [panel, setPanel] = useState(false)
  const [tab, setTab] = useState<'form' | 'orders'>('form')

  const openTrip = useCallback(
    (id: string | null) => {
      setTripIdState(id)
      if (id) {
        setLast(id)
        location.hash = `#/t/${id}`
      } else history.replaceState(null, '', location.pathname + location.search)
    },
    [setLast],
  )

  useEffect(() => {
    const onHash = () => setTripIdState(readHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // после перезагрузки страницы подхватываем последний заказ
  useEffect(() => {
    if (!readHash() && last) openTrip(last)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (tripId && window.innerWidth <= 980) document.querySelector('.right')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [tripId])

  // индикатор связи с бэкендом
  const health = usePoll(() => api.listTrips(1), { interval: 4000, deps: [api] })
  const online = !health.offline && (health.data !== null || health.error !== null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPanel(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">
            <Plane size={20} />
          </span>
          <div>
            <div className="brand-name">Т-Путешествия</div>
            <div className="brand-sub">составное бронирование</div>
          </div>
        </div>
        <div className="top-right">
          <span className={'conn-pill ' + (api.kind === 'mock' ? 'mock' : online ? 'on' : 'off')} title={api.kind === 'mock' ? 'Работает имитатор в браузере' : settings.url}>
            <span className="dot" />
            {api.kind === 'mock' ? 'Имитатор в браузере' : online ? 'Бэкенд на связи' : health.offline ? 'Нет связи с бэкендом' : 'Подключаемся…'}
          </span>
          <button className="btn dark" onClick={() => setPanel((p) => !p)} aria-expanded={panel}>
            <Sliders size={16} /> Панель показа
          </button>
        </div>
      </header>

      {api.kind === 'http' && health.offline && (
        <div className="banner warn wide" role="status">
          Бэкенд по адресу <code>{settings.url}</code> не отвечает. Проверьте, что он запущен, или переключитесь на имитатор в «Панели показа».
        </div>
      )}

      <main className="layout">
        <div className="left">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'form'} className={tab === 'form' ? 'on' : ''} onClick={() => setTab('form')}>
              Новая поездка
            </button>
            <button role="tab" aria-selected={tab === 'orders'} className={tab === 'orders' ? 'on' : ''} onClick={() => setTab('orders')}>
              Заказы
            </button>
          </div>
          {tab === 'form' ? (
            <TripForm api={api} currentTripId={tripId} onCreated={(id) => openTrip(id)} onNew={() => openTrip(null)} />
          ) : (
            <OrdersList api={api} current={tripId} onOpen={(id) => openTrip(id)} />
          )}
        </div>
        <div className="right">
          {tripId ? (
            <TripView api={api} tripId={tripId} key={tripId} />
          ) : (
            <section className="card empty hero-empty">
              <div className="empty-icon">
                <Plane size={28} />
              </div>
              <h2>Здесь появится статус заказа</h2>
              <p className="muted">Оформите поездку слева или запустите готовый сценарий в «Панели показа». Каждая позиция подтверждается независимо, а при сбое система откатывает уже сделанное.</p>
            </section>
          )}
        </div>
      </main>

      {panel && <div className="scrim" onClick={() => setPanel(false)} />}
      <DemoPanel api={api} open={panel} onClose={() => setPanel(false)} onOpenTrip={(id) => openTrip(id)} />
    </div>
  )
}

