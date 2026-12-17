import React, { useState, useEffect, useRef } from 'react'
import { useStore } from '../store.jsx'
import { t, fmtDate, fmtDateYear, DICT } from '../i18n.js'
import { slotQuote, sortSlotItems, voucherCoverIndexes, voucherExpired, isoDay } from '../data/index.js'
import { Icon, Modal, hourRangeLabel, printSlip } from '../components/ui.jsx'

const SLIP_MAX_EDGE = 1600
const SLIP_JPEG_Q = 0.82

const SHOP_QR = '/qr-bounce-pickleball.jpg'
const SHOP_QR_FILE = 'qr-bounce-pickleball.jpg'

function isIosLike() {
  const ua = navigator.userAgent || ''
  return /iPhone|iPad|iPod/i.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

function isInAppBrowser() {
  return /Line\/|FBAN|FBAV|Instagram|MicroMessenger/i.test(navigator.userAgent || '')
}

async function loadShopQrFile() {
  const res = await fetch(SHOP_QR)
  const blob = await res.blob()
  return new File([blob], SHOP_QR_FILE, { type: blob.type || 'image/jpeg' })
}

async function shareQrFile(file) {
  if (!file || !navigator.share) return false
  try {
    if (navigator.canShare && !navigator.canShare({ files: [file] })) return false
    await navigator.share({ files: [file], title: 'QR Bounce Pickleball' })
    return true
  } catch (err) {
    if (err?.name === 'AbortError') return true
    return false
  }
}

function downloadQrFile(file) {
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = file.name
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
}

function PayTransfer({ name, no, amount, lang }) {
  const [copied, setCopied] = useState(false)
  const [holdOpen, setHoldOpen] = useState(false)
  const qrFileRef = useRef(null)
  const qrReadyRef = useRef(null)

  useEffect(() => {
    let alive = true
    qrReadyRef.current = loadShopQrFile()
      .then((file) => {
        if (alive) qrFileRef.current = file
        return file
      })
      .catch(() => null)
    return () => { alive = false }
  }, [])

  const copy = async () => {
    if (!no) return
    try {
      await navigator.clipboard.writeText(no)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch { /* ignore */ }
  }

  const saveQr = async () => {
    // Android (Chrome / LINE) already saved via <a download>. Share-sheet and
    // hold-to-save are iPhone-only — those paths replaced the working download.
    if (!isIosLike()) {
      const ready = qrFileRef.current
      if (ready) {
        downloadQrFile(ready)
        return
      }
      const a = document.createElement('a')
      a.href = SHOP_QR
      a.download = SHOP_QR_FILE
      a.rel = 'noopener'
      document.body.appendChild(a)
      a.click()
      a.remove()
      return
    }
    if (isInAppBrowser()) {
      setHoldOpen(true)
      return
    }
    const file = qrFileRef.current || await qrReadyRef.current
    if (await shareQrFile(file)) return
    setHoldOpen(true)
  }

  return (
    <div className="pay-transfer">
      <div className="pay-card">
        <div className="pay-card-qr">
          <img src={SHOP_QR} alt={t('payQrAlt', lang)} />
        </div>
        <div className="pay-card-meta">
          <img className="pay-kbank" src="/kbank.svg" alt="" />
          <div className="pay-card-bank">{t('payBankKbank', lang)}</div>
          {name && <div className="pay-account-name">{name}</div>}
          {no && (
            <button type="button" className="pay-account-no" onClick={copy}
              aria-label={t('copyAccount', lang)} title={t('copyAccount', lang)}>
              <span className="num">{copied ? t('copied', lang) : no}</span>
              <Icon name="copy" size={16} />
            </button>
          )}
          <button type="button" className="btn pay-save-qr" onClick={saveQr}>
            <Icon name="download" size={16} /> {t('saveQrCode', lang)}
          </button>
        </div>
      </div>
      {amount != null && (
        <div className="num pay-pair-amt">฿{amount}</div>
      )}
      {holdOpen && (
        <Modal onClose={() => setHoldOpen(false)} className="pay-qr-save-back">
          <h3>{t('saveQrCode', lang)}</h3>
          <p className="tiny mt-2">{t('saveQrHoldHint', lang)}</p>
          <img
            className="pay-qr-save-img"
            src={SHOP_QR}
            alt={t('payQrAlt', lang)}
          />
        </Modal>
      )}
    </div>
  )
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result || ''))
    r.onerror = () => reject(new Error('read'))
    r.readAsDataURL(file)
  })
}

function compressSlip(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      try {
        let { width: w, height: h } = img
        const scale = Math.min(1, SLIP_MAX_EDGE / Math.max(w, h, 1))
        w = Math.max(1, Math.round(w * scale))
        h = Math.max(1, Math.round(h * scale))
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('canvas')
        ctx.drawImage(img, 0, 0, w, h)
        resolve(canvas.toDataURL('image/jpeg', SLIP_JPEG_Q))
      } catch (e) {
        reject(e)
      } finally {
        URL.revokeObjectURL(url)
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('image'))
    }
    img.src = url
  })
}

async function slipToPayload(file) {
  try {
    return await compressSlip(file)
  } catch {
    const raw = await readFileAsDataUrl(file)
    if (raw.startsWith('data:image/')) return raw
    throw new Error('image')
  }
}

/** Maps a `/api/bookings/pay` error code (or SlipOK numeric code) to a phrase. */
function payErrorKey(code) {
  const key = `slipErr_${code}`
  return DICT[key] ? key : 'slipErr_generic'
}

// step: summary → qr (if promptpay) → success
export default function Booking({ cart, onDone, onBack, initialVoucherId }) {
  const { lang, courts, reloadCourts, user, vouchers, createMultiBooking, settings } = useStore()
  const { date, items: rawItems } = cart
  const items = sortSlotItems(rawItems, courts.map((c) => c.id))

  const [voucherIds, setVoucherIds] = useState([])
  const [step, setStep] = useState('summary')
  const [result, setResult] = useState(null)
  const [slipPreview, setSlipPreview] = useState('')
  const [slipData, setSlipData] = useState('')
  const [slipBusy, setSlipBusy] = useState(false)
  const [slipErr, setSlipErr] = useState('')
  const [priceNote, setPriceNote] = useState(false)
  const fileRef = useRef(null)
  const pickGen = useRef(0)
  const seededVoucher = useRef(false)

  useEffect(() => {
    window.scrollTo(0, 0)
  }, [step])

  useEffect(() => () => {
    if (slipPreview) URL.revokeObjectURL(slipPreview)
  }, [slipPreview])

  const quoteItems = (liveCourts, source = items) => source.map((it) => {
    const court = liveCourts.find((c) => c.id === it.courtId)
    const slotDate = it.date || date
    const q = slotQuote(court, slotDate, it.hour)
    return { ...it, date: slotDate, court, peak: q.peak, price: q.price }
  })
  const amountOf = (rows, ids = voucherIds) => {
    const coveredRows = new Set(voucherCoverIndexes(rows.map((p) => p.price), ids.length))
    return rows.reduce((s, it, i) => s + (coveredRows.has(i) ? 0 : it.price), 0)
  }
  const priced = quoteItems(courts)
  const subtotal = priced.reduce((s, x) => s + x.price, 0)

  useEffect(() => { reloadCourts().catch(() => {}) }, [reloadCourts])
  const myVouchers = vouchers
    .filter((v) => v.userId === user?.id && !v.used && !v.revoked && !voucherExpired(v))
    .sort((a, b) => String(a.expiry || '9999').localeCompare(String(b.expiry || '9999')))
  useEffect(() => {
    if (seededVoucher.current || !initialVoucherId || !priced.length) return
    if (!myVouchers.some((v) => v.id === initialVoucherId)) return
    seededVoucher.current = true
    setVoucherIds((cur) => (
      cur.includes(initialVoucherId) || cur.length >= priced.length ? cur : [initialVoucherId, ...cur]
    ))
  }, [initialVoucherId, myVouchers, priced.length])
  const covered = new Set(voucherCoverIndexes(priced.map((p) => p.price), voucherIds.length))
  const discount = priced.reduce((s, it, i) => s + (covered.has(i) ? it.price : 0), 0)
  const total = subtotal - discount
  // No hardcoded fallback: the server verifies the slip's receiver against
  // these exact settings, so showing an account it doesn't know would invite a
  // transfer nobody can confirm. A PromptPay ID is a phone/tax id, never a bank
  // account number — so the QR only appears when one is actually configured.
  const payName = String(settings.payAccountName || '').trim()
  const payNo = String(settings.payAccountNo || '').replace(/\D/g, '')
  const promptPayId = String(settings.promptPayId || '').replace(/\D/g, '')
  const payReady = !!payNo || !!promptPayId

  const toggleVoucher = (id) => {
    setVoucherIds((cur) => {
      if (cur.includes(id)) return cur.filter((x) => x !== id)
      if (cur.length >= priced.length) return cur
      return [...cur, id]
    })
  }

  const clearSlip = () => {
    setSlipPreview('')
    setSlipData('')
    setSlipErr('')
    setSlipBusy(false)
  }

  const closeQr = () => {
    if (slipBusy) return
    clearSlip()
    setStep('summary')
  }

  // Re-read courts and re-quote. Returns false when the amount on screen is stale.
  const priceStillCurrent = async () => {
    const live = await reloadCourts()
    if (!live.length) throw Object.assign(new Error('network'), { code: 'network' })
    const next = amountOf(quoteItems(live))
    if (next !== total) {
      setPriceNote(true)
      clearSlip()
      setStep('summary')
      return false
    }
    setPriceNote(false)
    return true
  }

  // Nothing is booked until the server says so: price, slip and voucher are all
  // re-checked in `/api/bookings/pay`. Throws with `code` on failure.
  const finish = async (opts = {}) => {
    const r = await createMultiBooking(
      priced.map((it) => ({ courtId: it.courtId, date: it.date, hour: it.hour })),
      { voucherIds, slip: opts.slip })
    setResult(r)
    setStep('success')
    clearSlip()
  }

  const doPay = async () => {
    if (total > 0) {
      if (!payReady) { alert(t('promptPayMissing', lang)); return }
      try {
        if (!(await priceStillCurrent())) return
      } catch (e) {
        setPriceNote(false)
        alert(t(payErrorKey(e?.code), lang))
        return
      }
      setStep('qr')
      return
    }
    if (slipBusy) return
    setSlipBusy(true)
    try {
      if (!(await priceStillCurrent())) { setSlipBusy(false); return }
      await finish()
    } catch (e) {
      console.error('[Bounce] booking failed', e)
      setSlipBusy(false)
      alert(t(payErrorKey(e?.code), lang))
    }
  }

  const onPickSlip = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || slipBusy) return
    const gen = ++pickGen.current
    setSlipErr('')
    setSlipData('')
    setSlipPreview(URL.createObjectURL(file))
    try {
      const data = await slipToPayload(file)
      if (gen !== pickGen.current) return
      setSlipData(data)
    } catch {
      if (gen !== pickGen.current) return
      setSlipPreview('')
      setSlipErr(t('slipErr_image', lang))
    }
  }

  const confirmAndPay = async () => {
    if (!slipData || slipBusy) return
    setSlipBusy(true)
    setSlipErr('')
    try {
      if (!(await priceStillCurrent())) {
        setSlipBusy(false)
        return
      }
    } catch (e) {
      setSlipErr(t(payErrorKey(e?.code), lang))
      setSlipBusy(false)
      return
    }
    setSlipBusy(false)
    const ok = window.confirm(t('confirmSlipAsk', lang, { n: total }))
    if (!ok) return
    setSlipBusy(true)
    try {
      await finish({ slip: slipData })
    } catch (e) {
      console.error('[Bounce] checkout failed', e)
      setSlipErr(t(payErrorKey(e?.code), lang))
      setSlipBusy(false)
    }
  }

  if (step === 'success' && result) {
    const grandTotal = result.bookings.reduce((s, b) => s + b.total, 0)
    const stampsGot = result.bookings.filter((b) => !b.voucherUsed).length
    return (
      <div className="page tc" style={{ paddingTop: 48 }}>
        <img src="/ball.png" className="success-ball" alt="" />
        <h2 className="mt-4" style={{ fontSize: 24 }}>{t('bookingSuccess', lang)}</h2>
        <p className="muted mt-2">{t('bookingRef', lang)}</p>
        <div className="num" style={{ fontSize: 26, letterSpacing: 1 }}>{result.bookings[0].ref}</div>
        {result.bookings.length > 1 && (
          <p className="muted mt-1">{result.bookings.length} {lang === 'th' ? 'ช่องเวลา' : 'slots'}</p>
        )}
        <div className="card pad-4 mt-4" style={{ textAlign: 'left' }}>
          {result.bookings.map((b, i) => {
            const c = courts.find((x) => x.id === b.courtId)
            return (
              <div key={b.id} className="row between" style={{ padding: '8px 0', borderBottom: i < result.bookings.length - 1 ? '1px dashed #E3E1D5' : 'none' }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 13.5 }}>{lang === 'th' ? (c?.nameTh || '—') : (c?.name || '—')}</div>
                  <div className="tiny">{fmtDate(b.date, lang)} · {hourRangeLabel(b.hour, b.duration)}</div>
                </div>
                <div className="row gap-2" style={{ alignItems: 'center' }}>
                  <b className="num">{b.total === 0 ? t('free', lang) : `฿${b.total}`}</b>
                  <button className="btn btn-sm btn-ghost" onClick={() => printSlip(b, c, user, lang)} aria-label="download">
                    <Icon name="download" size={13} />
                  </button>
                </div>
              </div>
            )
          })}
          {result.bookings.length > 1 && (
            <div className="row between mt-2" style={{ paddingTop: 8, borderTop: '2px solid var(--stroke)' }}>
              <b>{t('amountPayable', lang)}</b>
              <b className="num">{grandTotal === 0 ? t('free', lang) : `฿${grandTotal}`}</b>
            </div>
          )}
        </div>
        {(stampsGot > 0 || result.voucherEarned) && (
          <div className="card-flat pad-3 mt-4" style={{ background: '#fff', display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 600 }}>
            <Icon name="ball" size={18} />
            {stampsGot > 0 && `+${stampsGot} ${t('stampEarned', lang, { n: stampsGot, s: stampsGot === 1 ? '' : 's' })}`}
            {result.voucherEarned ? (lang === 'th' ? ' → ได้โค้ดฟรี 1 ชม.!' : ' → Free hour code!') : ''}
          </div>
        )}
        <button className="btn btn-pine btn-full btn-lg mt-6" onClick={onDone}>{t('backHome', lang)}</button>
      </div>
    )
  }

  return (
    <div className="page">
      <h2 style={{ fontSize: 21 }}>{t('bookingSummary', lang)}</h2>

      <div className="card-flat pad-4 mt-3">
        {priced.map((it, i) => (
          <div key={`${it.courtId}-${it.hour}`} className="row between" style={{ padding: '7px 0', borderBottom: i < priced.length - 1 ? '1px solid #E3E1D5' : 'none' }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 13.5 }}>{lang === 'th' ? (it.court?.nameTh || '—') : (it.court?.name || '—')}</div>
              <div className="tiny">{fmtDate(date, lang)} · {hourRangeLabel(it.hour)} · {it.peak ? t('peak', lang) : t('offPeak', lang)}</div>
            </div>
            {covered.has(i) ? (
              <span className="num" style={{ textAlign: 'right' }}>
                <span style={{ textDecoration: 'line-through', opacity: 0.45, fontSize: 12 }}>฿{it.price}</span>
                {' '}<b>{t('free', lang)}</b>
              </span>
            ) : (
              <b className="num">฿{it.price}</b>
            )}
          </div>
        ))}
      </div>

      {/* stamp codes — tap to apply, no typing */}
      <div className="card-flat pad-4 mt-3">
        <label className="label"><Icon name="tag" size={14} /> {t('usableCodes', lang)}</label>
        {myVouchers.length === 0 && (
          <div className="tiny mt-1">{t('noUsableCodes', lang)}</div>
        )}
        <div className="col gap-2 mt-2">
          {myVouchers.map((v) => {
            const on = voucherIds.includes(v.id)
            const full = !on && voucherIds.length >= priced.length
            return (
              <div key={v.id} className="card-flat pad-3 row gap-2" style={{ alignItems: 'center' }}>
                <div className="flex-1">
                  <div style={{ fontWeight: 700, fontSize: 14.5 }}>{t('codeHourOff', lang)}</div>
                  <div className="tiny">
                    {isoDay(v.expiry)
                      ? `${t('voucherAnyHour', lang)} · ${t('voucherValidUntil', lang, { d: fmtDateYear(isoDay(v.expiry), lang) })}`
                      : t('codeNoExpiry', lang)}
                  </div>
                </div>
                <button type="button" className={`btn btn-sm ${on ? 'btn-pine' : 'btn-lime'}`}
                  style={{ minHeight: 44 }}
                  disabled={full}
                  onClick={() => toggleVoucher(v.id)}>
                  {on ? `✓ ${t('promoApplied', lang)}` : t('tapUseCode', lang)}
                </button>
              </div>
            )
          })}
        </div>
        {voucherIds.length > 0 && <div className="chip chip-green mt-2">✓ {t('voucherApplied', lang, { n: voucherIds.length })}</div>}
        {myVouchers.length > priced.length && voucherIds.length >= priced.length && (
          <div className="tiny mt-2">{t('voucherPickLimit', lang)}</div>
        )}
      </div>

      {/* totals */}
      <div className="card-pine pad-4 mt-3">
        <div className="row between" style={{ opacity: 0.85, fontSize: 14 }}>
          <span>{t('itemsSelected', lang, { n: items.length })}</span><span>฿{subtotal}</span>
        </div>
        {discount > 0 && (
          <div className="row between" style={{ opacity: 0.85, fontSize: 14 }}>
            <span>{t('discount', lang)}</span><span>−฿{discount}</span>
          </div>
        )}
        <div className="row between mt-1">
          <span style={{ fontWeight: 600 }}>{t('amountPayable', lang)}</span>
          <span className="num" style={{ fontSize: 28, color: 'var(--lime)' }}>{total === 0 ? t('free', lang) : `฿${total}`}</span>
        </div>
      </div>

      {priceNote && (
        <div className="chip chip-red mt-3" style={{ width: '100%', whiteSpace: 'normal', justifyContent: 'center' }}>
          {t('priceChanged', lang)}
        </div>
      )}

      {total > 0 && (
        <div className="mt-3">
          <PayTransfer name={payName} no={payNo} lang={lang} />
          {!payReady && (
            <div className="chip chip-red mt-2" style={{ width: '100%', whiteSpace: 'normal', justifyContent: 'center' }}>
              {t('promptPayMissing', lang)}
            </div>
          )}
        </div>
      )}

      <button className="btn btn-lime btn-full btn-lg mt-4" onClick={doPay}
        disabled={slipBusy || (total > 0 && !payReady)}>
        {total === 0 ? t('confirmBooking', lang) : `${t('payNow', lang)} · ฿${total}`}
      </button>

      {step === 'qr' && (
        <Modal onClose={closeQr}>
          <h3 className="tc" style={{ fontSize: 18 }}>{t('transferTitle', lang)}</h3>
          <p className="tc tiny mt-2">{t('scanToPay', lang)}</p>
          <div className="mt-3">
            <PayTransfer name={payName} no={payNo} amount={total} lang={lang} />
          </div>

          <input ref={fileRef} className="sr-only" type="file" accept="image/*"
            onChange={onPickSlip} disabled={slipBusy} />
          {slipPreview ? (
            <div className="mt-3">
              <img className="slip-preview" src={slipPreview} alt="" />
              <button type="button" className="btn btn-ghost btn-full slip-change mt-2" disabled={slipBusy}
                onClick={() => fileRef.current?.click()}>
                <Icon name="image" size={16} /> {t('changeSlip', lang)}
              </button>
            </div>
          ) : (
            <button type="button" className="pay-proof mt-3" disabled={slipBusy}
              onClick={() => fileRef.current?.click()}>
              <span className="pay-proof-label">{t('attachProof', lang)}</span>
              <span className="btn btn-pine pay-proof-btn">
                <Icon name="upload" size={16} /> {t('uploadProof', lang)}
              </span>
            </button>
          )}

          {slipErr && (
            <div className="chip chip-red mt-3" style={{ width: '100%', whiteSpace: 'normal', justifyContent: 'center' }}>
              {slipErr}
            </div>
          )}

          <button className="btn btn-lime btn-full btn-lg mt-4"
            disabled={!slipData || slipBusy}
            onClick={confirmAndPay}>
            {slipBusy ? t('slipChecking', lang)
              : !slipPreview ? t('confirmSlip', lang)
                : !slipData ? t('slipPreparing', lang)
                  : t('confirmSlip', lang)}
          </button>
        </Modal>
      )}
    </div>
  )
}
