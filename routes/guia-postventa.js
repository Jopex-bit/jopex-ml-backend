const express = require('express');
const axios = require('axios');
const { esc } = require('./notificaciones');

// ---------------------------------------------------------------------------
// Aviso por Telegram: "este collar ya se entregó, mandale la guía".
//
// Mercado Libre bloquea los mensajes automáticos con plantilla, así que el panel
// NO le escribe al comprador: solo te avisa cuando una venta de la familia
// COLLAR TAG GATOS figura como entregada (recién ahí se habilita el chat), con el
// link a la venta y el texto listo para copiar. El mensaje y el PDF los mandás vos.
//
// Cuándo revisa: al arrancar el servicio y cada 5 minutos mientras está despierto
// (en Render se duerme sin uso; se despierta con cada venta o al abrir el panel).
// Mira las ventas pagadas de los últimos 45 días. Solo pide el envío de las ventas
// de la familia, y una venta ya avisada o descartada no se vuelve a consultar.
//
// Arranca APAGADO. Solo avisa entregas posteriores al momento de activarlo, una
// vez por venta (pack); al reactivarlo, cuenta desde la reactivación. Configuración en el store, clave jopex_guia_postventa:
//   { activa: true|false, desde: ISO de la activación }
//
// Rutas (con API key):
//   GET /api/guia-postventa/estado
//   GET /api/guia-postventa/pendientes      qué avisaría (no avisa ni marca nada)
//   GET /api/guia-postventa/orden/:id       vista previa del aviso de una venta real
//                                           (?enviar=1 lo manda a Telegram y lo marca)
//   GET /api/guia-postventa/activar?confirmar=1
//   GET /api/guia-postventa/desactivar?confirmar=1
// ---------------------------------------------------------------------------

const FAMILIA = 'COLLAR TAG GATOS';
const CLAVE_CFG = 'jopex_guia_postventa';
const CADA_MS = 5 * 60 * 1000;
const DIAS_VENTANA = 45;
const TTL_AVISO = 120 * 24 * 3600;
const TTL_TURNO = 120;
const ARCHIVO = 'Guia_JOPEX_Tu_gato_mas_protegido.pdf';
const TEXTO = '¡Hola! Vimos que ya recibiste tu collar JOPEX. ¡Gracias por tu compra! '
  + 'Te dejamos adjunta una guía con consejos para convivir con tu gato, prevenir escapes '
  + 'y configurar el TAG. Cualquier duda sobre tu compra, escribinos por acá.';
// Estados del envío que ya no van a terminar en entrega.
const SIN_ENTREGA = ['cancelled', 'not_delivered'];

const TZ_AR = 'America/Argentina/Buenos_Aires';
const fmtFecha = new Intl.DateTimeFormat('es-AR', {
  timeZone: TZ_AR, weekday: 'short', day: '2-digit', month: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
const fecha = iso => { const d = new Date(iso); return isNaN(d) ? null : fmtFecha.format(d); };
const parse = (s, def) => { try { return s ? JSON.parse(s) : def; } catch (e) { return def; } };

function tipoEnvio(lt) {
  if (lt === 'self_service') return 'Flex';
  if (lt === 'fulfillment') return 'Full';
  if (lt === 'cross_docking' || lt === 'drop_off' || lt === 'xd_drop_off') return 'Mercado Envíos';
  return lt || 'sin envío';
}

module.exports = (app, enviarTelegram) => {
  const store = app.locals.store;

  async function ctx() {
    const token = await app.locals.getAccessTokenValido();
    return { API: app.locals.ML_API, auth: { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 } };
  }

  async function leerCfg() {
    const g = await store.readKey(CLAVE_CFG);
    return { activa: Boolean(g && g.activa), desde: (g && g.desde) || null };
  }

  // Publicaciones de la familia, según Costos (la misma fuente que usa el stock de familias).
  async function miembrosFamilia() {
    const g = await store.readKey('jopex_estado_panel');
    const costos = parse(((g && g.datos) || {}).jopex_costos_productos, []);
    const ids = new Set(costos.filter(c => c.mlItemId && (c.familia || '').trim() === FAMILIA).map(c => String(c.mlItemId)));
    if (!ids.size) throw new Error(`No hay publicaciones en Costos con la familia "${FAMILIA}".`);
    return ids;
  }

  async function ventasPagadas(c, desdeMs) {
    const { user_id } = app.locals.leerTokens();
    const desde = new Date(desdeMs).toISOString().replace('Z', '-00:00');
    const ordenes = [];
    for (let offset = 0; offset < 2000; offset += 50) {
      const r = await axios.get(`${c.API}/orders/search`, {
        ...c.auth, timeout: 20000,
        params: { seller: user_id, 'order.status': 'paid', 'order.date_created.from': desde, sort: 'date_desc', limit: 50, offset },
      });
      if (!Array.isArray(r.data?.results)) throw new Error('Respuesta inesperada de Mercado Libre al buscar ventas.');
      ordenes.push(...r.data.results);
      if (r.data.results.length < 50) return ordenes;
    }
    throw new Error('Hay demasiadas ventas para revisarlas todas.');
  }

  const deFamilia = (orden, ids) => (orden.order_items || []).filter(it => ids.has(String(it.item?.id)));
  const claveVenta = orden => String(orden.pack_id || orden.id);

  function armarMensaje(orden, envio, items) {
    const venta = claveVenta(orden);
    const entregado = fecha(envio.status_history?.date_delivered);
    return [
      '🎁 <b>Collar entregado: mandale la guía</b>',
      items.map(it => `• ${esc(it.quantity)} × ${esc(it.item?.title)}`).join('\n'),
      `📦 ${esc(tipoEnvio(envio.logistic_type))}${entregado ? ' · entregado el ' + esc(entregado) : ''}`,
      '',
      `Venta ${esc(venta)}`,
      `https://www.mercadolibre.com.ar/ventas/${esc(venta)}/detalle`,
      '',
      'Texto para copiar (tocalo):',
      `<code>${esc(TEXTO)}</code>`,
      '',
      `📎 Adjuntá ${esc(ARCHIVO)}`,
    ].join('\n');
  }

  // Avisa una vez por venta. La marca va DESPUÉS de que Telegram acepta el mensaje.
  const avisadas = new Set();
  const yaAvisada = venta => avisadas.has(venta) || store.estaMarcada(`jopex_guia_avisada_${venta}`);
  async function avisarUnaVez(venta, mensaje) {
    if (await yaAvisada(venta)) return false;
    const turno = `jopex_guia_avisando_${venta}`;
    if (!(await store.marcarUnaVez(turno, TTL_TURNO))) return false;
    try {
      if (await yaAvisada(venta)) return false;
      await enviarTelegram(mensaje);
      avisadas.add(venta);
      await store.marcarUnaVez(`jopex_guia_avisada_${venta}`, TTL_AVISO)
        .catch(e => console.error(`[guia] venta ${venta}: avisada, pero no se pudo guardar la marca:`, e.message));
      return true;
    } finally {
      await store.desmarcar(turno).catch(() => {});
    }
  }

  // simular: no avisa ni marca nada, y funciona aunque esté apagado.
  const descartadas = new Set(); // ventas que ya no se van a avisar (entregadas antes de activar, canceladas)
  async function revisar({ simular = false } = {}) {
    const cfg = await leerCfg();
    if (!simular && !cfg.activa) return { activa: false };
    const desde = cfg.desde ? Date.parse(cfg.desde) : null;
    const c = await ctx();
    const ids = await miembrosFamilia();
    const out = { activa: cfg.activa, desde: cfg.desde, publicaciones_familia: ids.size, ventas_familia: 0, avisadas: 0, errores: 0, ventas: [] };
    const vistas = new Set();

    for (const orden of await ventasPagadas(c, Date.now() - DIAS_VENTANA * 86400000)) {
      const items = deFamilia(orden, ids);
      if (!items.length) continue;
      const venta = claveVenta(orden);
      if (vistas.has(venta)) continue; // varias órdenes del mismo pack: un solo aviso
      vistas.add(venta);
      out.ventas_familia++;
      let resultado;
      try {
        if (await yaAvisada(venta)) resultado = 'ya avisada';
        else if (!simular && descartadas.has(venta)) continue;
        else if (!orden.shipping?.id) resultado = 'sin envío';
        else {
          const envio = (await axios.get(`${c.API}/shipments/${orden.shipping.id}`, c.auth)).data;
          const entregada = Date.parse(envio.status_history?.date_delivered || '');
          if (SIN_ENTREGA.includes(envio.status)) {
            resultado = `envío ${envio.status}: no se avisa`;
            descartadas.add(venta);
          } else if (envio.status !== 'delivered') {
            resultado = `todavía no entregada (${envio.status})`;
          } else if (!desde || !(entregada >= desde)) {
            resultado = desde ? 'entregada antes de activar: no se avisa' : 'entregada (hoy no se avisaría: está apagado)';
            if (desde) descartadas.add(venta);
          } else if (simular) {
            resultado = 'se avisaría';
          } else {
            resultado = (await avisarUnaVez(venta, armarMensaje(orden, envio, items))) ? 'avisada' : 'la está avisando otro proceso';
            if (resultado === 'avisada') { out.avisadas++; console.log(`[guia] venta ${venta}: avisada`); }
          }
        }
      } catch (e) {
        out.errores++;
        resultado = 'error: ' + (e.response?.status || e.message);
        console.error(`[guia] venta ${venta}:`, e.response?.status || e.message);
      }
      // Sin datos del comprador.
      if (simular) out.ventas.push({ venta, fecha_venta: orden.date_created, resultado });
    }
    if (descartadas.size > 5000) descartadas.clear();
    if (avisadas.size > 5000) avisadas.clear();
    return out;
  }

  let revisando = false;
  let fallas = 0;
  async function correr() {
    if (revisando || !app.locals.leerTokens()) return;
    revisando = true;
    try {
      const r = await revisar();
      fallas = r.errores ? fallas + 1 : 0;
    } catch (e) {
      fallas++;
      console.error('[guia] revisión:', e.response?.status || e.message);
    } finally {
      revisando = false;
    }
    if (fallas >= 3) {
      const clave = 'jopex_guia_falla';
      try {
        if (!(await store.marcarUnaVez(clave, 6 * 3600))) return;
        try { await enviarTelegram('⚠️ <b>JOPEX</b>: falló varias veces la revisión de collares entregados para mandar la guía.'); }
        catch (e) { await store.desmarcar(clave); throw e; }
      } catch (e) { console.error('[guia] no se pudo avisar la falla:', e.message); }
    }
  }
  function programar() {
    setTimeout(correr, 45 * 1000);
    setInterval(correr, CADA_MS);
  }

  // ---- Rutas ----
  const api = express.Router();

  api.get('/estado', async (req, res) => {
    try { res.json({ ...(await leerCfg()), familia: FAMILIA, cada_minutos: CADA_MS / 60000, texto: TEXTO, archivo: ARCHIVO }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  api.get('/pendientes', async (req, res) => {
    try { res.json(await revisar({ simular: true })); }
    catch (e) { res.status(500).json({ error: 'No se pudo revisar: ' + (e.response?.status || e.message) }); }
  });

  // Acepta el ID de orden o el número de venta (pack).
  api.get('/orden/:id', async (req, res) => {
    try {
      const c = await ctx();
      let orden;
      try { orden = (await axios.get(`${c.API}/orders/${req.params.id}`, c.auth)).data; }
      catch (e) {
        if (e.response?.status !== 404) throw e;
        const pack = (await axios.get(`${c.API}/packs/${req.params.id}`, c.auth)).data;
        const primera = (pack.orders || [])[0];
        if (!primera) throw new Error('No se encontró orden ni pack con ese número.');
        orden = (await axios.get(`${c.API}/orders/${primera.id}`, c.auth)).data;
      }
      const items = deFamilia(orden, await miembrosFamilia());
      if (!items.length) return res.status(400).json({ error: `La venta no tiene productos de la familia ${FAMILIA}.` });
      if (!orden.shipping?.id) return res.status(400).json({ error: 'La venta no tiene envío.' });
      const envio = (await axios.get(`${c.API}/shipments/${orden.shipping.id}`, c.auth)).data;
      const mensaje = armarMensaje(orden, envio, items);
      let enviado = false;
      if (req.query.enviar === '1') {
        await enviarTelegram(mensaje);
        enviado = true;
        await store.marcarUnaVez(`jopex_guia_avisada_${claveVenta(orden)}`, TTL_AVISO).catch(() => {});
      }
      res.json({ venta: claveVenta(orden), estado_envio: envio.status, enviado, mensaje });
    } catch (e) {
      res.status(500).json({ error: e.response?.data?.message || e.message });
    }
  });

  api.get('/activar', async (req, res) => {
    if (req.query.confirmar !== '1') return res.status(400).json({ error: 'Agregá ?confirmar=1 para activarlo.' });
    try {
      // Desde ahora: al reactivar no se avisan las entregas del período en que estuvo apagado.
      const nuevo = { activa: true, desde: new Date().toISOString() };
      await store.saveKey(CLAVE_CFG, nuevo);
      res.json(nuevo);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  api.get('/desactivar', async (req, res) => {
    if (req.query.confirmar !== '1') return res.status(400).json({ error: 'Agregá ?confirmar=1 para desactivarlo.' });
    try {
      const cfg = await leerCfg();
      await store.saveKey(CLAVE_CFG, { activa: false, desde: cfg.desde });
      res.json({ activa: false, desde: cfg.desde });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  return { api, programar, revisar, correr };
};
