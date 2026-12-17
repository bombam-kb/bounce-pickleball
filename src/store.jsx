import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react'
import {
  createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut,
  sendEmailVerification, sendPasswordResetEmail, onAuthStateChanged, updateProfile,
  signInWithCustomToken,
} from 'firebase/auth'
import {
  collection, doc, getDoc, getDocs, onSnapshot,
  setDoc, updateDoc, deleteDoc, writeBatch, query, where, runTransaction,
} from 'firebase/firestore'
import { auth, db, firebaseReady } from './firebase.js'
import {
  genRef, todayISO, slotQuote, nowLocalISO, sortSlotItems, SEED_SETTINGS, SEED_PAYOUT,
  normalizePhone, hasContactPhone, ADJUST_LIMIT, newVoucherDates, voucherExpired,
} from './data/index.js'
import { sanitizeLegalHtml } from './legalHtml.js'

const Ctx = createContext(null)
export const useStore = () => useContext(Ctx)

// collision-safe ids for docs we create client-side (bookings, vouchers, …)
const nid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
// Firestore keeps the id as the doc key, so never store it in the doc body too
const stripId = ({ id, ...rest }) => rest

// map Firebase Auth error codes → the ERR keys the Login UI knows about
const mapAuthError = (e) => {
  switch (e?.code) {
    case 'auth/email-already-in-use': return 'exists'
    case 'auth/invalid-email': return 'bademail'
    case 'auth/weak-password': return 'shortpass'
    case 'auth/missing-password':
    case 'auth/wrong-password':
    case 'auth/invalid-credential': return 'badpass'
    case 'auth/user-not-found': return 'notfound'
    case 'auth/too-many-requests': return 'toomany'
    case 'auth/network-request-failed': return 'network'
    default: return 'unknown'
  }
}

export function StoreProvider({ children }) {
  const [lang, setLang] = useState(() => localStorage.getItem('bounce_lang') || 'th')

  // ── live data mirrored from Firestore (source of truth = Firestore) ──
  const [courts, setCourts] = useState([])
  const [members, setMembers] = useState([])
  const [bookings, setBookings] = useState([])
  const [vouchers, setVouchers] = useState([])
  const [stampLog, setStampLog] = useState([])
  const [settings, setSettingsState] = useState({ ...SEED_SETTINGS, ...SEED_PAYOUT })
  const [adminLog, setAdminLog] = useState([])
  // `${courtId}|${date}|${hour}` of slots booked by anyone, from
  // /api/slots/taken — customers can no longer read others' bookings
  const [takenSlots, setTakenSlots] = useState(() => new Set())

  // ── session / device state (not business data → kept local) ──
  const [user, setUser] = useState(null)          // logged-in member
  const [isAdmin, setIsAdmin] = useState(false)    // current auth user is staff (in admins/)
  const [authUid, setAuthUid] = useState(null)     // signed-in Firebase uid — drives private listeners
  const [authReady, setAuthReady] = useState(false)
  const accountAttempt = useRef('')
  const [notifications, setNotifications] = useState(() => {
    try { return JSON.parse(localStorage.getItem('bounce_notifs') || '[]') } catch { return [] }
  })

  // shared row mapper + sort
  const rowsOf = (snap, sort) => {
    const r = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    return sort ? r.sort(sort) : r
  }
  const errLog = (name) => (e) => console.error(`[Bounce] ${name} listener`, e)

  // One-shot read of courts so a price edited in another session is what this
  // page quotes. The snapshot listener still keeps the list live afterwards.
  const reloadCourts = useCallback(async () => {
    if (!firebaseReady) return []
    const snap = await getDocs(collection(db, 'courts'))
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    list.sort((a, b) => (a.id < b.id ? -1 : 1))
    setCourts(list)
    return list
  }, [])

  // ── public catalog (courts, settings): readable without auth, so
  //    subscribe once on mount. Demo data is loaded with `npm run seed`. ──
  useEffect(() => {
    if (!firebaseReady) { setAuthReady(true); return }
    const unsubs = []
    unsubs.push(onSnapshot(collection(db, 'courts'),
      (s) => setCourts(rowsOf(s, (a, b) => (a.id < b.id ? -1 : 1))), errLog('courts')))
    unsubs.push(onSnapshot(doc(db, 'config', 'settings'),
      (d) => {
        if (!d.exists()) return
        const data = { ...d.data() }
        // payout fields live on config/payout (auth-only). Ignore them if an
        // old settings doc still carries them so they never sit in the public
        // catalog listener.
        delete data.payAccountName
        delete data.payAccountNo
        delete data.promptPayId
        setSettingsState((prev) => ({
          ...SEED_SETTINGS,
          ...SEED_PAYOUT,
          ...data,
          payAccountName: prev.payAccountName,
          payAccountNo: prev.payAccountNo,
          promptPayId: prev.promptPayId,
        }))
      }, errLog('settings')))
    return () => unsubs.forEach((u) => u && u())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── private collections (members, bookings, vouchers, stampLog, adminLog):
  //    require auth to read, so (re)subscribe whenever the signed-in user
  //    changes. Attaching before login would hit PERMISSION_DENIED and never
  //    recover — leaving these empty even after logging in.
  //
  //    Customers only get their own rows: Firestore rules reject anything
  //    wider, and a whole-collection listener would leak every member's name,
  //    phone and booking history to anyone who opened DevTools. Staff still
  //    need the full picture, so the subscription shape follows the role and
  //    re-attaches when `isAdmin` resolves. ──
  useEffect(() => {
    if (!firebaseReady) return
    if (!authUid) {
      setMembers([]); setBookings([]); setVouchers([]); setStampLog([]); setAdminLog([])
      setTakenSlots(new Set())
      setSettingsState((prev) => ({ ...prev, ...SEED_PAYOUT }))
      return
    }
    const byDateDesc = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)
    const mine = (name) => query(collection(db, name), where('userId', '==', authUid))

    if (!isAdmin) {
      setAdminLog([])
      const unsubs = [
        onSnapshot(doc(db, 'members', authUid),
          (d) => setMembers(d.exists() ? [{ id: d.id, ...d.data() }] : []), errLog('members')),
        onSnapshot(mine('bookings'), (s) => setBookings(rowsOf(s)), errLog('bookings')),
        onSnapshot(mine('vouchers'), (s) => setVouchers(rowsOf(s, byDateDesc)), errLog('vouchers')),
        onSnapshot(mine('stampLog'), (s) => setStampLog(rowsOf(s, byDateDesc)), errLog('stampLog')),
        onSnapshot(doc(db, 'config', 'payout'),
          (d) => {
            const p = d.exists() ? (d.data() || {}) : {}
            setSettingsState((prev) => ({
              ...prev,
              payAccountName: String(p.payAccountName || ''),
              payAccountNo: String(p.payAccountNo || ''),
              promptPayId: String(p.promptPayId || ''),
            }))
          }, errLog('payout')),
      ]
      return () => unsubs.forEach((u) => u && u())
    }

    const unsubs = [
      onSnapshot(collection(db, 'members'), (s) => setMembers(rowsOf(s)), errLog('members')),
      onSnapshot(collection(db, 'bookings'), (s) => setBookings(rowsOf(s)), errLog('bookings')),
      onSnapshot(collection(db, 'vouchers'), (s) => setVouchers(rowsOf(s, byDateDesc)), errLog('vouchers')),
      onSnapshot(collection(db, 'stampLog'), (s) => setStampLog(rowsOf(s, byDateDesc)), errLog('stampLog')),
      onSnapshot(collection(db, 'adminLog'), (s) => setAdminLog(rowsOf(s)), errLog('adminLog')),
      onSnapshot(doc(db, 'config', 'payout'),
        (d) => {
          const p = d.exists() ? (d.data() || {}) : {}
          setSettingsState((prev) => ({
            ...prev,
            payAccountName: String(p.payAccountName || ''),
            payAccountNo: String(p.payAccountNo || ''),
            promptPayId: String(p.promptPayId || ''),
          }))
        }, errLog('payout')),
    ]
    return () => unsubs.forEach((u) => u && u())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authUid, isAdmin])

  // auth session → determine staff vs customer, resolve member doc into `user`
  useEffect(() => {
    if (!firebaseReady) return
    const unsub = onAuthStateChanged(auth, async (fbUser) => {
      setAuthUid(fbUser ? fbUser.uid : null)
      if (fbUser) {
        let admin = false
        try {
          const adminSnap = await getDoc(doc(db, 'admins', fbUser.uid))
          admin = adminSnap.exists()
        } catch (e) { console.error('[Bounce] admin check', e) }
        setIsAdmin(admin)
        if (admin) {
          setUser(null)                                 // staff are not customers
        } else {
          // Email/password accounts must verify; LINE (custom token) has no email verify step.
          const isPassword = fbUser.providerData.some((p) => p.providerId === 'password')
          if (isPassword && !fbUser.emailVerified) {
            setUser(null)
          } else {
            try {
              const snap = await getDoc(doc(db, 'members', fbUser.uid))
              if (snap.exists() && snap.data()?.suspended) {
                await signOut(auth)
                setUser(null)
              } else if (snap.exists()) {
                setUser({ id: snap.id, ...snap.data() })
              } else setUser(null)
            } catch (e) { console.error('[Bounce] load member', e) }
          }
        }
      } else {
        setIsAdmin(false)
        setUser(null)
      }
      setAuthReady(true)
    })
    return unsub
  }, [])

  // keep the logged-in user's stamps/bookings live as members updates;
  // also drop the session the moment staff flip `suspended` on a live user
  useEffect(() => {
    if (!user) return
    const fresh = members.find((m) => m.id === user.id)
    if (!fresh) return
    if (fresh.suspended) {
      signOut(auth).catch(() => {})
      setUser(null)
      return
    }
    setUser((u) => ({ ...u, ...fresh }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [members])

  // persist device-local bits
  useEffect(() => {
    try { localStorage.setItem('bounce_notifs', JSON.stringify(notifications.slice(0, 50))) } catch { /* quota */ }
  }, [notifications])

  const switchLang = useCallback((l) => {
    setLang(l)
    localStorage.setItem('bounce_lang', l)
  }, [])

  // ── admin (staff) auth via Firebase — must be listed in the admins/ collection ──
  const adminLogin = useCallback(async (email, password) => {
    if (!firebaseReady) return { error: 'notconfigured' }
    try {
      const cred = await signInWithEmailAndPassword(auth, email.trim().toLowerCase(), password)
      const adminSnap = await getDoc(doc(db, 'admins', cred.user.uid))
      if (!adminSnap.exists()) { await signOut(auth); return { error: 'notadmin' } }
      return { ok: true } // onAuthStateChanged sets isAdmin
    } catch (e) {
      return { error: mapAuthError(e) }
    }
  }, [])
  const adminLogout = useCallback(async () => {
    try { if (firebaseReady && auth.currentUser) await signOut(auth) } catch { /* ignore */ }
    setIsAdmin(false)
  }, [])

  // clears device-local state only — does not wipe the shared Firestore data
  const resetDemo = useCallback(async () => {
    try { if (firebaseReady && auth.currentUser) await signOut(auth) } catch { /* ignore */ }
    localStorage.removeItem('bounce_notifs')
    window.location.reload()
  }, [])

  // ── LINE login: custom token from /api/auth/line (see api/_lib/lineExchange.js) ──
  const completeLineLogin = useCallback(async (firebaseToken) => {
    if (!firebaseReady) return { error: 'notconfigured' }
    try {
      const cred = await signInWithCustomToken(auth, firebaseToken)
      const snap = await getDoc(doc(db, 'members', cred.user.uid))
      if (snap.exists() && snap.data().suspended) {
        await signOut(auth)
        return { error: 'suspended' }
      }
      return { ok: true } // onAuthStateChanged populates `user`
    } catch (e) {
      return { error: mapAuthError(e) }
    }
  }, [])

  // Only the phone field. Stamps, bookings and coupons on this account are left alone.
  const saveMyPhone = useCallback(async (phone) => {
    if (!firebaseReady || !user) return { error: 'auth' }
    const digits = normalizePhone(phone)
    if (!hasContactPhone(digits)) return { error: 'badphone' }
    await updateDoc(doc(db, 'members', user.id), { phone: digits })
    setUser((u) => (u && u.id === user.id ? { ...u, phone: digits } : u))
    return { ok: true }
  }, [user])

  const logout = useCallback(async () => {
    try { if (firebaseReady && auth.currentUser) await signOut(auth) } catch { /* ignore */ }
    setUser(null)
  }, [])

  // ── notifications (in-app + browser Notification API when granted) ──
  const notify = useCallback((title, body) => {
    setNotifications((ns) => [
      { id: nid('n'), title, body, date: nowLocalISO(), read: false }, ...ns,
    ].slice(0, 50))
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try { new Notification(title, { body, icon: '/favicon.svg' }) } catch { /* not supported */ }
    }
  }, [])
  const markNotifsRead = useCallback(() =>
    setNotifications((ns) => ns.map((n) => (n.read ? n : { ...n, read: true }))), [])

  // ── email auth via Firebase Auth (verification is a link Firebase emails) ──
  const registerEmail = useCallback(async (name, email, password, phone) => {
    if (!firebaseReady) return { error: 'notconfigured' }
    const em = email.trim().toLowerCase()
    const digits = normalizePhone(phone)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return { error: 'bademail' }
    if (password.length < 8) return { error: 'shortpass' }
    if (!hasContactPhone(digits)) return { error: 'badphone' }
    try {
      const cred = await createUserWithEmailAndPassword(auth, em, password)
      try { await updateProfile(cred.user, { displayName: name.trim() }) } catch { /* non-fatal */ }
      const member = {
        name: name.trim(), email: em, phone: digits, channel: 'email',
        country: lang === 'th' ? 'TH' : '—', lang, avatar: '🏓',
        stamps: 0, bookingsYear: 0, suspended: false,
        joined: todayISO(), birthday: null,
      }
      await setDoc(doc(db, 'members', cred.user.uid), member)
      await sendEmailVerification(cred.user)
      await signOut(auth)     // must verify via the emailed link before first login
      return { ok: true, email: em }
    } catch (e) {
      return { error: mapAuthError(e) }
    }
  }, [lang])

  const loginEmail = useCallback(async (email, password) => {
    if (!firebaseReady) return { error: 'notconfigured' }
    const em = email.trim().toLowerCase()
    try {
      const cred = await signInWithEmailAndPassword(auth, em, password)
      if (!cred.user.emailVerified) { await signOut(auth); return { error: 'notverified' } }
      const snap = await getDoc(doc(db, 'members', cred.user.uid))
      if (snap.exists() && snap.data().suspended) { await signOut(auth); return { error: 'suspended' } }
      return { ok: true } // onAuthStateChanged populates `user`
    } catch (e) {
      return { error: mapAuthError(e) }
    }
  }, [])

  // re-send the verification link (needs the credentials from the register form)
  const resendVerification = useCallback(async (email, password) => {
    if (!firebaseReady) return { error: 'notconfigured' }
    try {
      const cred = await signInWithEmailAndPassword(auth, email.trim().toLowerCase(), password)
      if (cred.user.emailVerified) { await signOut(auth); return { alreadyVerified: true } }
      await sendEmailVerification(cred.user)
      await signOut(auth)
      return { ok: true }
    } catch (e) {
      return { error: mapAuthError(e) }
    }
  }, [])

  // Firebase emails a reset link — no in-app code step anymore
  const requestReset = useCallback(async (email) => {
    if (!firebaseReady) return { error: 'notconfigured' }
    try {
      await sendPasswordResetEmail(auth, email.trim().toLowerCase())
      return { ok: true }
    } catch (e) {
      return { error: mapAuthError(e) }
    }
  }, [])

  // ── authenticated call to our own /api/* handlers.
  // Rejects with an Error whose `code` is the server's `error` string. ──
  const apiPost = useCallback(async (url, payload, { optionalAuth = false } = {}) => {
    const current = firebaseReady ? auth.currentUser : null
    if (!current && !optionalAuth) throw Object.assign(new Error('auth'), { code: 'auth' })
    let token = ''
    if (current) {
      try {
        token = await current.getIdToken()
      } catch {
        if (!optionalAuth) throw Object.assign(new Error('auth'), { code: 'auth' })
      }
    }
    let res
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload || {}),
        cache: 'no-store',
      })
    } catch {
      throw Object.assign(new Error('network'), { code: 'network' })
    }
    const json = await res.json().catch(() => ({}))
    if (!res.ok || json.error) {
      throw Object.assign(new Error(json.error || 'unknown'), { code: json.error || 'unknown', data: json })
    }
    return json
  }, [])

  // Shop account numbers (No. 10001…). Assigned on the server so two people
  // cannot take the same number. Staff backfill runs once per missing set;
  // a customer only asks for their own.
  useEffect(() => {
    if (!firebaseReady || !authReady) return
    const missingKey = isAdmin
      ? members.filter((m) => !m.accountNo).map((m) => m.id).sort().join(',')
      : (user && !user.accountNo ? user.id : '')
    if (!missingKey) {
      accountAttempt.current = ''
      return
    }
    if (accountAttempt.current === missingKey) return
    accountAttempt.current = missingKey
    apiPost('/api/account/ensure', isAdmin ? { all: true } : {})
      .catch((e) => console.error('[Bounce] account number', e))
  }, [firebaseReady, authReady, isAdmin, members, user, apiPost])

  // Occupancy for the booking grid. Customers can only read their own
  // bookings, so which slots *other* people took comes from /api/slots/taken —
  // court, date and hour only, no names or amounts. Staff already hold the
  // full `bookings` snapshot and don't need the call.
  // Waits for auth to settle, and changes identity when the signed-in user does,
  // so the grid asks again once login finishes instead of keeping an empty answer.
  const loadTakenSlots = useCallback(async (dates) => {
    const want = [...new Set((dates || []).filter(Boolean))]
    if (!want.length || isAdmin || (firebaseReady && !authReady)) return
    try {
      const res = await apiPost('/api/slots/taken', { dates: want }, { optionalAuth: true })
      setTakenSlots((prev) => {
        const next = new Set(prev)
        // drop the stale view of these dates before re-adding, so a cancelled
        // booking actually frees its slot again
        for (const key of prev) {
          const [, d] = key.split('|')
          if (want.includes(d)) next.delete(key)
        }
        Object.entries(res.taken || {}).forEach(([date, slots]) => {
          (slots || []).forEach((s) => next.add(`${s.courtId}|${date}|${s.hour}`))
        })
        return next
      })
    } catch (e) {
      console.error('[Bounce] taken slots', e)
    }
  }, [apiPost, isAdmin, authReady, authUid])

  // slot status for a court/date/hour
  const slotStatus = useCallback((court, date, hour) => {
    if (hour < court.open || hour >= court.close) return 'closed'
    if ((court.blocked || []).some((b) => b.date === date && b.hour === hour)) return 'closed'
    const now = new Date()
    const slotTime = new Date(date + 'T00:00:00')
    slotTime.setHours(hour)
    if (slotTime <= now) return 'past'
    const taken = takenSlots.has(`${court.id}|${date}|${hour}`) || bookings.some(
      (b) => b.courtId === court.id && b.date === date && b.hour === hour && b.status !== 'cancelled'
    )
    return taken ? 'booked' : 'free'
  }, [bookings, takenSlots])

  // add/subtract stamps for one member; issues a voucher when 10 are reached.
  // reads the current member from the live snapshot (single-shot; callers that
  // add several stamps at once must batch the math themselves — see below).
  const addStamp = useCallback(async (userId, note, delta = 1, by = 'system') => {
    if (!firebaseReady) return { applied: 0, issued: 0 }
    const member = members.find((m) => m.id === userId)
    if (!member) return { applied: 0, issued: 0 }
    const before = member.stamps || 0
    // A removal cannot go below zero, and it never takes back a coupon already issued.
    const applied = delta < 0 ? Math.max(delta, -before) : delta
    if (!applied) return { applied: 0, issued: 0 }
    const batch = writeBatch(db)
    batch.set(doc(db, 'stampLog', nid('s')), { userId, date: todayISO(), delta: applied, note, by })
    let stamps = before + applied
    let issued = 0
    while (stamps >= 10) { stamps -= 10; issued += 1 }
    if (stamps < 0) stamps = 0
    // Admin adjustments must not change "bookings this year" — that count is real checkouts only.
    batch.update(doc(db, 'members', userId), { stamps })
    for (let k = 0; k < issued; k += 1) {
      batch.set(doc(db, 'vouchers', nid('v') + k.toString(36)), {
        userId, ...newVoucherDates(settings), used: false, source: 'stamps',
      })
    }
    await batch.commit()
    return { applied, issued }
  }, [members, settings])

  // ── multi-slot checkout — runs entirely on the server (`/api/bookings/pay`).
  // The browser only says *what* it wants; price, slip verification, voucher
  // ownership and stamp math are all decided there, and Firestore rules block
  // customer writes to bookings/vouchers/stampLog. `slip` is a data-URL of the
  // transfer slip and is required whenever the server total is above ฿0. ──
  const createMultiBooking = useCallback(async (items, { voucherIds, slip } = {}) => {
    const res = await apiPost('/api/bookings/pay', {
      items: items.map((it) => ({ courtId: it.courtId, date: it.date, hour: it.hour })),
      voucherIds: voucherIds || [],
      slip: slip || '',
    })
    const newBookings = res.bookings || []
    const voucherEarned = !!res.voucherEarned
    if (!newBookings.length) throw Object.assign(new Error('unknown'), { code: 'unknown' })
    const grandTotal = newBookings.reduce((s, b) => s + b.total, 0)
    notify(
      newBookings.length > 1
        ? (lang === 'th' ? `✅ จองสำเร็จ ${newBookings.length} รายการ` : `✅ ${newBookings.length} bookings confirmed`)
        : (lang === 'th' ? `✅ จองสำเร็จ ${newBookings[0].ref}` : `✅ Booking confirmed ${newBookings[0].ref}`),
      lang === 'th' ? `ยอดรวม ฿${grandTotal}` : `Total ฿${grandTotal}`)
    if (voucherEarned) {
      notify(lang === 'th' ? '🎁 คุณได้รับ Free Booking 1 ครั้ง!' : '🎁 You earned 1 Free Booking!',
        lang === 'th' ? 'สะสมแสตมป์ครบ 10 ดวงแล้ว' : 'You collected 10 stamps')
    }
    return { bookings: newBookings, voucherEarned }
  }, [apiPost, notify, lang])

  // ── admin: short-lived signed URL for a stored payment slip.
  // The bucket is private; only `/api/admin/slip` can mint a link, and every
  // call is written to adminLog (PDPA access trail). ──
  const fetchSlipUrl = useCallback(async (bookingId) =>
    apiPost('/api/admin/slip', { bookingId }), [apiPost])

  const cancelBooking = useCallback(async (bookingId, by = 'user') => {
    const bk = bookings.find((b) => b.id === bookingId)
    if (!bk) return
    await updateDoc(doc(db, 'bookings', bookingId), { status: 'cancelled' })
    if (!bk.voucherUsed) await addStamp(bk.userId, `Cancelled ${bk.ref} — stamp refund`, -1, by)
    notify(
      lang === 'th' ? `❌ ยกเลิกการจอง ${bk.ref}` : `❌ Booking cancelled ${bk.ref}`,
      bk.voucherUsed
        ? (lang === 'th' ? 'Voucher ที่ใช้ไปจะไม่ถูกคืน' : 'The voucher used is not refunded')
        : (lang === 'th' ? 'แสตมป์จากการจองนี้ถูกหักคืนแล้ว' : 'The stamp from this booking was refunded'))
  }, [bookings, addStamp, notify, lang])

  const logAdmin = useCallback(async (action) => {
    if (!firebaseReady) return
    await setDoc(doc(db, 'adminLog', nid('a')), { date: new Date().toLocaleString(), action })
  }, [])

  // ── admin data mutations (write straight to Firestore) ──
  const saveCourt = useCallback(async (court) => {
    const id = court.id || ('c' + Date.now())
    const data = court.id
      ? court
      : { ...court, nameTh: court.nameTh || court.name, descTh: court.descTh || court.desc }
    await setDoc(doc(db, 'courts', id), stripId({ ...data, id }))
  }, [])
  const deleteCourt = useCallback(async (id) => { await deleteDoc(doc(db, 'courts', id)) }, [])
  const updateCourt = useCallback(async (id, patch) => { await updateDoc(doc(db, 'courts', id), patch) }, [])

  const updateMember = useCallback(async (id, patch) => { await updateDoc(doc(db, 'members', id), patch) }, [])

  const saveSettings = useCallback(async (obj) => {
    const payout = {
      payAccountName: String(obj.payAccountName || '').trim(),
      payAccountNo: String(obj.payAccountNo || '').replace(/\D/g, ''),
      promptPayId: String(obj.promptPayId || '').replace(/\D/g, ''),
    }
    const rest = { ...obj }
    delete rest.payAccountName
    delete rest.payAccountNo
    delete rest.promptPayId
    delete rest.gatewayKey
    ;['payTermsTh', 'payTermsEn', 'appTermsTh', 'appTermsEn'].forEach((k) => {
      rest[k] = sanitizeLegalHtml(rest[k])
    })
    await Promise.all([
      setDoc(doc(db, 'config', 'settings'), rest),
      setDoc(doc(db, 'config', 'payout'), payout),
    ])
  }, [])

  // ── admin manual booking — for phone-in / walk-in customers. Books one or
  //    more slots (any court/date/hour) for a member in a single batch, with
  //    one stamp per booking and any earned free-vouchers. ──
  // pass either `userId` (existing member) or `guest` ({name, phone}) for a
  // walk-in with no account — the guest gets a lightweight member record.
  const adminCreateMultiBooking = useCallback(async ({ userId, guest, items, duration = 60 }) => {
    if (!items.length) return []
    const uid = userId || (guest ? nid('u') : null)
    if (!uid) return []
    const existing = userId ? members.find((m) => m.id === userId) : null

    const liveCourts = await reloadCourts()
    const ordered = sortSlotItems(items, liveCourts.map((c) => c.id))
    const clash = ordered.some((it, i) =>
      ordered.some((o, j) => j !== i && o.courtId === it.courtId && o.date === it.date && o.hour === it.hour)
      || bookings.some((b) => b.courtId === it.courtId && b.date === it.date && b.hour === it.hour && b.status !== 'cancelled')
    )
    if (clash) throw new Error('slot_taken')

    const batch = writeBatch(db)
    const createdAt = nowLocalISO()
    const ref = genRef()          // one reference for the whole booking session
    const newBookings = ordered.map((it) => {
      const court = liveCourts.find((c) => c.id === it.courtId)
      if (!court) throw new Error('court_missing')
      const quote = slotQuote(court, it.date, it.hour)
      if (!quote.ok) throw new Error('price_missing')
      const base = quote.price * (duration / 60)
      return {
        id: nid('b'), ref, userId: uid, courtId: it.courtId, date: it.date, hour: it.hour, duration,
        price: base, discount: 0, total: base, payMethod: 'counter',
        status: 'upcoming', createdAt, voucherUsed: false,
      }
    })
    newBookings.forEach((b) => batch.set(doc(db, 'bookings', b.id), stripId(b)))

    // one stamp per booking (+ earned free-vouchers)
    let stamps = (existing?.stamps || 0) + newBookings.length
    let earned = 0
    while (stamps >= 10) { stamps -= 10; earned += 1 }
    const bookingsYear = (existing?.bookingsYear || 0) + newBookings.length

    if (guest && !userId) {
      // create the walk-in member with its final stamp totals (single write)
      batch.set(doc(db, 'members', uid), {
        name: guest.name.trim(), email: '', phone: (guest.phone || '').trim(),
        channel: 'guest', country: '—', lang, avatar: '🎾',
        stamps, bookingsYear, suspended: false,
        joined: todayISO(), birthday: null,
      })
    } else if (existing) {
      batch.update(doc(db, 'members', uid), { stamps, bookingsYear })
    }

    newBookings.forEach((b) => batch.set(doc(db, 'stampLog', nid('s')), {
      userId: uid, date: todayISO(), delta: 1, note: `Admin booking ${b.ref} (phone/walk-in)`, by: 'admin',
    }))
    for (let k = 0; k < earned; k += 1) {
      batch.set(doc(db, 'vouchers', nid('v') + k.toString(36)), {
        userId: uid, ...newVoucherDates(settings), used: false, source: 'stamps',
      })
    }

    await batch.commit()
    const who = existing?.name ?? guest?.name ?? uid
    await logAdmin(`Booked ${newBookings.length} slot(s) for ${who}${guest && !userId ? ' (guest)' : ''} — ${lang === 'th' ? 'จองให้ลูกค้า (โทร/walk-in)' : 'manual booking (phone/walk-in)'}`)
    return newBookings
  }, [members, bookings, logAdmin, lang, settings, reloadCourts])

  const adminAdjustStamps = useCallback(async (userId, delta, reason) => {
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > ADJUST_LIMIT) return { error: 'bad' }
    const result = await addStamp(userId, `Admin adjust: ${reason}`, delta, 'admin')
    if (!result?.applied) return { error: 'none' }
    await logAdmin(`Adjust stamps ${result.applied > 0 ? '+' : ''}${result.applied} for ${userId} — ${reason}`)
    return { ok: true, applied: result.applied, issued: result.issued }
  }, [addStamp, logAdmin])

  // Add one free-hour code, or revoke one unused code. Revoked codes are
  // marked used so checkout rejects them, and `revoked` keeps them out of
  // the customer's "used" list.
  const adminAdjustVouchers = useCallback(async (userId, delta, reason) => {
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > ADJUST_LIMIT) return { error: 'bad' }
    const member = members.find((m) => m.id === userId)
    const who = member?.accountNo ? `${member.name} (No. ${member.accountNo})` : (member?.name || userId)
    if (delta > 0) {
      const batch = writeBatch(db)
      for (let k = 0; k < delta; k += 1) {
        batch.set(doc(db, 'vouchers', nid('v') + k.toString(36)), {
          userId, ...newVoucherDates(settings), used: false, source: 'admin', note: reason,
        })
      }
      await batch.commit()
    } else {
      const snap = await getDocs(query(collection(db, 'vouchers'), where('userId', '==', userId)))
      const unused = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((v) => !v.used && !v.revoked && !voucherExpired(v))
        .sort((a, b) => String(b.issued || '').localeCompare(String(a.issued || '')) || b.id.localeCompare(a.id))
      const want = -delta
      if (unused.length < want) return { error: 'short', have: unused.length }
      const targets = unused.slice(0, want)
      const revoked = await runTransaction(db, async (tx) => {
        const fresh = []
        for (const target of targets) fresh.push(await tx.get(doc(db, 'vouchers', target.id)))
        if (fresh.some((d) => !d.exists() || d.data()?.used || d.data()?.revoked)) return false
        fresh.forEach((d) => tx.update(d.ref, {
          used: true, revoked: true, revokedAt: todayISO(), revokedReason: reason,
        }))
        return true
      })
      // Used coupons and past bookings stay as they are. A race just asks staff to try again.
      if (!revoked) return { error: 'none' }
    }
    await logAdmin(`Adjust coupons ${delta > 0 ? '+' : ''}${delta} for ${who} — ${reason}`)
    return { ok: true, applied: delta }
  }, [members, logAdmin, settings])

  // Move bookings / codes / stamps from one member onto another (LINE channel switch).
  const adminMergeMembers = useCallback(async (fromId, intoId) => {
    if (!fromId || !intoId || fromId === intoId) return { error: 'same' }
    const from = members.find((m) => m.id === fromId)
    const into = members.find((m) => m.id === intoId)
    if (!from || !into) return { error: 'notfound' }

    const retarget = async (col) => {
      const snap = await getDocs(query(collection(db, col), where('userId', '==', fromId)))
      if (snap.empty) return
      const batch = writeBatch(db)
      snap.docs.forEach((d) => batch.update(d.ref, { userId: intoId }))
      await batch.commit()
    }
    await retarget('bookings')
    await retarget('vouchers')
    await retarget('stampLog')

    const batch = writeBatch(db)
    let stamps = (into.stamps || 0) + (from.stamps || 0)
    let earned = 0
    while (stamps >= 10) { stamps -= 10; earned += 1 }
    batch.update(doc(db, 'members', intoId), {
      stamps,
      bookingsYear: (into.bookingsYear || 0) + (from.bookingsYear || 0),
    })
    for (let k = 0; k < earned; k += 1) {
      batch.set(doc(db, 'vouchers', nid('v') + k.toString(36)), {
        userId: intoId, ...newVoucherDates(settings), used: false, source: 'stamps',
      })
    }
    batch.delete(doc(db, 'members', fromId))
    await batch.commit()
    await logAdmin(`Merge member ${from.name} (${fromId}) → ${into.name} (${intoId})`)
    return { ok: true }
  }, [members, logAdmin, settings])

  const value = {
    lang, switchLang, firebaseReady, authReady,
    courts, reloadCourts, members, bookings, vouchers, stampLog, settings, adminLog,
    saveCourt, deleteCourt, updateCourt, updateMember, saveSettings,
    logAdmin,
    user, completeLineLogin, logout, saveMyPhone, isAdmin, adminLogin, adminLogout, resetDemo,
    registerEmail, loginEmail, requestReset, resendVerification,
    notifications, notify, markNotifsRead,
    slotStatus, loadTakenSlots, createMultiBooking, cancelBooking, fetchSlipUrl,
    adminAdjustStamps, adminAdjustVouchers, adminCreateMultiBooking, adminMergeMembers,
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
