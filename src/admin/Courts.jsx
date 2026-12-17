import React, { useState } from 'react'
import { useStore } from '../store.jsx'
import { t, DAY_NAMES, fmtDateYear } from '../i18n.js'
import { todayISO, peakWeek, PEAK_SPECIAL_MAX } from '../data/index.js'
import { Icon, Modal, Toggle, hourLabel } from '../components/ui.jsx'

const FROM_HOURS = Array.from({ length: 24 }, (_, h) => h)
const TO_HOURS = Array.from({ length: 24 }, (_, i) => i + 1)

const HourSelect = ({ value, hours, onChange, disabled }) => (
  <select className="select peak-select" value={value} disabled={disabled} onChange={(e) => onChange(+e.target.value)}>
    {hours.map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
  </select>
)

const sameWindow = (a, b) => a.on === b.on && (!a.on || (a.from === b.from && a.to === b.to))

/** Court card chip: one window when every day matches, otherwise "varies". */
function peakSummary(c, lang) {
  if (c.peakEnabled === false) return null
  const week = peakWeek(c)
  if (week.every((d) => sameWindow(d, week[0]))) {
    return week[0].on ? `${hourLabel(week[0].from)}–${hourLabel(week[0].to)}` : t('peakNone', lang)
  }
  return t('peakVaries', lang)
}

/**
 * Checks the editor's schedule and returns the fields to store, or an error.
 * peakFrom/peakTo mirror Monday so a browser still on the previous build
 * shows a sensible weekday price.
 */
function packPeak(editing, lang) {
  const week = editing.peakByDay.map((d) => ({ on: !!d.on, from: +d.from, to: +d.to }))
  for (let i = 0; i < 7; i += 1) {
    if (week[i].on && week[i].to <= week[i].from) return { error: t('peakBadRange', lang, { d: DAY_NAMES[lang][i] }) }
  }
  const seen = new Set()
  const special = []
  for (const s of editing.peakSpecial) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date || '')) return { error: t('peakNoDate', lang) }
    const label = fmtDateYear(s.date, lang)
    if (seen.has(s.date)) return { error: t('peakDupDate', lang, { d: label }) }
    seen.add(s.date)
    if (s.on && +s.to <= +s.from) return { error: t('peakBadRange', lang, { d: label }) }
    special.push({ date: s.date, on: !!s.on, from: +s.from, to: +s.to })
  }
  special.sort((a, b) => a.date.localeCompare(b.date))
  const monday = week[1]
  return {
    patch: {
      peakByDay: week,
      peakSpecial: special.slice(-PEAK_SPECIAL_MAX),
      peakFrom: monday.from,
      peakTo: monday.to,
    },
  }
}

function PeakSchedule({ editing, setEditing, lang }) {
  const setDay = (i, patch) => setEditing((e) => ({
    ...e, peakByDay: e.peakByDay.map((d, j) => (j === i ? { ...d, ...patch } : d)),
  }))
  const setSpecial = (i, patch) => setEditing((e) => ({
    ...e, peakSpecial: e.peakSpecial.map((s, j) => (j === i ? { ...s, ...patch } : s)),
  }))
  const addSpecial = () => setEditing((e) => {
    const base = e.peakByDay.find((d) => d.on) || { from: 8, to: 22 }
    return { ...e, peakSpecial: [...e.peakSpecial, { date: '', on: true, from: base.from, to: base.to }] }
  })
  const removeSpecial = (i) => setEditing((e) => ({ ...e, peakSpecial: e.peakSpecial.filter((_, j) => j !== i) }))
  const today = todayISO()

  return (
    <div className="col gap-3">
      <div>
        <div className="label">{t('peakWeekly', lang)}</div>
        <div className="peak-table">
          <div className="peak-row peak-head">
            <span>{t('peakDayCol', lang)}</span><span />
            <span>{t('peakFrom', lang)}</span><span>{t('peakTo', lang)}</span>
          </div>
          {editing.peakByDay.map((d, i) => (
            <div key={i} className={`peak-row${d.on ? '' : ' is-off'}`}>
              <b>{DAY_NAMES[lang][i]}</b>
              <Toggle checked={!!d.on} onChange={(v) => setDay(i, { on: v })} />
              {d.on ? (
                <>
                  <HourSelect value={d.from} hours={FROM_HOURS} onChange={(v) => setDay(i, { from: v })} />
                  <HourSelect value={d.to} hours={TO_HOURS} onChange={(v) => setDay(i, { to: v })} />
                </>
              ) : <span className="tiny muted peak-none">{t('peakNone', lang)}</span>}
            </div>
          ))}
        </div>
        <p className="tiny muted mt-1">{t('peakHoursHint', lang)}</p>
      </div>

      <div>
        <div className="label">{t('peakSpecialTitle', lang)}</div>
        <p className="tiny muted">{t('peakSpecialHint', lang)}</p>
        <div className="col gap-2 mt-2">
          {editing.peakSpecial.map((s, i) => (
            <div key={i} className={`peak-special${s.date && s.date < today ? ' is-past' : ''}`}>
              <input className="input" type="date" value={s.date} onChange={(e) => setSpecial(i, { date: e.target.value })} />
              <Toggle checked={!!s.on} onChange={(v) => setSpecial(i, { on: v })} />
              <button type="button" className="btn btn-sm btn-ghost" aria-label={t('delete', lang)} onClick={() => removeSpecial(i)}>
                <Icon name="trash" size={14} />
              </button>
              <div className="peak-times">
                {s.on ? (
                  <>
                    <HourSelect value={s.from} hours={FROM_HOURS} onChange={(v) => setSpecial(i, { from: v })} />
                    <HourSelect value={s.to} hours={TO_HOURS} onChange={(v) => setSpecial(i, { to: v })} />
                  </>
                ) : <span className="tiny muted">{t('peakNone', lang)}</span>}
              </div>
            </div>
          ))}
          {editing.peakSpecial.length < PEAK_SPECIAL_MAX && (
            <button type="button" className="btn btn-sm" style={{ alignSelf: 'flex-start' }} onClick={addSpecial}>
              <Icon name="plus" size={14} /> {t('peakAddSpecial', lang)}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

const PHOTOS = [
  'linear-gradient(135deg,#2456D6 0%,#173B9E 60%,#102A73 100%)',
  'linear-gradient(135deg,#1E7A4C 0%,#3B4D27 70%)',
  'linear-gradient(135deg,#E8743B 0%,#B33A2B 60%,#6E1F33 100%)',
  'linear-gradient(135deg,#7A4CC9 0%,#3D2373 70%)',
]

const EMPTY = {
  name: '', nameTh: '', desc: '', descTh: '', maxPlayers: 4,
  priceOff: 200, pricePeak: 320, open: 9, close: 21,
  peakEnabled: true, peakFrom: 17, peakTo: 21,
  openCourt: false, active: true, photo: PHOTOS[3], blocked: [],
}

export default function Courts() {
  const { lang, courts, saveCourt: persistCourt, deleteCourt, updateCourt, bookings, logAdmin } = useStore()
  const [editing, setEditing] = useState(null)   // court object or EMPTY clone
  const [blocking, setBlocking] = useState(null) // court being blocked
  const [blockForm, setBlockForm] = useState({ date: todayISO(), hour: 12, reason: '' })

  const [peakErr, setPeakErr] = useState('')
  const startEdit = (c) => {
    setPeakErr('')
    setEditing({ peakEnabled: true, ...c, peakByDay: peakWeek(c), peakSpecial: [...(c.peakSpecial || [])] })
  }
  const saveCourt = () => {
    if (!editing.name) return
    const { error, patch } = packPeak(editing, lang)
    if (error) { setPeakErr(error); return }
    persistCourt({ ...editing, ...patch })
    logAdmin(`${editing.id ? 'Edit' : 'Add'} court ${editing.name}`)
    setEditing(null)
  }
  const removeCourt = (c) => {
    const upcoming = bookings.filter((b) => b.courtId === c.id && b.status === 'upcoming').length
    if (upcoming > 0) { alert(t('courtHasBookings', lang, { n: upcoming })); return }
    if (!confirm(`${t('delete', lang)} ${c.name}?`)) return
    deleteCourt(c.id)
    logAdmin(`Delete court ${c.name}`)
  }
  const saveBlock = () => {
    const c = courts.find((x) => x.id === blocking.id)
    updateCourt(blocking.id, { blocked: [...(c?.blocked ?? []), { ...blockForm, hour: +blockForm.hour }] })
    logAdmin(`Block ${blocking.name} ${blockForm.date} ${hourLabel(+blockForm.hour)} — ${blockForm.reason}`)
    setBlocking(null)
  }
  const unblock = (courtId, i) => {
    const c = courts.find((x) => x.id === courtId)
    if (!c) return
    updateCourt(courtId, { blocked: (c.blocked || []).filter((_, j) => j !== i) })
  }
  const set = (k, v) => setEditing((e) => ({ ...e, [k]: v }))

  return (
    <div>
      <div className="row between wrap gap-3">
        <h1 className="a-title">{t('courtMgmt', lang)}</h1>
        <button className="btn btn-lime" onClick={() => startEdit({ ...EMPTY })}>
          <Icon name="plus" size={16} /> {t('addCourt', lang)}
        </button>
      </div>

      <div className="col gap-4 mt-4">
        {courts.map((c) => (
          <div key={c.id} className="card" style={{ overflow: 'hidden' }}>
            <div className="court-photo" style={{ background: c.photo, height: 64 }}>
              <h3>{lang === 'th' ? c.nameTh : c.name}</h3>
            </div>
            <div className="pad-4">
              <div className="row wrap gap-2">
                <span className="chip chip-lime">{t('offPeak', lang)} ฿{c.priceOff}</span>
                {c.peakEnabled !== false
                  ? <span className="chip chip-amber">{t('peak', lang)} {peakSummary(c, lang)} ฿{c.pricePeak}</span>
                  : <span className="chip chip-grey">{t('peakOff', lang)}</span>}
                {c.peakEnabled !== false && (c.peakSpecial || []).some((s) => s.date >= todayISO()) && (
                  <span className="chip chip-amber">
                    {t('peakSpecialCount', lang, { n: c.peakSpecial.filter((s) => s.date >= todayISO()).length })}
                  </span>
                )}
                <span className="chip chip-grey">{hourLabel(c.open)}–{hourLabel(c.close)}</span>
                <span className="chip chip-grey">{t('maxPlayers', lang)} {c.maxPlayers}</span>
                {c.openCourt && <span className="chip chip-blue">Open Court</span>}
                {!c.active && <span className="chip chip-red">{t('inactive', lang)}</span>}
              </div>
              {c.blocked?.length > 0 && (
                <div className="row wrap gap-2 mt-2">
                  {c.blocked.map((b, i) => (
                    <span key={i} className="chip chip-red">
                      🚫 {b.date} {hourLabel(b.hour)} — {b.reason}
                      <button onClick={() => unblock(c.id, i)} style={{ border: 'none', background: 'none', color: 'inherit', fontWeight: 800 }}>✕</button>
                    </span>
                  ))}
                </div>
              )}
              <div className="act-row">
                <span className="act-label">{lang === 'th' ? 'จัดการ' : 'Actions'}</span>
                <button className="btn btn-sm" onClick={() => startEdit(c)}>
                  <Icon name="pencil" size={14} /> {t('edit', lang)}
                </button>
                <button className="btn btn-sm" onClick={() => { setBlocking(c); setBlockForm({ date: todayISO(), hour: 12, reason: '' }) }}>
                  <Icon name="block" size={14} /> {t('blockSlot', lang)}
                </button>
                <button className="btn btn-sm btn-danger" onClick={() => removeCourt(c)}>
                  <Icon name="trash" size={14} /> {t('delete', lang)}
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>

      {editing && (
        <Modal onClose={() => setEditing(null)}>
          <h3 style={{ fontSize: 18 }}>{editing.id ? t('edit', lang) : t('addCourt', lang)}</h3>
          <div className="col gap-3 mt-3">
            <div><label className="label">{t('courtName', lang)} (EN)</label>
              <input className="input" maxLength={60} value={editing.name} onChange={(e) => set('name', e.target.value)} /></div>
            <div><label className="label">{t('courtName', lang)} (TH)</label>
              <input className="input" maxLength={60} value={editing.nameTh} onChange={(e) => set('nameTh', e.target.value)} /></div>
            <div><label className="label">{t('courtDesc', lang)}</label>
              <input className="input" maxLength={140} value={editing.desc} onChange={(e) => set('desc', e.target.value)} /></div>
            <div className="row gap-3">
              <div className="flex-1"><label className="label">{t('priceOffPeak', lang)}</label>
                <input className="input" type="number" min="0" max="99999" value={editing.priceOff} onChange={(e) => set('priceOff', Math.max(0, +e.target.value || 0))} /></div>
              <div className="flex-1"><label className="label">{t('pricePeak', lang)}</label>
                <input className="input" type="number" min="0" max="99999" value={editing.pricePeak} onChange={(e) => set('pricePeak', Math.max(0, +e.target.value || 0))} /></div>
            </div>
            <div className="row between">
              <span className="label" style={{ margin: 0 }}>{t('peakHours', lang)}</span>
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <span className="tiny">{editing.peakEnabled ? t('active', lang) : t('inactive', lang)}</span>
                <Toggle checked={!!editing.peakEnabled} onChange={(v) => set('peakEnabled', v)} />
              </div>
            </div>
            {editing.peakEnabled ? (
              <PeakSchedule editing={editing} setEditing={(fn) => { setPeakErr(''); setEditing(fn) }} lang={lang} />
            ) : (
              <p className="tiny" style={{ color: 'var(--amber)' }}>{t('peakOffNote', lang)}</p>
            )}
            <div className="row gap-3">
              <div className="flex-1"><label className="label">{t('openTime', lang)}</label>
                <select className="select" value={editing.open} onChange={(e) => set('open', +e.target.value)}>
                  {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                </select></div>
              <div className="flex-1"><label className="label">{t('closeTime', lang)}</label>
                <select className="select" value={editing.close} onChange={(e) => set('close', +e.target.value)}>
                  {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                </select></div>
            </div>
            <div>
              <label className="label">{lang === 'th' ? 'รูปสนาม (เลือกธีมสี)' : 'Court photo (pick a theme)'}</label>
              <div className="row gap-2">
                {PHOTOS.map((p) => (
                  <button key={p} onClick={() => set('photo', p)} style={{
                    width: 48, height: 34, borderRadius: 8, background: p, cursor: 'pointer',
                    border: editing.photo === p ? '3px solid var(--stroke)' : '2px solid #ccc',
                  }} />
                ))}
              </div>
            </div>
            <div className="row between">
              <span className="label" style={{ margin: 0 }}>{t('openCourtMode', lang)}</span>
              <Toggle checked={editing.openCourt} onChange={(v) => set('openCourt', v)} />
            </div>
            <div className="row between">
              <span className="label" style={{ margin: 0 }}>{t('active', lang)}</span>
              <Toggle checked={editing.active} onChange={(v) => set('active', v)} />
            </div>
          </div>
          {peakErr && <p className="tiny mt-3" style={{ color: 'var(--red)' }}>{peakErr}</p>}
          <div className="modal-foot">
            <button className="btn" onClick={() => setEditing(null)}>{t('cancel', lang)}</button>
            <button className="btn btn-lime" onClick={saveCourt} disabled={!editing.name}>
              <Icon name="check" size={16} /> {t('save', lang)}
            </button>
          </div>
        </Modal>
      )}

      {blocking && (
        <Modal onClose={() => setBlocking(null)}>
          <h3 style={{ fontSize: 18 }}>🚫 {t('blockSlot', lang)} — {blocking.name}</h3>
          <div className="col gap-3 mt-3">
            <div><label className="label">{t('pickDate', lang)}</label>
              <input className="input" type="date" value={blockForm.date}
                onChange={(e) => setBlockForm((f) => ({ ...f, date: e.target.value }))} /></div>
            <div><label className="label">{t('pickSlot', lang)}</label>
              <select className="select" value={blockForm.hour}
                onChange={(e) => setBlockForm((f) => ({ ...f, hour: e.target.value }))}>
                {Array.from({ length: blocking.close - blocking.open }, (_, i) => {
                  const h = blocking.open + i
                  return <option key={h} value={h}>{hourLabel(h)}</option>
                })}
              </select></div>
            <div><label className="label">{t('blockReason', lang)}</label>
              <input className="input" maxLength={120} value={blockForm.reason} placeholder="Maintenance…"
                onChange={(e) => setBlockForm((f) => ({ ...f, reason: e.target.value }))} /></div>
          </div>
          <div className="modal-foot">
            <button className="btn" onClick={() => setBlocking(null)}>{t('cancel', lang)}</button>
            <button className="btn btn-danger" onClick={saveBlock} disabled={!blockForm.reason}>
              <Icon name="block" size={15} /> {t('confirm', lang)}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
