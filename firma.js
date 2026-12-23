// ============================================================
// CAR HELP S.A.S — firma.js
// Firma electrónica de contratos (módulo independiente).
// Se carga desde server.js dentro de un try/catch: si algo falla aquí,
// el resto del servidor (correos, entregas) sigue funcionando.
// ============================================================
import crypto from 'crypto'
import multer from 'multer'
import fs from 'fs'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

const RESEND_API_KEY = process.env.RESEND_API_KEY
const RESEND_FROM    = process.env.RESEND_FROM || 'Car Help Rent a Car <reservas@carhelp.com.co>'
const FIRMA_URL      = process.env.FIRMA_URL || 'https://app.carhelp.com.co/firmar.html'
const BUCKET         = 'firma-evidencias'
const CORREO_EQUIPO  = process.env.CORREO_EQUIPO || 'reservascarhelp@gmail.com'
const CONTRATO_PDF   = new URL('./contratos/anexo-v1.pdf', import.meta.url)
const LOGO_PNG       = new URL('./contratos/logo.png', import.meta.url)

const OTP_MINUTOS      = 10
const OTP_MAX_INTENTOS = 5
const OTP_MAX_ENVIOS   = 5
const OTP_ESPERA_SEG   = 60

const DOCS = ['cedula_frente_path', 'cedula_reverso_path', 'selfie_path', 'licencia_frente_path', 'licencia_reverso_path']
// "sebastian mesa" / "SEBASTIAN MESA" -> "Sebastian Mesa" (deja intactas las palabras con mayúsculas y minúsculas mezcladas)
const titulo = (t) => String(t).trim().replace(/\s+/g, ' ').split(' ').map((w, i) => {
  if (w !== w.toLowerCase() && w !== w.toUpperCase()) return w
  const l = w.toLowerCase()
  return (i > 0 && ['de', 'del', 'la', 'las', 'los', 'y', 'e'].includes(l)) ? l : l.charAt(0).toUpperCase() + l.slice(1)
}).join(' ')
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')   // acepta texto o Buffer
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

let _sbHistorial = null   // cliente de Supabase (se asigna en registrarFirma) para anotar cada correo en el historial
const aTexto = (h) => String(h || '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<br\s*\/?>|<\/p>|<\/h2>|<\/div>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n').trim()

async function enviarCorreo({ para, asunto, html, adjuntos, hist }) {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY no está configurada')
  let ok = false, error = null, rid = null
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: RESEND_FROM, to: Array.isArray(para) ? para : [para], subject: asunto, html, ...(adjuntos ? { attachments: adjuntos } : {}) }),
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(data?.message || `Resend ${r.status}`)
    ok = true; rid = data?.id || null
    return data
  } catch (e) { error = e.message; throw e }
  finally {
    // hist = { tipo, num_reserva, orden_id, cuerpo? } -> solo se anota si se pide (los correos internos no se anotan)
    if (hist && _sbHistorial) {
      try {
        await _sbHistorial.from('correos_enviados').insert({
          tipo: hist.tipo, num_reserva: hist.num_reserva || null, orden_id: hist.orden_id || null,
          para: Array.isArray(para) ? para.join(', ') : para, asunto: hist.asunto || asunto,
          cuerpo: (hist.cuerpo || aTexto(html)) + (adjuntos && adjuntos.length ? '\n\n[Adjunto: ' + adjuntos.map(a => a.filename).join(', ') + ']' : ''),
          modo: 'automatico', exito: ok, detalle_error: error, resend_id: rid, origen: 'servidor',
        })
      } catch (e) { console.error('[historial correos]', e.message) }
    }
  }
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

// ------------------------------------------------------------
// PDF firmado = contrato original + página de certificado de firma electrónica
// ------------------------------------------------------------
const fechaBogota = (d) => new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', dateStyle: 'long', timeStyle: 'medium' }).format(new Date(d))
const NOMBRES_EV = { creado: 'Contrato generado', enlace_enviado: 'Enlace de firma enviado al correo', otp_enviado: 'Código de verificación enviado al correo',
  correo_verificado: 'Correo verificado con código', guardado_en_drive: 'Copia guardada en Google Drive', documentos_subidos: 'Cédula, licencia de conducción y selfie cargadas', firmado: 'Contrato firmado', cambio_vehiculo: 'Cambio de vehículo notificado al cliente' }


// ---------- Contrato personalizado: carátula con los datos del vehículo y de la reserva + anexo general ----------
const _cop = (n) => '$ ' + String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' COP'
const _fechaHora = (f, h) => {
  if (!f) return '—'
  const [y, m, d] = String(f).slice(0, 10).split('-')
  return `${d}/${m}/${y}${h ? ' a las ' + h : ''}`
}
const _limpio = (t) => String(t == null ? '' : t).replace(/[^\x20-\x7E\u00A0-\u00FF\u2014\u2013\u00B7]/g, '?')
function _envolver(txt, f, size, maxW) {
  const out = []; let linea = ''
  for (const w of _limpio(txt).split(' ')) {
    const t = linea ? linea + ' ' + w : w
    if (f.widthOfTextAtSize(t, size) > maxW && linea) { out.push(linea); linea = w } else linea = t
  }
  if (linea) out.push(linea)
  return out
}

// Reúne los datos del contrato: vehículo "en vivo" desde la base (el que tiene la reserva en el momento de leer/firmar)
// y arrendatario, plazo y valores tal como quedaron fijados al generar el contrato.
async function datosContrato(supabase, c) {
  const r = (c.evidencia && c.evidencia.resumen) || {}
  const k = r.contrato || {}
  let ord = null, veh = null, cli = null
  try {
    if (c.orden_id) {
      const o = await supabase.from('ordenes').select('numero,cliente_id,vehiculo_id,fecha_salida,fecha_retorno,tarifa_diaria,deposito,abono,costo_entrega,costo_recibido,cobro_adicional,km_incluidos,km_extra_valor,ciudad_destino').eq('id', c.orden_id).maybeSingle()
      ord = o.data || null
      if (ord && ord.vehiculo_id) {
        const v = await supabase.from('vehiculos').select('marca,linea,placa,color,anio,chasis,categoria,combustible_tipo,soat_vence').eq('id', ord.vehiculo_id).maybeSingle()
        veh = v.data || null
      }
      if (ord && ord.cliente_id) {
        const cl = await supabase.from('clientes').select('nombre,tipo_doc,documento,telefono,email').eq('id', ord.cliente_id).maybeSingle()
        cli = cl.data || null
      }
    }
  } catch (e) { console.error('[firma] datosContrato', e.message) }
  const a = k.arrendatario || {}, pl = k.plazo || {}, va = k.valores || {}
  const fIni = pl.fecha_inicio || (ord && ord.fecha_salida ? ord.fecha_salida.split('T')[0] : ''), hIni = pl.hora_inicio || (ord && ord.fecha_salida ? (ord.fecha_salida.split('T')[1] || '').slice(0, 5) : '')
  const fFin = pl.fecha_fin || (ord && ord.fecha_retorno ? ord.fecha_retorno.split('T')[0] : ''), hFin = pl.hora_fin || (ord && ord.fecha_retorno ? (ord.fecha_retorno.split('T')[1] || '').slice(0, 5) : '')
  return {
    num_reserva: r.num_reserva || (ord && ord.numero) || '',
    arrendatario: {
      nombre: a.nombre || c.cliente_nombre || (cli && cli.nombre) || '',
      documento: [a.tipo_doc || (cli && cli.tipo_doc) || '', a.num_doc || c.cliente_doc || (cli && cli.documento) || ''].filter(Boolean).join(' '),
      celular: a.celular || (cli && cli.telefono) || '',
      correo: c.cliente_email || a.email || (cli && cli.email) || '',
    },
    vehiculo: veh ? { ...veh } : { marca: r.vehiculo || '', linea: '', placa: '' },
    plazo: { entrega: _fechaHora(fIni, hIni), devolucion: _fechaHora(fFin, hFin), periodos: pl.periodos || '', destinos: (pl.destinos && pl.destinos.length) ? pl.destinos.join(', ') : (ord && ord.ciudad_destino) || '' },
    valores: {
      tarifa: va.tarifa != null ? va.tarifa : (ord && ord.tarifa_diaria) || 0,
      periodos: va.periodos || pl.periodos || 0,
      deposito: va.deposito != null ? va.deposito : (ord && ord.deposito) || 0,
      entrega_recogida: va.entrega_recogida != null ? va.entrega_recogida : ((ord && ord.costo_entrega) || 0) + ((ord && ord.costo_recibido) || 0),
      cobro_adicional: va.cobro_adicional != null ? va.cobro_adicional : (ord && ord.cobro_adicional) || 0,
      descuentos: va.descuentos || 0,
      total: va.total != null ? va.total : null,
      abono: va.abono != null ? va.abono : (ord && ord.abono) || 0,
      saldo: va.saldo != null ? va.saldo : null,
    },
    km: ord ? { incluidos: ord.km_incluidos, extra: ord.km_extra_valor } : null,
  }
}

// Carátula (1 página) + anexo de condiciones generales (15 páginas). Devuelve los bytes del PDF.
async function crearContratoPersonalizado(d) {
  const base = await PDFDocument.load(fs.readFileSync(CONTRATO_PDF))
  const out = await PDFDocument.create()
  const page = out.addPage([595.28, 841.89])
  const serif = await out.embedFont(StandardFonts.TimesRoman), serifB = await out.embedFont(StandardFonts.TimesRomanBold)
  const oro = rgb(0.573, 0.482, 0.208), oro2 = rgb(0.788, 0.682, 0.271), negro = rgb(0.114, 0.114, 0.106), gris = rgb(0.4, 0.4, 0.4)
  const W = 595.28, H = 841.89, M = 50, ANCHO = W - 2 * M
  try {
    const logo = await out.embedPng(fs.readFileSync(LOGO_PNG)); const lw = 90, lh = (logo.height / logo.width) * lw
    page.drawImage(logo, { x: (W - lw) / 2, y: H - 30 - lh, width: lw, height: lh })
  } catch (e) { /* sin logo */ }
  let y = H - 128
  const centro = (t, f, size, color = negro) => { const w = f.widthOfTextAtSize(t, size); page.drawText(t, { x: (W - w) / 2, y, size, font: f, color }); y -= size + 5 }
  centro('CONTRATO DE ALQUILER VEHICULAR', serifB, 15)
  centro('CONDICIONES PARTICULARES' + (d.num_reserva ? '  ·  RESERVA N.º ' + d.num_reserva : ''), serif, 10, gris)
  page.drawLine({ start: { x: W / 2 - 60, y: y + 1 }, end: { x: W / 2 + 60, y: y + 1 }, thickness: 1, color: oro2 }); y -= 16

  const titulo = (t) => {
    page.drawText(t, { x: M, y, size: 8, font: serifB, color: oro })
    page.drawLine({ start: { x: M, y: y - 3 }, end: { x: W - M, y: y - 3 }, thickness: 0.5, color: oro2 })
    y -= 15
  }
  // celdas en 2 columnas
  const celdas = (items) => {
    const colW = ANCHO / 2 - 8
    for (let i = 0; i < items.length; i += 2) {
      const par = items.slice(i, i + 2)
      let alto = 0
      par.forEach(([k, v], j) => {
        const x = M + j * (colW + 16)
        page.drawText(String(k).toUpperCase(), { x, y, size: 6.8, font: serifB, color: gris })
        const ls = _envolver(v || '—', serif, 10, colW).slice(0, 2)
        ls.forEach((l, n) => page.drawText(l, { x, y: y - 11 - n * 11, size: 10, font: serif, color: negro }))
        alto = Math.max(alto, 11 + ls.length * 11)
      })
      y -= alto + 4
    }
    y -= 4
  }
  const a = d.arrendatario, v = d.vehiculo
  titulo('ARRENDADORA')
  celdas([['Razón social', 'Car Help S.A.S.'], ['NIT', '901.697.903-5 · Pereira, Colombia']])
  titulo('ARRENDATARIO')
  celdas([['Nombre completo', a.nombre], ['Documento de identidad', a.documento], ['Celular', a.celular], ['Correo electrónico', a.correo]])
  titulo('VEHÍCULO ARRENDADO')
  const nombreVeh = [v.marca, v.linea].filter(Boolean).join(' ')
  celdas([
    ['Marca y línea', nombreVeh], ['Placa', v.placa ? String(v.placa).toUpperCase() : ''],
    ['Color', v.color], ['Modelo (año)', v.anio ? String(v.anio) : ''],
    ['Clase / gama', v.categoria], ['Combustible', v.combustible_tipo ? String(v.combustible_tipo).charAt(0).toUpperCase() + String(v.combustible_tipo).slice(1) : ''],
    ['N.º de chasis / VIN', v.chasis], ['SOAT vigente hasta', v.soat_vence ? _fechaHora(v.soat_vence, '').trim() : ''],
  ])
  titulo('PLAZO')
  const plz = [['Entrega del vehículo', d.plazo.entrega], ['Devolución del vehículo', d.plazo.devolucion],
    ['Períodos de 24 horas', d.plazo.periodos ? String(d.plazo.periodos) : '']]
  if (d.plazo.destinos) plz.push(['Ciudades de destino', d.plazo.destinos])
  if (d.km && d.km.incluidos) plz.push(['Kilometraje incluido', String(d.km.incluidos) + ' km'])
  celdas(plz)
  titulo('VALORES')
  const va = d.valores
  const lineas = [[`Tarifa por período de 24 horas`, _cop(va.tarifa)]]
  if (va.periodos) lineas.push([`Alquiler (${va.periodos} período${va.periodos === 1 ? '' : 's'} × ${_cop(va.tarifa)})`, _cop(va.periodos * va.tarifa)])
  if (va.deposito > 0) lineas.push(['Depósito de garantía', _cop(va.deposito)])
  if (va.entrega_recogida > 0) lineas.push(['Entrega y recogida del vehículo', _cop(va.entrega_recogida)])
  if (va.cobro_adicional > 0) lineas.push(['Cobros adicionales', _cop(va.cobro_adicional)])
  if (va.descuentos > 0) lineas.push(['Descuentos', '- ' + _cop(va.descuentos)])
  const fila = (k, val, negrita) => {
    const f = negrita ? serifB : serif
    page.drawText(_limpio(k), { x: M, y, size: 10, font: f, color: negro })
    const w = f.widthOfTextAtSize(_limpio(val), 10); page.drawText(_limpio(val), { x: W - M - w, y, size: 10, font: f, color: negro }); y -= 14
  }
  lineas.forEach(([k, val], i) => { if (i === 0 && va.total != null) return; fila(k, val) })
  if (va.total != null) {
    page.drawLine({ start: { x: M, y: y + 9 }, end: { x: W - M, y: y + 9 }, thickness: 0.5, color: oro2 })
    fila('TOTAL', _cop(va.total), true)
    fila('Abono recibido', _cop(va.abono))
    fila('Saldo pendiente', _cop(va.saldo != null ? va.saldo : Math.max(va.total - va.abono, 0)), true)
  } else {
    fila('Abono recibido', _cop(va.abono))
  }
  y -= 8
  const legal = 'Estas condiciones particulares y el Anexo de condiciones generales del arrendamiento (páginas siguientes) conforman un solo contrato. El estado del vehículo, el kilometraje y el nivel de combustible se dejan registrados en el Acta de Entrega. Al firmar, el Arrendatario declara que los datos de esta página son correctos y que acepta el contrato completo.'
  const continuidad = 'Prórrogas y cambio de vehículo. Mientras el Arrendatario no haya devuelto el vehículo, este contrato y su Anexo siguen vigentes, sin necesidad de una nueva firma, para toda prórroga de la renta y para cualquier vehículo que Car Help le entregue en sustitución del inicial (por falla, mantenimiento, siniestro, solicitud del Arrendatario u otra causa). Cada cambio se le notifica al correo electrónico verificado en este contrato mediante un anexo con los datos del nuevo vehículo (marca, placa, color, año y chasis), la fecha del cambio y los valores que apliquen, y queda registrado con fecha y hora. Desde ese momento las condiciones de este contrato rigen sobre el nuevo vehículo.'
  const ls = _envolver(legal, serif, 8.5, ANCHO).concat([''], _envolver(continuidad, serif, 8.5, ANCHO))
  ls.forEach((l) => { page.drawText(l, { x: M, y, size: 8.5, font: serif, color: gris }); y -= 11 })
  page.drawText('Car Help S.A.S. · NIT 901.697.903-5 · Condiciones particulares del contrato de alquiler vehicular', { x: M, y: 24, size: 7.5, font: serif, color: gris })

  const pags = await out.copyPages(base, base.getPageIndices())
  pags.forEach((pg) => out.addPage(pg))
  return Buffer.from(await out.save())
}

// ---------- Anexo de cambio de vehículo: se arma solo con los datos del contrato ya firmado ----------
async function crearAnexoCambioVehiculo({ c, ord, vehAnt, vehNuevo, n, fechaCambio, motivo, cobro, nuevoTotal, saldo, ahora }) {
  const out = await PDFDocument.create()
  const page = out.addPage([595.28, 841.89])
  const serif = await out.embedFont(StandardFonts.TimesRoman), serifB = await out.embedFont(StandardFonts.TimesRomanBold)
  const oro = rgb(0.573, 0.482, 0.208), oro2 = rgb(0.788, 0.682, 0.271), negro = rgb(0.114, 0.114, 0.106), gris = rgb(0.4, 0.4, 0.4)
  const W = 595.28, H = 841.89, M = 50, ANCHO = W - 2 * M
  try {
    const logo = await out.embedPng(fs.readFileSync(LOGO_PNG)); const lw = 90, lh = (logo.height / logo.width) * lw
    page.drawImage(logo, { x: (W - lw) / 2, y: H - 30 - lh, width: lw, height: lh })
  } catch (e) { /* sin logo */ }
  let y = H - 128
  const centro = (t, f, size, color = negro) => { const w = f.widthOfTextAtSize(t, size); page.drawText(t, { x: (W - w) / 2, y, size, font: f, color }); y -= size + 5 }
  const r = (c.evidencia && c.evidencia.resumen) || {}
  const numReserva = r.num_reserva || (ord && ord.numero) || ''
  centro(`ANEXO N.º ${n} · CAMBIO DE VEHÍCULO`, serifB, 15)
  centro(`Contrato de alquiler vehicular${numReserva ? ' · Reserva N.º ' + numReserva : ''}`, serif, 10, gris)
  page.drawLine({ start: { x: W / 2 - 60, y: y + 1 }, end: { x: W / 2 + 60, y: y + 1 }, thickness: 1, color: oro2 }); y -= 16
  const titulo = (t) => { page.drawText(t, { x: M, y, size: 8, font: serifB, color: oro }); page.drawLine({ start: { x: M, y: y - 3 }, end: { x: W - M, y: y - 3 }, thickness: 0.5, color: oro2 }); y -= 15 }
  const celdas = (items) => {
    const colW = ANCHO / 2 - 8
    for (let i = 0; i < items.length; i += 2) {
      let alto = 0
      items.slice(i, i + 2).forEach(([k, v], j) => {
        const x = M + j * (colW + 16)
        page.drawText(String(k).toUpperCase(), { x, y, size: 6.8, font: serifB, color: gris })
        const ls = _envolver(v || '—', serif, 10, colW).slice(0, 2)
        ls.forEach((l, q) => page.drawText(l, { x, y: y - 11 - q * 11, size: 10, font: serif, color: negro }))
        alto = Math.max(alto, 11 + ls.length * 11)
      })
      y -= alto + 4
    }
    y -= 4
  }
  const mayus = (t) => t ? String(t).charAt(0).toUpperCase() + String(t).slice(1) : ''
  const vlista = (v) => [['Marca y línea', [v.marca, v.linea].filter(Boolean).join(' ')], ['Placa', v.placa ? String(v.placa).toUpperCase() : ''], ['Color', v.color], ['Modelo (año)', v.anio ? String(v.anio) : ''], ['Clase / gama', v.categoria], ['Combustible', mayus(v.combustible_tipo)], ['N.º de chasis / VIN', v.chasis], ['SOAT vigente hasta', v.soat_vence ? _fechaHora(v.soat_vence, '').trim() : '']]
  titulo('CONTRATO ORIGINAL QUE SIGUE VIGENTE')
  celdas([['Arrendatario', c.cliente_nombre], ['Documento', c.cliente_doc],
    ['Firmado electrónicamente el', c.firmado_en ? fechaBogota(c.firmado_en) : ''], ['Correo verificado', c.cliente_email],
    ['Huella SHA-256 del contrato firmado', c.pdf_firmado_hash ? String(c.pdf_firmado_hash).slice(0, 32) + '...' : '']])
  titulo('VEHÍCULO ANTERIOR'); celdas(vlista(vehAnt || {}))
  titulo('VEHÍCULO NUEVO (desde la fecha del cambio)'); celdas(vlista(vehNuevo || {}))
  titulo('CAMBIO')
  const ch = [['Fecha desde la que aplica', _fechaHora(fechaCambio, '').trim()], ['Registrado el (hora Colombia)', fechaBogota(ahora)]]
  if (motivo) ch.push(['Motivo', motivo])
  if (cobro > 0) ch.push(['Cobro adicional', _cop(cobro)])
  if (nuevoTotal != null && cobro > 0) { ch.push(['Nuevo total de la renta', _cop(nuevoTotal)]); if (saldo != null) ch.push(['Saldo pendiente', _cop(saldo)]) }
  celdas(ch)
  const texto = `El Arrendatario firmó electrónicamente el contrato de alquiler vehicular de la reserva ${numReserva || ''} el ${c.firmado_en ? fechaBogota(c.firmado_en).replace(/\.$/, '') : ''}. Ese contrato, con su Anexo de condiciones generales, continúa vigente y se aplica íntegramente al vehículo nuevo descrito arriba desde la fecha indicada, sin necesidad de una nueva firma, mientras el Arrendatario no haya devuelto los vehículos. Las obligaciones del Arrendatario sobre el vehículo anterior se mantienen hasta su devolución. El estado del vehículo nuevo se deja registrado en el Acta de Entrega. Este anexo se notifica al correo electrónico verificado en el contrato y queda registrado con fecha y hora. Si el Arrendatario no está de acuerdo con algún dato, debe informarlo de inmediato a Car Help por WhatsApp al +57 310 743 6082.`
  _envolver(texto, serif, 8.8, ANCHO).forEach((l) => { page.drawText(l, { x: M, y, size: 8.8, font: serif, color: gris }); y -= 11.5 })
  page.drawText(`Car Help S.A.S. · NIT 901.697.903-5 · Anexo N.º ${n} de cambio de vehículo`, { x: M, y: 24, size: 7.5, font: serif, color: gris })
  return Buffer.from(await out.save())
}

// Si algo falla al personalizar, el cliente igual puede leer y firmar el anexo general (no se bloquea la firma)
async function contratoParaFirma(supabase, c) {
  try { return await crearContratoPersonalizado(await datosContrato(supabase, c)) }
  catch (e) { console.error('[firma] contrato personalizado', e.message); return fs.readFileSync(CONTRATO_PDF) }
}

async function generarPdfFirmado({ original, c, nom, doc, ahora, ip, ua, contratoHash, eventos, firmaPng }) {
  const pdf = await PDFDocument.load(original)
  const page = pdf.addPage([595.28, 841.89])
  const serif = await pdf.embedFont(StandardFonts.TimesRoman)
  const serifB = await pdf.embedFont(StandardFonts.TimesRomanBold)
  const mono = await pdf.embedFont(StandardFonts.Courier)
  const oro = rgb(0.573, 0.482, 0.208), oro2 = rgb(0.788, 0.682, 0.271), negro = rgb(0.114, 0.114, 0.106), gris = rgb(0.4, 0.4, 0.4)
  const W = 595.28, M = 56
  try {
    const logo = await pdf.embedPng(fs.readFileSync(LOGO_PNG))
    const lw = 110, lh = (logo.height / logo.width) * lw
    page.drawImage(logo, { x: (W - lw) / 2, y: 841.89 - 40 - lh, width: lw, height: lh })
  } catch (e) { /* sin logo */ }
  let y = 841.89 - 150
  const centro = (t, f, size, color = negro) => { const w = f.widthOfTextAtSize(t, size); page.drawText(t, { x: (W - w) / 2, y, size, font: f, color }); y -= size + 6 }
  centro('CERTIFICADO DE FIRMA ELECTRÓNICA', serifB, 15, negro)
  page.drawLine({ start: { x: W / 2 - 60, y: y + 2 }, end: { x: W / 2 + 60, y: y + 2 }, thickness: 1, color: oro2 }); y -= 18
  const wrap = (txt, f, size, maxW) => {
    const out = []; let linea = ''
    for (const w of String(txt).replace(/[^\x20-\x7E\u00A0-\u00FF\u2014\u2013\u00B7]/g, '?').split(' ')) {
      const t = linea ? linea + ' ' + w : w
      if (f.widthOfTextAtSize(t, size) > maxW && linea) { out.push(linea); linea = w } else linea = t
    }
    if (linea) out.push(linea); return out
  }
  const fila = (k, v, opts = {}) => {
    const f = opts.mono ? mono : serif, size = opts.size || 10
    page.drawText(k.toUpperCase(), { x: M, y, size: 7.5, font: serifB, color: oro })
    y -= 12
    for (const l of wrap(v || '—', f, size, W - 2 * M)) { page.drawText(l, { x: M, y, size, font: f, color: negro }); y -= size + 3 }
    y -= 5
  }
  const r = (c.evidencia && c.evidencia.resumen) || {}
  fila('Documento', 'Contrato de alquiler vehicular — condiciones particulares (vehículo y reserva) y anexo de condiciones generales — Car Help S.A.S. (NIT 901.697.903-5)')
  const yFirmante = y
  fila('Firmante', `${nom} · Documento ${doc}`)
  fila('Correo verificado', c.cliente_email)
  const li = (c.evidencia && c.evidencia.licencia) || null
  if (li) fila('Licencia de conducción', `N.º ${li.numero} · Categoría ${li.categoria} · Vence ${li.vencimiento}`)
  if (r.num_reserva) fila('Reserva', [r.num_reserva, r.vehiculo, r.fechas].filter(Boolean).join(' · '))
  const cv = c.evidencia && c.evidencia.contrato_vehiculo
  if (cv && (cv.placa || cv.marca)) fila('Vehículo del contrato', [[cv.marca, cv.linea].filter(Boolean).join(' '), cv.placa, cv.color, cv.anio, cv.chasis ? 'Chasis ' + cv.chasis : ''].filter(Boolean).join(' · '))
  fila('Fecha y hora de la firma (Colombia)', fechaBogota(ahora))
  fila('Fecha y hora UTC', ahora.toISOString())
  fila('Dirección IP', ip || '—', { mono: true })
  const dp = c.evidencia && c.evidencia.dispositivo
  if (dp) fila('Tipo de dispositivo', `Celular o tableta con pantalla táctil${dp.pantalla ? ' (' + dp.pantalla + ' px)' : ''}`, { size: 9 })
  const ub = c.evidencia && c.evidencia.ubicacion
  if (ub) fila('Ubicación del dispositivo al firmar (GPS del navegador)', `Lat ${ub.lat}, Lng ${ub.lng} · precisión aprox. ${ub.precision_m} m · maps.google.com/?q=${ub.lat},${ub.lng}`, { size: 9 })
  fila('Dispositivo / navegador', ua || '—', { size: 8 })
  fila('Huella digital SHA-256 del contrato (condiciones particulares + anexo)', contratoHash, { mono: true, size: 8 })
  const ev = (c.evidencia || {})
  if (firmaPng) {   // firma dibujada por el cliente, a la derecha de los datos del firmante
    try {
      const img = await pdf.embedPng(firmaPng)
      const bw = 190, bh = 74, bx = W - M - bw, by = yFirmante - bh + 8
      page.drawText('FIRMA DEL ARRENDATARIO', { x: bx, y: yFirmante, size: 7.5, font: serifB, color: oro })
      const esc = Math.min((bw - 12) / img.width, (bh - 22) / img.height)
      const iw = img.width * esc, ih = img.height * esc
      page.drawImage(img, { x: bx + (bw - iw) / 2, y: by + 12, width: iw, height: ih })
      page.drawLine({ start: { x: bx, y: by + 10 }, end: { x: bx + bw, y: by + 10 }, thickness: 0.6, color: oro2 })
      page.drawText(nom, { x: bx, y: by, size: 7.5, font: serif, color: gris })
    } catch (e) { console.error('[firma] firma manuscrita en pdf', e.message) }
  }
  fila('SHA-256 · cédula (frente)', ev.frente_sha256 || '—', { mono: true, size: 7.5 })
  fila('SHA-256 · cédula (reverso)', ev.reverso_sha256 || '—', { mono: true, size: 7.5 })
  fila('SHA-256 · licencia de conducción (frente)', ev.licencia_frente_sha256 || '—', { mono: true, size: 7.5 })
  fila('SHA-256 · licencia de conducción (reverso)', ev.licencia_reverso_sha256 || '—', { mono: true, size: 7.5 })
  fila('SHA-256 · selfie', ev.selfie_sha256 || '—', { mono: true, size: 7.5 })
  if (ev.selfie_modo) fila('Selfie', ev.selfie_modo === 'camara_en_vivo' ? 'Tomada en vivo con la cámara desde la página de firma' : 'Tomada con la cámara del dispositivo', { size: 9 })
  if (firmaPng) fila('SHA-256 · firma dibujada', ev.firma_manuscrita_sha256 || '—', { mono: true, size: 7.5 })
  page.drawText('REGISTRO DE EVENTOS', { x: M, y, size: 7.5, font: serifB, color: oro }); y -= 13
  for (const e of eventos.filter(x => x.evento !== 'otp_incorrecto')) {
    const t = `${fechaBogota(e.created_at)} — ${NOMBRES_EV[e.evento] || e.evento}`
    page.drawText(t, { x: M, y, size: 8.5, font: serif, color: negro }); y -= 11.5
    if (y < 120) break
  }
  page.drawText(`${fechaBogota(ahora)} — Contrato firmado`, { x: M, y, size: 8.5, font: serif, color: negro }); y -= 18
  const nota = 'El firmante declaró haber leído y aceptado este Anexo y autorizó el tratamiento de sus datos personales, incluida su imagen, documento de identidad y licencia de conducción como evidencia de identidad. La firma se realizó mediante enlace personal, verificación de correo electrónico con código de un solo uso, carga de documento de identidad, licencia de conducción y fotografía, y trazo de la firma del firmante en pantalla y registro de la ubicación del dispositivo con su autorización. La evidencia original se conserva cifrada en los servidores de Car Help S.A.S. Firma electrónica simple conforme a la Ley 527 de 1999 y el Decreto 2364 de 2012.'
  for (const l of wrap(nota, serif, 8, W - 2 * M)) { page.drawText(l, { x: M, y, size: 8, font: serif, color: gris }); y -= 10.5 }
  pdf.setTitle('Contrato de alquiler vehicular — firmado'); pdf.setAuthor('Car Help S.A.S.')
  return await pdf.save()
}

export function registrarFirma(app, { supabase }) {
  _sbHistorial = supabase
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 5 } })

  const otpVigente = (h, e) => !!(h && e && new Date(e) >= new Date())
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

  // ------------------------------------------------------------
  // Google Drive: se activa solo si existen DRIVE_WEBHOOK_URL y DRIVE_SECRET
  // ------------------------------------------------------------
  async function guardarEnDrive({ c, nom, doc, ahora, ip, pdf, pdfHash, contratoHash, firmaPng }) {
    const url = process.env.DRIVE_WEBHOOK_URL, secreto = process.env.DRIVE_SECRET
    if (!url || !secreto) return
    const r = (c.evidencia && c.evidencia.resumen) || {}
    const archivos = [{ nombre: 'Contrato-firmado.pdf', mime: 'application/pdf', base64: Buffer.from(pdf).toString('base64') }]
    for (const [col, nombre] of [['cedula_frente_path', 'Cedula-frente'], ['cedula_reverso_path', 'Cedula-reverso'], ['licencia_frente_path', 'Licencia-frente'], ['licencia_reverso_path', 'Licencia-reverso'], ['selfie_path', 'Selfie']]) {
      if (!c[col]) continue
      const { data, error } = await supabase.storage.from(BUCKET).download(c[col])
      if (error) throw new Error(`no pude leer ${nombre}: ${error.message}`)
      const ext = c[col].split('.').pop() || 'jpg'
      archivos.push({ nombre: `${nombre}.${ext}`, mime: `image/${ext === 'jpg' ? 'jpeg' : ext}`, base64: Buffer.from(await data.arrayBuffer()).toString('base64') })
    }
    if (firmaPng) archivos.push({ nombre: 'Firma-dibujada.png', mime: 'image/png', base64: firmaPng.toString('base64') })
    const partes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ahora).split('-')
    const datos = [
      `Cliente: ${nom}`, `Documento: ${doc}`, `Correo: ${c.cliente_email}`,
      (c.evidencia && c.evidencia.licencia) ? `Licencia: N.º ${c.evidencia.licencia.numero} · Categoría ${c.evidencia.licencia.categoria} · Vence ${c.evidencia.licencia.vencimiento}` : null,
      r.num_reserva ? `Reserva: ${r.num_reserva}` : null, r.vehiculo ? `Vehículo: ${r.vehiculo}` : null, r.fechas ? `Fechas: ${r.fechas}` : null,
      `Firmado: ${fechaBogota(ahora)} (hora Colombia)`, `IP: ${ip}`,
      (c.evidencia && c.evidencia.ubicacion) ? `Ubicación al firmar: ${c.evidencia.ubicacion.lat}, ${c.evidencia.ubicacion.lng} (±${c.evidencia.ubicacion.precision_m} m) https://maps.google.com/?q=${c.evidencia.ubicacion.lat},${c.evidencia.ubicacion.lng}` : null,
      `SHA-256 contrato original: ${contratoHash}`, `SHA-256 PDF firmado: ${pdfHash}`, `ID interno: ${c.id}`,
    ].filter(Boolean).join('\n')
    const resp = await fetch(url, {
      method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ secreto, anio: partes[0], mes: partes[1], dia: partes[2], cliente: nom, reserva: r.num_reserva || '', datos, archivos }),
      signal: AbortSignal.timeout(60000),
    })
    const d = await resp.json().catch(() => ({}))
    if (!resp.ok || !d.ok) throw new Error(d.error || `Drive respondió ${resp.status}`)
    await actualizar(c.id, { evidencia: { ...(c.evidencia || {}), acepta_contrato: true, firmante: { nombre: nom, documento: doc }, drive_url: d.url } })
    await evento(c.id, 'guardado_en_drive', null, { url: d.url })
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
    await enviarCorreo({ para: c.cliente_email, asunto: 'Tu contrato de alquiler Car Help — listo para firmar', html, hist: { tipo: 'firma_enlace', num_reserva: c.evidencia?.resumen?.num_reserva, orden_id: c.orden_id, cuerpo: 'Se envió al cliente el enlace personal para leer y firmar el contrato en línea (vence en 7 días). Por seguridad el enlace no se guarda en el historial.' } })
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
      documentos: DOCS.every(col => c[col]),
      otp_activo: otpVigente(c.otp_hash, c.otp_expira) || otpVigente(c.otp_hash_prev, c.otp_expira_prev),
      firmado_en: c.firmado_en, resumen: (c.evidencia && c.evidencia.resumen) || {},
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
      // El código anterior sigue valiendo hasta que venza: si el cliente sale al correo y la página se reinicia,
      // el código que ya vio no se pierde aunque se haya pedido otro.
      otp_hash_prev: otpVigente(c.otp_hash, c.otp_expira) ? c.otp_hash : null,
      otp_expira_prev: otpVigente(c.otp_hash, c.otp_expira) ? c.otp_expira : null,
      otp_hash: sha256(`${codigo}:${c.token}`),
      otp_expira: new Date(Date.now() + OTP_MINUTOS * 60000).toISOString(),
      otp_intentos: 0, otp_envios: c.otp_envios + 1, otp_ultimo_envio: new Date().toISOString(),
    })
    const html = plantilla('Tu código de verificación', `
      <p style="font-size:14px;line-height:1.6;margin:0 0 14px;text-align:center">Usa este código para continuar con la firma de tu contrato:</p>
      <p style="text-align:center;margin:0 0 14px"><span style="display:inline-block;font-size:30px;letter-spacing:.4em;padding:10px 18px 10px 26px;border:1px solid #C9AE45;background:#FCFBEF;color:#1D1D1B">${codigo}</span></p>
      <p style="font-size:12px;color:#666;text-align:center;margin:0">Vence en ${OTP_MINUTOS} minutos. No lo compartas con nadie.</p>
      <p style="text-align:center;margin:18px 0 6px"><a href="${FIRMA_URL}?t=${c.token}&c=${codigo}" style="display:inline-block;background:#1D1D1B;color:#D6BA4B;text-decoration:none;padding:12px 28px;font-size:13px;letter-spacing:.1em;text-transform:uppercase">Verificar y continuar</a></p>
      <p style="font-size:12px;color:#666;text-align:center;margin:0">Toca el botón para continuar sin escribir el código.</p>`)
    await enviarCorreo({ para: c.cliente_email, asunto: `${codigo} es tu código de verificación Car Help`, html, hist: { tipo: 'firma_codigo', num_reserva: c.evidencia?.resumen?.num_reserva, orden_id: c.orden_id, asunto: 'Código de verificación Car Help (código no guardado)', cuerpo: 'Se envió un código de verificación de un solo uso para firmar el contrato. Por seguridad el código no se guarda.' } })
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
    const vigA = otpVigente(c.otp_hash, c.otp_expira), vigB = otpVigente(c.otp_hash_prev, c.otp_expira_prev)
    if (!vigA && !vigB) return res.status(400).json({ error: 'El código venció. Pide uno nuevo.' })
    if (c.otp_intentos >= OTP_MAX_INTENTOS) return res.status(429).json({ error: 'Demasiados intentos. Pide un código nuevo.' })
    const h = sha256(`${codigo}:${c.token}`)
    const igual = (x) => !!x && x.length === h.length && crypto.timingSafeEqual(Buffer.from(h), Buffer.from(x))
    const ok = (vigA && igual(c.otp_hash)) || (vigB && igual(c.otp_hash_prev))
    if (!ok) {
      await actualizar(c.id, { otp_intentos: c.otp_intentos + 1 })
      await evento(c.id, 'otp_incorrecto', req)
      return res.status(400).json({ error: 'Código incorrecto.', intentos_restantes: OTP_MAX_INTENTOS - c.otp_intentos - 1 })
    }
    await actualizar(c.id, { estado: 'verificado', email_verificado_en: new Date().toISOString(), otp_hash: null, otp_expira: null, otp_hash_prev: null, otp_expira_prev: null, otp_intentos: 0 })
    await evento(c.id, 'correo_verificado', req)
    res.json({ ok: true })
  }))

  // ---- 5) Subir cédula (frente y reverso) y selfie ----
  app.post('/api/firma/:token/documentos',
    upload.fields([{ name: 'frente', maxCount: 1 }, { name: 'reverso', maxCount: 1 }, { name: 'selfie', maxCount: 1 }, { name: 'licencia_frente', maxCount: 1 }, { name: 'licencia_reverso', maxCount: 1 }]),
    envolver(async (req, res) => {
      const c = await cargar(req.params.token)
      if (!c) return res.status(404).json({ error: 'Enlace no válido' })
      if (c.estado !== 'verificado' || vencido(c)) return res.status(403).json({ error: 'Primero verifica tu correo.' })
      const campos = {}
      for (const [nombre, col] of [['frente', 'cedula_frente_path'], ['reverso', 'cedula_reverso_path'], ['selfie', 'selfie_path'], ['licencia_frente', 'licencia_frente_path'], ['licencia_reverso', 'licencia_reverso_path']]) {
        const f = req.files?.[nombre]?.[0]
        if (!f) continue
        if (!/^image\/(jpeg|png|webp|heic|heif)$/i.test(f.mimetype)) return res.status(400).json({ error: 'Solo se aceptan fotos (JPG, PNG, WEBP o HEIC).' })
        const ext = (f.mimetype.split('/')[1] || 'jpg').replace('jpeg', 'jpg')
        const ruta = `${c.id}/${nombre}-${Date.now()}.${ext}`
        const { error } = await supabase.storage.from(BUCKET).upload(ruta, f.buffer, { contentType: f.mimetype, upsert: false })
        if (error) throw new Error(error.message)
        campos[col] = ruta
        campos.evidencia = { ...(c.evidencia || {}), ...(campos.evidencia || {}), [`${nombre}_sha256`]: sha256(f.buffer) }
      }
      if (!Object.keys(campos).length) return res.status(400).json({ error: 'No se recibió ninguna foto.' })
      if (campos.selfie_path) {   // cómo se tomó la selfie: cámara en vivo de la página o captura del dispositivo
        const modo = req.body && req.body.selfie_modo === 'camara_en_vivo' ? 'camara_en_vivo' : 'captura_dispositivo'
        campos.evidencia = { ...(c.evidencia || {}), ...(campos.evidencia || {}), selfie_modo: modo }
      }
      await actualizar(c.id, campos)
      await evento(c.id, 'documentos_subidos', req, { campos: Object.keys(campos).filter(k => k !== 'evidencia') })
      const todo = DOCS.every(col => campos[col] || c[col])
      res.json({ ok: true, completo: todo })
    }))

  // ---- 6) Ver el contrato (PDF original) ----
  app.get('/api/firma/:token/contrato', envolver(async (req, res) => {
    const c = await cargar(req.params.token)
    if (!c || c.estado === 'cancelado') return res.status(404).json({ error: 'Enlace no válido' })
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', 'inline; filename="Contrato-Car-Help.pdf"')
    res.send(await contratoParaFirma(supabase, c))
  }))

  // ---- 6b) Código QR del enlace (para pasar la firma del computador al celular) ----
  app.get('/api/firma/:token/qr.svg', envolver(async (req, res) => {
    const c = await cargar(req.params.token)
    if (!c || c.estado === 'cancelado') return res.status(404).json({ error: 'Enlace no válido' })
    const { default: qrcode } = await import('qrcode-generator')
    const q = qrcode(0, 'M'); q.addData(`${FIRMA_URL}?t=${c.token}`); q.make()
    res.setHeader('Content-Type', 'image/svg+xml'); res.setHeader('Cache-Control', 'no-store')
    res.send(q.createSvgTag({ cellSize: 6, margin: 2, scalable: true }))
  }))

  // ---- 7) Firmar: genera el PDF con el certificado de evidencia ----
  app.post('/api/firma/:token/firmar', envolver(async (req, res) => {
    const c = await cargar(req.params.token)
    if (!c) return res.status(404).json({ error: 'Enlace no válido' })
    if (c.estado === 'firmado') return res.status(409).json({ error: 'Este contrato ya fue firmado' })
    if (c.estado !== 'verificado' || vencido(c)) return res.status(403).json({ error: 'Primero verifica tu correo.' })
    if (!DOCS.every(col => c[col])) return res.status(400).json({ error: 'Faltan documentos: cédula (frente y reverso), licencia de conducción (frente y reverso) y selfie.' })
    const { nombre, documento, acepta, autoriza_datos, licencia_numero, licencia_categoria, licencia_vencimiento, firma_imagen, ubicacion, dispositivo } = req.body || {}
    if (!acepta || !autoriza_datos) return res.status(400).json({ error: 'Debes aceptar el contrato y autorizar el tratamiento de tus datos.' })
    const nom = titulo(String(nombre || '').slice(0, 120)), doc = String(documento || '').trim().slice(0, 40)
    if (nom.length < 3 || doc.length < 5) return res.status(400).json({ error: 'Escribe tu nombre completo y tu número de documento.' })

    const lic = { numero: String(licencia_numero || '').trim().slice(0, 30), categoria: String(licencia_categoria || '').trim().slice(0, 4).toUpperCase(), vencimiento: String(licencia_vencimiento || '').trim() }
    if (lic.numero.length < 5 || !/^(A1|A2|B1|B2|B3|C1|C2|C3)$/.test(lic.categoria) || !/^\d{4}-\d{2}-\d{2}$/.test(lic.vencimiento)) return res.status(400).json({ error: 'Completa los datos de tu licencia: número, categoría y fecha de vencimiento.' })
    if (!/^(B1|B2|B3|C1|C2|C3)$/.test(lic.categoria)) return res.status(400).json({ error: 'Para alquilar un vehículo se requiere licencia de categoría B1 o superior (B1, B2, B3, C1, C2 o C3). Las categorías A1 y A2 son solo para motocicletas.' })
    const hoyBogota = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date())
    if (lic.vencimiento < hoyBogota) return res.status(400).json({ error: 'Tu licencia de conducción está vencida. No es posible firmar el contrato con una licencia vencida.' })
    // solo desde celular o tableta (el iPad se identifica como Mac: se reconoce por su pantalla táctil)
    const uaMovil = /Android|iPhone|iPad|iPod|Mobile/i.test(uaDe(req)) || (/Macintosh/.test(uaDe(req)) && Number(dispositivo && dispositivo.tactil) > 1)
    if (!uaMovil) return res.status(403).json({ error: 'Por seguridad, este contrato solo se puede firmar desde un celular o una tableta. Abre el enlace desde tu celular.' })
    const disp = { tipo: 'celular_o_tableta', tactil: Number(dispositivo && dispositivo.tactil) || 0, pantalla: String((dispositivo && dispositivo.pantalla) || '').slice(0, 20) }
    // ubicación (coordenadas que entrega el navegador tras el permiso del cliente)
    const la = Number(ubicacion && ubicacion.lat), lo = Number(ubicacion && ubicacion.lng), pr = Math.round(Number(ubicacion && ubicacion.precision_m))
    if (!ubicacion || !Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180 || (la === 0 && lo === 0))
      return res.status(400).json({ error: 'Necesitamos la ubicación de tu dispositivo para firmar. Toca "Compartir mi ubicación" y acepta el permiso.' })
    const ubi = { lat: Number(la.toFixed(6)), lng: Number(lo.toFixed(6)), precision_m: Number.isFinite(pr) ? pr : null }
    // firma dibujada (PNG en data URL, trazo sobre fondo transparente)
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(firma_imagen || ''))
    const firmaPng = m ? Buffer.from(m[1], 'base64') : null
    if (!firmaPng || firmaPng.length < 600 || firmaPng.length > 250000 || firmaPng.subarray(0, 4).toString('hex') !== '89504e47')
      return res.status(400).json({ error: 'Dibuja tu firma en el recuadro antes de firmar.' })
    const firmaRuta = `${c.id}/firma-manuscrita.png`
    const upF = await supabase.storage.from(BUCKET).upload(firmaRuta, firmaPng, { contentType: 'image/png', upsert: true })
    if (upF.error) throw new Error(upF.error.message)
    c.evidencia = { ...(c.evidencia || {}), licencia: lic, ubicacion: ubi, dispositivo: disp, firma_manuscrita_path: firmaRuta, firma_manuscrita_sha256: sha256(firmaPng) }

    const ahora = new Date()
    const ip = ipDe(req), ua = uaDe(req)
    const original = await contratoParaFirma(supabase, c)
    try { const dc = await datosContrato(supabase, c); c.evidencia = { ...c.evidencia, contrato_vehiculo: { ...dc.vehiculo }, contrato_valores: dc.valores } } catch (e) { /* solo auditoría */ }
    const contratoHash = sha256(original)
    const { data: evs } = await supabase.from('firma_eventos').select('evento,created_at').eq('contrato_id', c.id).order('created_at', { ascending: true })

    const pdf = await generarPdfFirmado({ original, c, nom, doc, ahora, ip, ua, contratoHash, eventos: evs || [], firmaPng })
    const pdfHash = sha256(Buffer.from(pdf))
    const ruta = `${c.id}/contrato-firmado.pdf`
    const up = await supabase.storage.from(BUCKET).upload(ruta, Buffer.from(pdf), { contentType: 'application/pdf', upsert: true })
    if (up.error) throw new Error(up.error.message)

    await actualizar(c.id, {
      estado: 'firmado', firmado_en: ahora.toISOString(), firma_ip: ip, firma_user_agent: ua,
      cliente_nombre: nom, cliente_doc: doc, contrato_hash: contratoHash,
      pdf_firmado_path: ruta, pdf_firmado_hash: pdfHash,
      autoriza_datos: true, autoriza_datos_en: ahora.toISOString(),
      evidencia: { ...c.evidencia, acepta_contrato: true, firmante: { nombre: nom, documento: doc } },
    })
    c.evidencia = { ...c.evidencia, acepta_contrato: true, firmante: { nombre: nom, documento: doc } }
    await evento(c.id, 'firmado', req, { contrato_sha256: contratoHash, pdf_sha256: pdfHash })

    res.json({ ok: true })   // el cliente ya firmó: lo demás (correos y Drive) se hace en segundo plano

    // Copia al cliente y al equipo (si falla, la firma sigue válida)
    try {
      const adj = [{ filename: 'Contrato-Car-Help-firmado.pdf', content: Buffer.from(pdf).toString('base64') }]
      const html = plantilla('Contrato firmado', `
        <p style="font-size:14px;line-height:1.6;margin:0 0 12px">Hola ${nom.split(' ')[0]},</p>
        <p style="font-size:14px;line-height:1.6;margin:0">Recibimos tu firma. Adjuntamos tu copia del contrato con el certificado de firma electrónica. Guárdala para tus registros. ¡Gracias por elegir Car Help!</p>`)
      await enviarCorreo({ para: c.cliente_email, asunto: 'Tu contrato Car Help firmado', html, adjuntos: adj, hist: { tipo: 'firma_copia', num_reserva: c.evidencia?.resumen?.num_reserva, orden_id: c.orden_id } })
      const r = (c.evidencia && c.evidencia.resumen) || {}
      await enviarCorreo({ para: CORREO_EQUIPO, asunto: `Contrato firmado: ${nom}${r.num_reserva ? ' · ' + r.num_reserva : ''}`,
        html: plantilla('Contrato firmado', `<p style="font-size:14px;line-height:1.6;margin:0">${nom} (${doc}) firmó el contrato${r.num_reserva ? ' de la reserva ' + r.num_reserva : ''}. Va adjunto el PDF con el certificado. La cédula, la licencia de conducción y la selfie están guardadas en el espacio privado.</p>${c.evidencia && c.evidencia.ubicacion ? `<p style="font-size:14px;line-height:1.6;margin:10px 0 0">Ubicación al firmar: <a href="https://maps.google.com/?q=${c.evidencia.ubicacion.lat},${c.evidencia.ubicacion.lng}">ver en el mapa</a> (precisión aprox. ${c.evidencia.ubicacion.precision_m} m)</p>` : ''}`), adjuntos: adj })
    } catch (e) { console.error('[firma] correo de copia', e.message) }

    // Copia ordenada en Google Drive (año / mes / día / cliente)
    await guardarEnDrive({ c, nom, doc, ahora, ip, pdf, pdfHash, contratoHash, firmaPng }).catch(e => console.error('[firma] drive', e.message))
  }))

  // ---- 8) Descargar el PDF firmado (quien tenga el enlace personal) ----
  app.get('/api/firma/:token/pdf', envolver(async (req, res) => {
    const c = await cargar(req.params.token)
    if (!c || c.estado !== 'firmado' || !c.pdf_firmado_path) return res.status(404).json({ error: 'Aún no hay contrato firmado' })
    const { data, error } = await supabase.storage.from(BUCKET).download(c.pdf_firmado_path)
    if (error) throw new Error(error.message)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', 'attachment; filename="Contrato-Car-Help-firmado.pdf"')
    res.send(Buffer.from(await data.arrayBuffer()))
  }))


  // ---- 9) Cambio de vehículo: anexo automático sobre el contrato YA firmado (sin volver a firmar ni a llenar datos) ----
  app.post('/api/firma/cambio-vehiculo', envolver(async (req, res) => {
    const { orden_id, vehiculo_anterior_id, fecha_cambio, motivo, cobro_adicional, nuevo_total, saldo } = req.body || {}
    if (!/^[0-9a-f-]{36}$/i.test(String(orden_id || ''))) return res.status(400).json({ error: 'Reserva no válida' })
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha_cambio || ''))) return res.status(400).json({ error: 'Fecha del cambio no válida' })
    const { data: cs, error: eC } = await supabase.from('firma_contratos').select('*').eq('orden_id', orden_id).eq('estado', 'firmado').order('firmado_en', { ascending: false }).limit(1)
    if (eC) throw new Error(eC.message)
    const c = cs && cs[0]
    if (!c) return res.status(404).json({ error: 'sin_contrato_firmado' })
    const { data: ord } = await supabase.from('ordenes').select('id,numero,vehiculo_id').eq('id', orden_id).maybeSingle()
    if (!ord || !ord.vehiculo_id) return res.status(404).json({ error: 'Reserva no encontrada' })
    if (ord.vehiculo_id === vehiculo_anterior_id) return res.status(409).json({ error: 'El cambio aún no está aplicado en la reserva' })
    const campos = 'marca,linea,placa,color,anio,chasis,categoria,combustible_tipo,soat_vence'
    const { data: vehNuevo } = await supabase.from('vehiculos').select(campos).eq('id', ord.vehiculo_id).maybeSingle()
    const { data: vehAnt } = vehiculo_anterior_id ? await supabase.from('vehiculos').select(campos).eq('id', vehiculo_anterior_id).maybeSingle() : { data: null }
    const { data: evs } = await supabase.from('firma_eventos').select('id,detalle,created_at').eq('contrato_id', c.id).eq('evento', 'cambio_vehiculo').order('created_at', { ascending: false })
    const previos = evs || []
    const ultimo = previos[0]
    if (ultimo && ultimo.detalle && ultimo.detalle.placa_nueva === (vehNuevo && vehNuevo.placa) && ultimo.detalle.fecha_cambio === fecha_cambio && Date.now() - new Date(ultimo.created_at).getTime() < 120000)
      return res.json({ ok: true, repetido: true, n: ultimo.detalle.n })   // doble clic: no se duplica
    const n = previos.length + 1
    const ahora = new Date()
    const cobro = Math.max(Number(cobro_adicional) || 0, 0)
    const pdf = await crearAnexoCambioVehiculo({ c, ord, vehAnt, vehNuevo: vehNuevo || {}, n, fechaCambio: fecha_cambio, motivo: String(motivo || '').slice(0, 200), cobro,
      nuevoTotal: nuevo_total != null ? Number(nuevo_total) : null, saldo: saldo != null ? Number(saldo) : null, ahora })
    const pdfHash = sha256(pdf)
    const ruta = `${c.id}/anexo-cambio-vehiculo-${n}.pdf`
    const up = await supabase.storage.from(BUCKET).upload(ruta, pdf, { contentType: 'application/pdf', upsert: true })
    if (up.error) throw new Error(up.error.message)
    await evento(c.id, 'cambio_vehiculo', req, { n, fecha_cambio, placa_anterior: vehAnt && vehAnt.placa, placa_nueva: vehNuevo && vehNuevo.placa, pdf_path: ruta, pdf_sha256: pdfHash, cobro_adicional: cobro })

    const r = (c.evidencia && c.evidencia.resumen) || {}
    const nomV = (v) => v ? [v.marca, v.linea].filter(Boolean).join(' ') + (v.placa ? ' · ' + String(v.placa).toUpperCase() : '') : '—'
    const html = plantilla('Cambio de vehículo en tu reserva', `
      <p style="font-size:14px;line-height:1.6;margin:0 0 12px">Hola ${String(c.cliente_nombre || '').split(' ')[0]},</p>
      <p style="font-size:14px;line-height:1.6;margin:0 0 12px">Se realizó un cambio de vehículo en tu reserva${r.num_reserva ? ' <b>' + r.num_reserva + '</b>' : ''}:</p>
      <p style="font-size:14px;line-height:1.7;margin:0 0 14px;padding:12px 14px;background:#FCFBEF;border:1px solid #E4DBB9">
        <b>Vehículo anterior:</b> ${nomV(vehAnt)}<br><b>Vehículo nuevo:</b> ${nomV(vehNuevo)}<br><b>Desde:</b> ${_fechaHora(fecha_cambio, '').trim()}${motivo ? '<br><b>Motivo:</b> ' + String(motivo).slice(0, 200) : ''}${cobro > 0 ? '<br><b>Cobro adicional:</b> ' + _cop(cobro) : ''}</p>
      <p style="font-size:14px;line-height:1.6;margin:0 0 12px"><b>No tienes que firmar nada de nuevo.</b> El contrato que firmaste el ${c.firmado_en ? fechaBogota(c.firmado_en) : ''} sigue vigente y aplica también al vehículo nuevo, mientras no hayas devuelto los vehículos. Adjuntamos el anexo con los datos del cambio para tus registros.</p>
      <p style="font-size:12px;color:#666;line-height:1.5;margin:0">Si algún dato no es correcto, escríbenos de inmediato por WhatsApp al +57 310 743 6082.</p>`)
    const adj = [{ filename: `Anexo-${n}-cambio-de-vehiculo.pdf`, content: pdf.toString('base64') }]
    let enviado = false
    try {
      await enviarCorreo({ para: c.cliente_email, asunto: `Cambio de vehículo en tu reserva${r.num_reserva ? ' ' + r.num_reserva : ''} — Car Help`, html, adjuntos: adj, hist: { tipo: 'cambio_vehiculo', num_reserva: r.num_reserva, orden_id: c.orden_id } })
      enviado = true
      await enviarCorreo({ para: CORREO_EQUIPO, asunto: `Anexo de cambio de vehículo: ${c.cliente_nombre}${r.num_reserva ? ' · ' + r.num_reserva : ''}`, html: plantilla('Anexo de cambio de vehículo', `<p style="font-size:14px;line-height:1.6;margin:0">${c.cliente_nombre}: ${nomV(vehAnt)} → ${nomV(vehNuevo)} desde ${_fechaHora(fecha_cambio, '').trim()}. Va adjunto el anexo.</p>`), adjuntos: adj }).catch(() => {})
    } catch (e) { console.error('[firma] correo anexo cambio', e.message) }
    res.json({ ok: true, n, enviado, correo: enmascarar(c.cliente_email) })
  }))

  console.log('✓ Módulo de firma electrónica cargado')
}
