// ============================================================
// CAR HELP S.A.S — firma.js
// Firma electrónica de contratos (módulo independiente).
// Se carga desde server.js dentro de un try/catch: si algo falla aquí,
// el resto del servidor (correos, entregas) sigue funcionando.
// ============================================================
import crypto from 'crypto'
import multer from 'multer'

const RESEND_API_KEY = process.env.RESEND_API_KEY
const RESEND_FROM    = process.env.RESEND_FROM || 'Car Help Rent a Car <reservas@carhelp.com.co>'
const FIRMA_URL      = process.env.FIRMA_URL || 'https://app.carhelp.com.co/firmar.html'
const BUCKET         = 'firma-evidencias'

const OTP_MINUTOS      = 10
const OTP_MAX_INTENTOS = 5
const OTP_MAX_ENVIOS   = 5
const OTP_ESPERA_SEG   = 60

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
const ipDe = (req) => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim()
const uaDe = (req) => String(req.headers['user-agent'] || '').slice(0, 300)
const esToken = (t) => typeof t === 'string' && /^[a-f0-9]{48}$/.test(t)

function enmascarar(email = '') {
  const [u, d] = email.split('@')
  if (!d) return ''
  return `${u.slice(0, 2)}${'•'.repeat(Math.max(2, u.length - 2))}@${d}`
}

function vencido(c) {
  return ['pendiente', 'verificado'].includes(c.estado) && new Date(c.expira_en) < new Date()
}

async function enviarCorreo({ para, asunto, html }) {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY no está configurada')
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: RESEND_FROM, to: [para], subject: asunto, html }),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data?.message || `Resend ${r.status}`)
  return data
}

function plantilla(titulo, cuerpoHtml) {
  return `<div style="background:#f6f4ec;padding:24px 0;font-family:Georgia,'Times New Roman',serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #C9AE45;padding:32px 28px;color:#1D1D1B">
    <div style="text-align:center;letter-spacing:.3em;font-size:20px;color:#927B35;margin-bottom:4px">CAR HELP</div>
    <div style="text-align:center;font-size:11px;letter-spacing:.2em;color:#927B35;margin-bottom:18px">RENT A CAR</div>
    <div style="height:1px;background:#C9AE45;margin:0 40px 22px"></div>
    <h2 style="font-size:17px;font-weight:600;margin:0 0 14px;text-align:center">${titulo}</h2>
    ${cuerpoHtml}
    <div style="height:1px;background:#E4DBB9;margin:26px 0 12px"></div>
    <p style="font-size:11px;color:#777;margin:0;text-align:center">Car Help S.A.S. · NIT 901.697.903-5 · Pereira, Colombia</p>
  </div></div>`
}

export function registrarFirma(app, { supabase }) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 3 } })

  async function cargar(token) {
    if (!esToken(token)) return null
    const { data, error } = await supabase.from('firma_contratos').select('*').eq('token', token).maybeSingle()
    if (error) throw new Error(error.message)
    return data
  }
  async function evento(contratoId, ev, req, detalle = {}) {
    try {
      await supabase.from('firma_eventos').insert({ contrato_id: contratoId, evento: ev, ip: req ? ipDe(req) : null, user_agent: req ? uaDe(req) : null, detalle })
    } catch (e) { console.error('[firma] evento', e.message) }
  }
  async function actualizar(id, campos) {
    const { error } = await supabase.from('firma_contratos').update(campos).eq('id', id)
    if (error) throw new Error(error.message)
  }
  const envolver = (fn) => async (req, res) => {
    try { await fn(req, res) } catch (e) { console.error('[firma]', e); res.status(500).json({ error: 'Error interno. Intenta de nuevo.' }) }
  }

  // ---- 1) Enviar el enlace de firma al cliente (lo llama la app de administración) ----
  app.post('/api/firma/enviar', envolver(async (req, res) => {
    const { token } = req.body || {}
    const c = await cargar(token)
    if (!c) return res.status(404).json({ error: 'Contrato no encontrado' })
    if (c.estado === 'firmado') return res.status(409).json({ error: 'Este contrato ya fue firmado' })
    if (c.estado === 'cancelado' || vencido(c)) return res.status(410).json({ error: 'El enlace venció o fue cancelado. Genera uno nuevo.' })
    const enlace = `${FIRMA_URL}?t=${c.token}`
    const html = plantilla('Contrato de alquiler para firmar', `
      <p style="font-size:14px;line-height:1.6;margin:0 0 12px">Hola${c.cliente_nombre ? ' ' + c.cliente_nombre : ''},</p>
      <p style="font-size:14px;line-height:1.6;margin:0 0 18px">Te enviamos el contrato de alquiler vehicular de Car Help para que lo leas y lo firmes en línea. El proceso toma unos minutos: verificarás tu correo, adjuntarás tu cédula y una selfie, y firmarás.</p>
      <p style="text-align:center;margin:0 0 18px"><a href="${enlace}" style="display:inline-block;background:#1D1D1B;color:#D6BA4B;text-decoration:none;padding:12px 28px;font-size:14px;letter-spacing:.08em;border:1px solid #C9AE45">LEER Y FIRMAR CONTRATO</a></p>
      <p style="font-size:12px;color:#666;line-height:1.5;margin:0">Este enlace es personal y vence en 7 días. Si no esperabas este correo, ignóralo.</p>`)
    await enviarCorreo({ para: c.cliente_email, asunto: 'Tu contrato de alquiler Car Help — listo para firmar', html })
    await evento(c.id, 'enlace_enviado', req, { para: enmascarar(c.cliente_email) })
    res.json({ ok: true })
  }))

  // ---- 2) Datos mínimos para la página de firma ----
  app.get('/api/firma/:token', envolver(async (req, res) => {
    const c = await cargar(req.params.token)
    if (!c) return res.status(404).json({ error: 'Enlace no válido' })
    const estado = vencido(c) ? 'vencido' : c.estado
    res.json({
      estado, nombre: c.cliente_nombre || '', correo: enmascarar(c.cliente_email),
      version: c.contrato_version, expira_en: c.expira_en,
      documentos: !!(c.cedula_frente_path && c.cedula_reverso_path && c.selfie_path),
    })
  }))

  // ---- 3) Enviar código de verificación al correo ----
  app.post('/api/firma/:token/otp', envolver(async (req, res) => {
    const c = await cargar(req.params.token)
    if (!c) return res.status(404).json({ error: 'Enlace no válido' })
    if (c.estado === 'firmado') return res.status(409).json({ error: 'Este contrato ya fue firmado' })
    if (c.estado === 'cancelado' || vencido(c)) return res.status(410).json({ error: 'El enlace venció. Pide uno nuevo a Car Help.' })
    if (c.otp_envios >= OTP_MAX_ENVIOS) return res.status(429).json({ error: 'Superaste el máximo de códigos. Contacta a Car Help.' })
    if (c.otp_ultimo_envio) {
      const seg = (Date.now() - new Date(c.otp_ultimo_envio).getTime()) / 1000
      if (seg < OTP_ESPERA_SEG) return res.status(429).json({ error: `Espera ${Math.ceil(OTP_ESPERA_SEG - seg)} segundos para pedir otro código.` })
    }
    const codigo = String(crypto.randomInt(0, 1000000)).padStart(6, '0')
    await actualizar(c.id, {
      otp_hash: sha256(`${codigo}:${c.token}`),
      otp_expira: new Date(Date.now() + OTP_MINUTOS * 60000).toISOString(),
      otp_intentos: 0, otp_envios: c.otp_envios + 1, otp_ultimo_envio: new Date().toISOString(),
    })
    const html = plantilla('Tu código de verificación', `
      <p style="font-size:14px;line-height:1.6;margin:0 0 14px;text-align:center">Usa este código para continuar con la firma de tu contrato:</p>
      <p style="text-align:center;margin:0 0 14px"><span style="display:inline-block;font-size:30px;letter-spacing:.4em;padding:10px 18px 10px 26px;border:1px solid #C9AE45;background:#FCFBEF;color:#1D1D1B">${codigo}</span></p>
      <p style="font-size:12px;color:#666;text-align:center;margin:0">Vence en ${OTP_MINUTOS} minutos. No lo compartas con nadie.</p>`)
    await enviarCorreo({ para: c.cliente_email, asunto: `${codigo} es tu código de verificación Car Help`, html })
    await evento(c.id, 'otp_enviado', req, { para: enmascarar(c.cliente_email) })
    res.json({ ok: true, correo: enmascarar(c.cliente_email), minutos: OTP_MINUTOS })
  }))

  // ---- 4) Verificar el código ----
  app.post('/api/firma/:token/verificar', envolver(async (req, res) => {
    const c = await cargar(req.params.token)
    if (!c) return res.status(404).json({ error: 'Enlace no válido' })
    if (c.estado === 'firmado') return res.status(409).json({ error: 'Este contrato ya fue firmado' })
    if (c.estado === 'cancelado' || vencido(c)) return res.status(410).json({ error: 'El enlace venció. Pide uno nuevo a Car Help.' })
    const codigo = String(req.body?.codigo || '').replace(/\D/g, '')
    if (codigo.length !== 6) return res.status(400).json({ error: 'El código tiene 6 dígitos.' })
    if (!c.otp_hash || !c.otp_expira || new Date(c.otp_expira) < new Date()) return res.status(400).json({ error: 'El código venció. Pide uno nuevo.' })
    if (c.otp_intentos >= OTP_MAX_INTENTOS) return res.status(429).json({ error: 'Demasiados intentos. Pide un código nuevo.' })
    const ok = crypto.timingSafeEqual(Buffer.from(sha256(`${codigo}:${c.token}`)), Buffer.from(c.otp_hash))
    if (!ok) {
      await actualizar(c.id, { otp_intentos: c.otp_intentos + 1 })
      await evento(c.id, 'otp_incorrecto', req)
      return res.status(400).json({ error: 'Código incorrecto.', intentos_restantes: OTP_MAX_INTENTOS - c.otp_intentos - 1 })
    }
    await actualizar(c.id, { estado: 'verificado', email_verificado_en: new Date().toISOString(), otp_hash: null, otp_expira: null, otp_intentos: 0 })
    await evento(c.id, 'correo_verificado', req)
    res.json({ ok: true })
  }))

  // ---- 5) Subir cédula (frente y reverso) y selfie ----
  app.post('/api/firma/:token/documentos',
    upload.fields([{ name: 'frente', maxCount: 1 }, { name: 'reverso', maxCount: 1 }, { name: 'selfie', maxCount: 1 }]),
    envolver(async (req, res) => {
      const c = await cargar(req.params.token)
      if (!c) return res.status(404).json({ error: 'Enlace no válido' })
      if (c.estado !== 'verificado' || vencido(c)) return res.status(403).json({ error: 'Primero verifica tu correo.' })
      const campos = {}
      for (const [nombre, col] of [['frente', 'cedula_frente_path'], ['reverso', 'cedula_reverso_path'], ['selfie', 'selfie_path']]) {
        const f = req.files?.[nombre]?.[0]
        if (!f) continue
        if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(f.mimetype)) return res.status(400).json({ error: 'Solo se aceptan fotos (JPG, PNG, WEBP o HEIC).' })
        const ext = (f.mimetype.split('/')[1] || 'jpg').replace('jpeg', 'jpg')
        const ruta = `${c.id}/${nombre}-${Date.now()}.${ext}`
        const { error } = await supabase.storage.from(BUCKET).upload(ruta, f.buffer, { contentType: f.mimetype, upsert: false })
        if (error) throw new Error(error.message)
        campos[col] = ruta
        campos.evidencia = { ...(c.evidencia || {}), ...(campos.evidencia || {}), [`${nombre}_sha256`]: sha256(f.buffer.toString('binary')) }
      }
      if (!Object.keys(campos).length) return res.status(400).json({ error: 'No se recibió ninguna foto.' })
      await actualizar(c.id, campos)
      await evento(c.id, 'documentos_subidos', req, { campos: Object.keys(campos).filter(k => k !== 'evidencia') })
      const todo = !!((campos.cedula_frente_path || c.cedula_frente_path) && (campos.cedula_reverso_path || c.cedula_reverso_path) && (campos.selfie_path || c.selfie_path))
      res.json({ ok: true, completo: todo })
    }))

  console.log('✓ Módulo de firma electrónica cargado')
}
