const express = require('express');
const axios = require('axios');

// ---------------------------------------------------------------------------
// GET /api/atencion/diagnostico
//
// Solo consulta (no modifica nada): prueba si TU cuenta puede leer desde la API de
// Mercado Libre las preguntas sin responder, los reclamos abiertos y las devoluciones,
// para decidir qué se puede mostrar en el panel. Reporta el estado de cada prueba.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// GET /api/atencion/preguntas?familia=COLLAR%20TAG%20GATOS
//
// Solo consulta (no responde ni modifica nada, y no guarda nada): preguntas y
// respuestas de las publicaciones de una familia, para armar la base del bot.
// No devuelve datos del comprador (ni ID ni apodo) y tapa los que detecta en
// los textos. Los nombres se detectan por el contexto y puede escaparse alguno:
// hay que revisar los textos antes de usarlos.
// Si falta algo, completas = false y el motivo está en avisos.
// ---------------------------------------------------------------------------
const POR_PAGINA = 50;
const MAX_PAGINAS = 40; // por publicación
const ESTADOS_CON_TEXTO = ['ANSWERED', 'UNANSWERED', 'CLOSED_UNANSWERED'];

// Palabras que pueden venir después de un saludo y no son nombres.
const NO_NOMBRES = new Set(('hola holis buenas buenos buen buena muy dia dias tardes noches como que tal si no ok dale claro ' +
  'gracias muchas mil por a al de del el la los las lo un una te tu su es son esta este estan estamos tenes tenemos tiene ' +
  'para con sin en y o pero queria quisiera consulta disculpa disculpe perdon todo todos bien podes puede puedo se nos ' +
  'somos le les me mi yo vos ustedes hay hoy ahora cuando donde cual cuanto cuantos cada solo tambien ademas saludos ' +
  'aprovecha lleva llevate compra cualquier estimado estimada querido querida nuevamente gato gata perro perra michi ' +
  'exacto perfecto genial excelente correcto obvio listo barbaro bienvenido bienvenida atencion importante ' +
  'collar rastreador jopex mercado libre google apple android iphone ios bluetooth gps').split(' '));
const normal = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const esNombre = (palabra, sigue) => !NO_NOMBRES.has(normal(palabra)) && (/^\p{Lu}/u.test(palabra) || /^\s*[!,.]/.test(sigue) || /^\s+c[oó]mo/i.test(sigue));

function sinDatosPersonales(texto, esRespuesta) {
  let t = String(texto || '')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[correo]')
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '[link]')
    .replace(/(^|[^\w])@[\w.]{3,}/g, '$1[usuario]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, (m) => (m.replace(/\D/g, '').length >= 8 ? '[número]' : m))
    .replace(/((?:me llamo|mi nombre es)\s+)\p{L}+/giu, '$1[nombre]')
    .replace(/(\b[Ss]oy\s+)(\p{Lu}\p{L}+)/gu, (m, antes, p) => (NO_NOMBRES.has(normal(p)) ? m : antes + '[nombre]'))
    .replace(/((?:gracias|saludos|atte)[\s,.!]+)(\p{L}{2,})([\s.!]*)$/iu,
      (m, antes, p, fin) => (/^\p{Lu}/u.test(p) && !NO_NOMBRES.has(normal(p)) ? antes + '[nombre]' + fin : m));
  if (esRespuesta) {
    t = t
      .replace(/((?:hola+|holis|buen\s+d[ií]a|buen[oa]s?(?:\s+(?:d[ií]as?|tardes|noches))?|gracias a vos|gracias|claro)[\s,]+(?:(?:querid|estimad)[oa]\s+)?)(\p{L}{2,})/giu,
        (m, antes, p, pos, todo) => (esNombre(p, todo.slice(pos + m.length)) ? antes + '[nombre]' : m))
      .replace(/^(\s*)(\p{L}{2,})([\s,]+buen(?:[oa]s?)?\s+(?:d[ií]as?|tardes|noches)|\s*!)/iu,
        (m, ini, p, resto) => (NO_NOMBRES.has(normal(p)) ? m : ini + '[nombre]' + resto))
      // "Hola! Nombre, ..."
      .replace(/(hola+\s*[!.]+\s*)(\p{L}{2,})(?=\s*,)/giu,
        (m, antes, p) => (/^\p{Lu}/u.test(p) && !NO_NOMBRES.has(normal(p)) ? antes + '[nombre]' : m));
  }
  return t;
}

module.exports = (app) => {
  const router = express.Router();

  // Reintenta solo si ML pide esperar (429) o falla su servidor (5xx).
  async function leerPagina(params, headers) {
    for (let intento = 0; ; intento++) {
      try {
        return (await axios.get(app.locals.ML_API + '/questions/search', { headers, params, timeout: 20000 })).data || {};
      } catch (e) {
        const st = e.response?.status;
        if (intento >= 2 || !(st === 429 || st >= 500)) throw e;
        await new Promise((r) => setTimeout(r, 1000 * (intento + 1)));
      }
    }
  }

  router.get('/preguntas', async (req, res) => {
    const familia = String(req.query.familia || '').trim();
    if (!familia) return res.status(400).json({ error: 'Falta ?familia=' });
    try {
      const g = await app.locals.store.readKey('jopex_estado_panel');
      let costos = g?.datos?.jopex_costos_productos || [];
      if (typeof costos === 'string') costos = JSON.parse(costos);
      const skuDe = new Map(costos
        .filter((c) => c.mlItemId && (c.familia || '').trim() === familia)
        .map((c) => [c.mlItemId, (c.sku || '').trim()]));
      if (!skuDe.size) return res.status(404).json({ error: 'No hay publicaciones en Costos con la familia "' + familia + '".' });

      const headers = { Authorization: 'Bearer ' + (await app.locals.getAccessTokenValido()) };
      const vistas = new Set();
      const preguntas = [];
      const publicaciones = [];
      const avisos = [];
      const estados = {};

      for (const [item, sku] of skuDe) {
        let total = null;
        let leidas = 0;
        try {
          for (let pag = 0; pag < MAX_PAGINAS; pag++) {
            const d = await leerPagina({ item, api_version: 4, limit: POR_PAGINA, offset: leidas }, headers);
            if (!Array.isArray(d.questions) || typeof d.total !== 'number') throw new Error('Respuesta inesperada de Mercado Libre.');
            total = d.total;
            for (const q of d.questions) {
              if (vistas.has(q.id)) continue;
              vistas.add(q.id);
              estados[q.status] = (estados[q.status] || 0) + 1;
              if (!ESTADOS_CON_TEXTO.includes(q.status)) continue; // borradas, moderadas, etc.: solo se cuentan
              const r = q.answer && (!q.answer.status || q.answer.status === 'ACTIVE') ? q.answer : null;
              preguntas.push({
                item, sku, fecha: q.date_created, estado: q.status,
                pregunta: sinDatosPersonales(q.text, false),
                respuesta: r ? sinDatosPersonales(r.text, true) : null,
                fecha_respuesta: r ? r.date_created : null,
                estado_respuesta: q.answer ? q.answer.status || null : null, // si no es ACTIVE, no se muestra el texto
              });
            }
            leidas += d.questions.length;
            if (!d.questions.length || leidas >= total) break;
          }
          if (leidas < total) avisos.push(item + ': se leyeron ' + leidas + ' de ' + total + ' preguntas.');
        } catch (e) {
          avisos.push(item + ': ' + (e.response ? 'error ' + e.response.status + ' de Mercado Libre' : e.message));
        }
        publicaciones.push({ item, sku, total, leidas });
      }

      preguntas.sort((a, b) => Date.parse(b.fecha) - Date.parse(a.fecha));
      res.set('Cache-Control', 'no-store');
      res.json({ familia, generado_en: new Date().toISOString(), completas: !avisos.length, avisos, estados, publicaciones, total: preguntas.length, preguntas });
    } catch (e) {
      console.error('[atencion/preguntas]', e.response?.status || e.message);
      res.status(500).json({ error: 'No se pudieron leer las preguntas.' });
    }
  });

  router.get('/diagnostico', async (req, res) => {
    const token = await app.locals.getAccessTokenValido();
    const tokens = app.locals.leerTokens();
    const headers = { Authorization: `Bearer ${token}` };
    const base = app.locals.ML_API;
    const out = { user_id: tokens.user_id, permisos: tokens.scope || null, pruebas: {} };

    const probar = async (nombre, url, params, extra) => {
      try {
        const r = await axios.get(base + url, { headers, params, timeout: 20000 });
        out.pruebas[nombre] = { ok: true, status: r.status, resumen: extra ? extra(r.data) : null };
        return r.data;
      } catch (e) {
        const d = e.response?.data;
        out.pruebas[nombre] = { ok: false, status: e.response?.status || null, error: d?.message || d?.error || e.message, detalle: d?.cause || null };
        return null;
      }
    };

    await probar('preguntas_sin_responder', '/questions/search',
      { seller_id: tokens.user_id, status: 'UNANSWERED', limit: 5 },
      (d) => ({ total: d.total, ejemplo: (d.questions || []).slice(0, 2).map((q) => ({ item: q.item_id, fecha: q.date_created, texto: String(q.text || '').slice(0, 60) })) }));

    const reclamos = await probar('reclamos_abiertos', '/post-purchase/v1/claims/search',
      { status: 'opened', limit: 5 },
      (d) => ({ total: d.paging?.total ?? null, ejemplo: (d.data || []).slice(0, 2).map((c) => ({ id: c.id, tipo: c.type, etapa: c.stage, estado: c.status, recurso: c.resource, fecha: c.date_created })) }));

    await probar('mensajes_sin_leer', '/messages/unread', { role: 'seller', tag: 'post_sale' },
      (d) => ({ total: d.paging?.total ?? d.results?.length ?? null }));

    // Devoluciones: se leen desde un reclamo concreto (si hay alguno abierto).
    const primero = reclamos && (reclamos.data || [])[0];
    if (primero) {
      await probar('devolucion_de_un_reclamo', `/post-purchase/v1/claims/${primero.id}/returns`, {},
        (d) => ({ estado: d.status, destino: d.shipping?.destination?.name || null, tracking: d.shipping?.tracking_number || null, envio: d.shipping?.status || null }));
    } else {
      out.pruebas.devolucion_de_un_reclamo = { ok: null, nota: 'No hay reclamos abiertos para probar la lectura de devoluciones.' };
    }

    res.json(out);
  });

  return router;
};

module.exports.sinDatosPersonales = sinDatosPersonales; // para las pruebas
