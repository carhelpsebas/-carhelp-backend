/**
 * Car Help — Guardado automático de contratos firmados en Google Drive
 * Crea: Car Help – Contratos firmados / 2026 / 12 - Diciembre / 10 / Cliente - CH-000000
 *
 * IMPORTANTE: cambia CLAVE por una contraseña larga y la MISMA en Railway (DRIVE_SECRET).
 */
const CLAVE = 'CAMBIA-ESTA-CLAVE';
const CARPETA_RAIZ = 'Car Help – Contratos firmados';
const MESES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    if (d.secreto !== CLAVE) return salida({ ok: false, error: 'clave incorrecta' });
    let carpeta = subcarpeta(DriveApp.getRootFolder(), CARPETA_RAIZ);
    carpeta = subcarpeta(carpeta, String(d.anio));
    carpeta = subcarpeta(carpeta, d.mes + ' - ' + MESES[parseInt(d.mes, 10) - 1]);
    carpeta = subcarpeta(carpeta, String(d.dia));
    const nombre = limpiar(d.cliente) + (d.reserva ? ' - ' + limpiar(d.reserva) : '');
    carpeta = subcarpeta(carpeta, nombre);
    (d.archivos || []).forEach(a => {
      const blob = Utilities.newBlob(Utilities.base64Decode(a.base64), a.mime, a.nombre);
      carpeta.createFile(blob);
    });
    carpeta.createFile('Datos del cliente.txt', d.datos || '', MimeType.PLAIN_TEXT);
    return salida({ ok: true, url: carpeta.getUrl() });
  } catch (err) {
    return salida({ ok: false, error: String(err) });
  }
}

function subcarpeta(padre, nombre) {
  const it = padre.getFoldersByName(nombre);
  return it.hasNext() ? it.next() : padre.createFolder(nombre);
}
function limpiar(t) { return String(t || 'Sin nombre').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 80); }
function salida(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
