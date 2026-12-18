// Recoge facturas de compra en PDF desde Notificaciones@vyasociados.cl y las envía
// al buzón de Partida Doble (función buzon-facturas en Supabase). Usa su propio cursor
// (UID de IMAP guardado en Supabase), independiente del bot de Telegram.

import tls from 'node:tls';
import { Duplex } from 'node:stream';
import { ClienteImap, leerCabeceras, decodificarPalabra, partirRemitente } from '../src/imap.js';

const {
  CORREO_USUARIO, CORREO_CLAVE, CORREO_IMAP_HOST, PD_CLAVE,
} = process.env;

const PD_URL = 'https://byrgnqvglscadcwdiatg.supabase.co/functions/v1/buzon-facturas';

function exigir(nombre, valor) {
  if (!valor) { console.error(`Falta el dato ${nombre}.`); process.exit(1); }
  return valor;
}

function abrirTls(host, puerto) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port: puerto, servername: host }, () => resolve(socket));
    socket.setTimeout(25000, () => socket.destroy(new Error(`El servidor ${host} no respondió a tiempo`)));
    socket.once('error', reject);
  });
}
function comoSocket(socketTls) {
  const { readable, writable } = Duplex.toWeb(socketTls);
  return { readable, writable, close: () => new Promise((ok) => socketTls.end(() => ok())) };
}
async function llamarPd(body) {
  const r = await fetch(PD_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-clave-servidor': PD_CLAVE },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('Supabase respondió ' + r.status);
  return await r.json();
}

// ---- Extracción de adjuntos PDF de un correo MIME (texto latin1 de los bytes) ----
function nombreAdjunto(cab) {
  const cd = cab['content-disposition'] || '';
  const ct = cab['content-type'] || '';
  let m = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(cd) || /name\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(ct);
  if (m) { try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch (e) { return m[1].trim(); } }
  m = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd) || /name\s*=\s*"?([^";\r\n]+)"?/i.exec(ct);
  if (m) return decodificarPalabra(m[1].trim());
  return 'factura.pdf';
}
function extraerPdfs(cab, cuerpo, nivel = 0) {
  const out = [];
  if (nivel > 4) return out;
  const ct = String(cab['content-type'] || 'text/plain');
  const tipo = ct.split(';')[0].trim().toLowerCase();
  const lim = /boundary\s*=\s*"?([^";\r\n]+)"?/i.exec(ct);
  if (tipo.startsWith('multipart/') && lim) {
    const partes = cuerpo.split('--' + lim[1]);
    for (const parte of partes.slice(1)) {
      if (/^--\s*$/.test(parte.trim())) continue;
      const limpio = parte.replace(/^\r?\n/, '');
      const { cabeceras, cuerpo: cb } = leerCabeceras(limpio);
      if (/^multipart\//i.test(String(cabeceras['content-type'] || ''))) out.push(...extraerPdfs(cabeceras, cb, nivel + 1));
      else pintaAdjunto(cabeceras, cb, out);
    }
    return out;
  }
  pintaAdjunto(cab, cuerpo, out);
  return out;
}
function pintaAdjunto(cab, cuerpo, out) {
  const ct = String(cab['content-type'] || '').toLowerCase();
  const cd = String(cab['content-disposition'] || '').toLowerCase();
  const nombre = nombreAdjunto(cab);
  const esPdf = ct.includes('application/pdf') || /\.pdf"?\s*$/i.test(String(cab['content-disposition'] || ''));
  if (!esPdf) return;
  let b64 = String(cuerpo || '');
  const enc = String(cab['content-transfer-encoding'] || '').toLowerCase();
  if (enc.includes('base64')) b64 = b64.replace(/[^A-Za-z0-9+/=]/g, '');
  else if (enc.includes('quoted-printable')) {
    b64 = b64.replace(/=\r?\n/g, '');
    const bin = b64.replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    b64 = Buffer.from(bin, 'latin1').toString('base64');
  } else {
    b64 = Buffer.from(b64, 'latin1').toString('base64');
  }
  if (!b64 || b64.length < 100) return;
  out.push({ nombre, pdfBase64: b64 });
}

async function principal() {
  exigir('CORREO_USUARIO', CORREO_USUARIO); exigir('CORREO_CLAVE', CORREO_CLAVE);
  exigir('CORREO_IMAP_HOST', CORREO_IMAP_HOST); exigir('PD_CLAVE', PD_CLAVE);
  const estado = await llamarPd({ accion: 'estado' });
  const cursor = estado && estado.uid !== null && estado.uid !== undefined ? Number(estado.uid) : null;

  const socket = await abrirTls(CORREO_IMAP_HOST, Number(process.env.CORREO_IMAP_PUERTO || 993));
  const cliente = new ClienteImap(comoSocket(socket));
  await cliente.entrar(CORREO_USUARIO, CORREO_CLAVE);
  await cliente.abrirBandeja();
  let adjuntos = [];
  let nuevoCursor = cursor;
  try {
    const uids = await cliente.buscarUids('ALL');
    if (!uids.length) { console.log('Bandeja vacía.'); return; }
    if (cursor === null) {
      // Primera vez: no procesar el historial, solo fijar el cursor en el último correo.
      await llamarPd({ accion: 'recibir', uid: Math.max(...uids), adjuntos: [] });
      console.log('Cursor inicial fijado en UID ' + Math.max(...uids));
      return;
    }
    const candidatos = uids.filter((u) => u > cursor).slice(0, 8);
    if (!candidatos.length) { console.log('Sin correos nuevos.'); return; }
    for (const uid of candidatos) {
      nuevoCursor = uid;
      try {
        const datos = await cliente.bruto(uid);
        if (!datos) continue;
        const bruto = Buffer.from(datos).toString('latin1');
        const { cabeceras, cuerpo } = leerCabeceras(bruto);
        const de = partirRemitente(cabeceras.from || '').correo;
        const asunto = decodificarPalabra(cabeceras.subject || '') || '(sin asunto)';
        const fecha = cabeceras.date || '';
        for (const a of extraerPdfs(cabeceras, cuerpo)) {
          if (a.pdfBase64.length > 5_000_000) continue;
          adjuntos.push({ de, asunto, fecha, nombre: a.nombre, pdfBase64: a.pdfBase64 });
        }
      } catch (e) { console.error('Error leyendo UID ' + uid + ': ' + e.message); }
    }
  } finally {
    await cliente.salir();
  }
  console.log(`Facturas PDF encontradas: ${adjuntos.length}`);
  if (adjuntos.length) {
    for (let i = 0; i < adjuntos.length; i += 4) {
      const lote = adjuntos.slice(i, i + 4);
      const r = await llamarPd({ accion: 'recibir', uid: nuevoCursor, adjuntos: lote });
      console.log(`Enviadas ${lote.length} a Partida Doble (guardadas ${r.guardados ?? 0}).`);
    }
  } else if (nuevoCursor !== cursor) {
    await llamarPd({ accion: 'recibir', uid: nuevoCursor, adjuntos: [] });
    console.log('Cursor actualizado.');
  }
}
principal().catch((e) => { console.error('Error en facturas por correo:', e.message || e); process.exit(1); });
