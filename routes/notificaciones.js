const express = require('express');
const axios = require('axios');

// ---------------------------------------------------------------------------
// Aviso por Telegram de cada venta Flex, al instante.
//
// Mercado Libre llama a POST /webhooks/ml cada vez que cambia una orden
// (tópico orders_v2). Respondemos 200 en el acto (ML exige respuesta rápida o
// reintenta) y procesamos en segundo plano:
//   1. Traemos la orden. Si todavía no está pagada, no avisamos (cuando se
//      pague, ML vuelve a notificar).
//   2. Traemos el envío. Solo seguimos si es Flex (logistic_type self_service).
//   3. Mandamos el mensaje a Telegram y marcamos la orden como avisada (una
//      sola vez, aunque ML notifique 5 veces la misma orden).
//
// Red de seguridad: al arrancar y cada 5 minutos (mientras el servicio esté
// despierto) se buscan en ML las ventas recientes sin avisar, por si se perdió
// una notificación o falló Telegram. Usa los mismos filtros y la misma marca.
// Solo mira ventas posteriores a la primera vez que corrió: nunca avisa viejas.
//
// Variables de entorno:
//   TELEGRAM_BOT_TOKEN   token del bot (lo da @BotFather)
//   TELEGRAM_CHAT_ID     uno o varios chat id separados por coma
//                        (ej. el tuyo y, más adelante, el del motomandado)
//   NOTIFICAR_TODAS=1    opcional: avisar también ventas no Flex (Full, correo)
//
// Rutas de configuración (protegidas con la API key del panel):
//   GET /api/notificaciones/chat-id   muestra los chats que le escribieron al bot
//   GET /api/notificaciones/test      manda un mensaje de prueba
//   GET /api/notificaciones/orden/:id simula el aviso de una orden real
//   GET /api/notificaciones/pendientes  qué avisaría la búsqueda (no avisa ni marca nada)
// ---------------------------------------------------------------------------

const TZ_AR = 'America/Argentina/Buenos_Aires';
const TTL_AVISADA = 30 * 24 * 3600; // 30 días
const TTL_AVISANDO = 120;           // turno para avisar: si el proceso se corta, se libera solo
const HORAS_VENTA_NUEVA = 72;
const CADA_MS = 5 * 60 * 1000;
const MIN_ATRASO = 10;              // minutos desde la venta para aclarar que el aviso llega tarde
const CLAVE_DESDE = 'jopex_flex_busqueda_desde';
// Estados del envío en los que la venta todavía requiere despacho.
const PENDIENTE_DESPACHO = ['pending', 'handling', 'ready_to_ship'];

const fmtFecha = new Intl.DateTimeFormat('es-AR', {
  timeZone: TZ_AR, weekday: 'short', day: '2-digit', month: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});
const fmtPesos = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 });

const fmtDia = new Intl.DateTimeFormat('es-AR', { timeZone: TZ_AR, weekday: 'short', day: '2-digit', month: '2-digit' });
const fmtHora = new Intl.DateTimeFormat('es-AR', { timeZone: TZ_AR, hour: '2-digit', minute: '2-digit', hour12: false });

// Si ML manda solo el día (hora 00:00 en Argentina), mostramos solo el día:
// "00:00" haría pensar que hay que entregar a medianoche.
function fecha(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return fmtHora.format(d) === '00:00' ? fmtDia.format(d) : fmtFecha.format(d);
}

// Telegram en modo HTML: hay que escapar lo que viene de ML.
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function tipoEnvio(lt) {
  if (lt === 'self_service') return 'FLEX';
  if (lt === 'fulfillment') return 'FULL';
  if (lt === 'cross_docking') return 'COLECTA';
  if (lt === 'drop_off' || lt === 'xd_drop_off') return 'CORREO';
  return lt ? String(lt).toUpperCase() : 'SIN ENVÍO';
}

function chatIds() {
  return String(process.env.TELEGRAM_CHAT_ID || '').split(',').map(s => s.trim()).filter(Boolean);
}

// Botones del mensaje (opcional): { copiar: 'texto', copiarEtiqueta, url, urlEtiqueta }.
// "Copiar" usa el botón copy_text de Telegram (CopyTextButton, Bot API 7.11): copia el texto
// al portapapeles con un toque. Si Telegram rechaza los botones (versión vieja, texto largo),
// el mensaje sale igual, sin botones y con el link escrito al final.
const MAX_COPIAR = 256; // límite del texto de copy_text
function tecladoDe(b) {
  if (!b) return null;
  const filas = [];
  if (b.copiar) filas.push([{ text: b.copiarEtiqueta || '📋 Copiar', copy_text: { text: String(b.copiar).slice(0, MAX_COPIAR) } }]);
  if (b.url) filas.push([{ text: b.urlEtiqueta || 'Abrir', url: b.url }]);
  return filas.length ? { inline_keyboard: filas } : null;
}

async function enviarTelegram(texto, { botones } = {}) {
  const bot = process.env.TELEGRAM_BOT_TOKEN;
  const ids = chatIds();
  if (!bot || !ids.length) throw new Error('Faltan TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID.');
  const teclado = tecladoDe(botones);
  const errores = [];
  for (const chat_id of ids) {
    const cuerpo = { chat_id, text: texto, parse_mode: 'HTML', disable_web_page_preview: true };
    try {
      await axios.post(`https://api.telegram.org/bot${bot}/sendMessage`,
        teclado ? { ...cuerpo, reply_markup: teclado } : cuerpo, { timeout: 10000 });
    } catch (e) {
      // Botones rechazados (400): se reintenta una vez sin botones, con el link escrito.
      if (teclado && e.response?.status === 400) {
        try {
          await axios.post(`https://api.telegram.org/bot${bot}/sendMessage`,
            { ...cuerpo, text: texto + (botones.url ? '\n' + esc(botones.url) : '') }, { timeout: 10000 });
          console.error(`[notif] ${chat_id}: Telegram rechazó los botones (${e.response?.data?.description || 400}); salió sin botones.`);
          continue;
        } catch (e2) { e = e2; }
      }
      errores.push(`${chat_id}: ${e.response?.data?.description || e.message}`);
    }
  }
  if (errores.length === ids.length) throw new Error('Telegram rechazó el mensaje — ' + errores.join(' | '));
  if (errores.length) console.error('[notif] algunos chats fallaron:', errores.join(' | '));
}

// ---- Texto para el mensajero (lo que el dueño manda por WhatsApp con la foto de la etiqueta) ----
// Unidades FÍSICAS: un pack x2 vendido 1 vez son 2 collares. El tamaño del pack sale de Costos
// (un solo componente con cantidad N, la misma regla que el stock de familia). El nombre físico es
// el SKU sin el sufijo -PACKn (COLLAR-TAG-GATOS-PACK2 → COLLAR-TAG-GATOS). Sin nombre ni dirección
// del comprador.
const unidadesTxt = u => `${u} ${u === 1 ? 'unidad' : 'unidades'}`;
function productosDe(ordenes, mapa = {}) {
  const out = [];
  for (const o of ordenes) {
    for (const it of o.order_items || []) {
      const id = it.item?.id;
      const info = (id && mapa[id]) || {};
      const titulo = String(it.item?.title || '');
      const sku = String(it.item?.seller_sku || info.sku || '').trim();
      const factor = Math.max(1, Number(info.factor) || 1);
      const cant = Math.max(1, Number(it.quantity) || 1);
      // La variante solo si agrega algo que el título/SKU no dice ya.
      const extra = (it.item?.variation_attributes || []).map(v => v.value_name).filter(Boolean)
        .filter(v => !(titulo + ' ' + sku).toLowerCase().includes(String(v).toLowerCase()));
      const base = sku ? (factor > 1 ? sku.replace(/[-_ ]?PACK\s*\d+$/i, '') || sku : sku) : titulo;
      out.push({ cant, factor, unidades: cant * factor, fisico: base + (extra.length ? ` (${extra.join(', ')})` : ''), titulo, sku, familia: info.familia || '' });
    }
  }
  return out;
}
function lineaMensajero(p) {
  const pack = p.factor > 1 ? ` (van juntas, ${p.cant > 1 ? p.cant + ' packs' : 'pack'} x${p.factor})` : '';
  return `${unidadesTxt(p.unidades)} de ${p.fisico}${pack}`;
}
function textoMensajero(productos) {
  const l = productos.map(lineaMensajero);
  if (l.length <= 1) return `Hola, tengo ${l[0] || ''}`.trim();
  return `Hola, tengo para esta venta: ${l.slice(0, -1).join(', ')} y ${l[l.length - 1]}`;
}

// Stock que queda en Flex después de esta venta, por familia (unidades físicas). Sale del panel
// (clave jopex_flex_stock, que el panel guarda al calcular Stock). Si la foto del panel es anterior
// a la venta, se le restan las unidades vendidas y se marca como aproximado.
// Ventas Flex ya avisadas (por número de venta), para descontar las que el panel todavía no vio.
const ventasFlexAvisadas = new Map();
function quedanEnFlex(productos, flex, fechaVenta, nro) {
  if (!flex || (!flex.porSku && !flex.porFamilia)) return [];
  const tFoto = flex.fecha ? new Date(flex.fecha).getTime() : 0;
  const claveDe = p => {
    if (p.familia && flex.porFamilia && flex.porFamilia[p.familia] != null) return { k: p.familia, nombre: p.familia, base: flex.porFamilia[p.familia] };
    const st = (flex.porSku || {})[String(p.sku || '').toUpperCase()];
    return st && st.unidades != null ? { k: st.familia || String(p.sku).toUpperCase(), nombre: st.familia || p.fisico, base: st.unidades } : null;
  };
  const t = new Date(fechaVenta || Date.now()).getTime();
  const esta = new Map();
  for (const p of productos) {
    const c = claveDe(p);
    if (c) esta.set(c.k, { ...c, u: (esta.has(c.k) ? esta.get(c.k).u : 0) + p.unidades });
  }
  if (!esta.size) return [];
  if (nro) ventasFlexAvisadas.set(String(nro), { t, porClave: Object.fromEntries([...esta].map(([k, v]) => [k, v.u])) });
  for (const [k, v] of ventasFlexAvisadas) if (v.t < Date.now() - 15 * 86400000) ventasFlexAvisadas.delete(k);
  return [...esta.values()].map(c => {
    // Todo lo avisado después de la foto del panel (incluida esta venta) ya salió de Flex.
    const vendidas = [...ventasFlexAvisadas.values()].filter(v => v.t > tFoto && v.t <= t).reduce((a, v) => a + (v.porClave[c.k] || 0), 0)
      + (!nro && t > tFoto ? c.u : 0);
    return { nombre: c.nombre, unidades: Math.max(0, (Number(c.base) || 0) - vendidas), aprox: vendidas > 0 };
  });
}

// Arma el mensaje a partir de la orden (o las órdenes de un mismo envío) y el envío de ML.
function armarMensaje(orden, envio, { ordenes = [orden], mapa = {} } = {}) {
  const tipo = tipoEnvio(envio?.logistic_type);
  const productos = productosDe(ordenes, mapa);
  const items = productos.map(p =>
    `• <b>${esc(p.unidades)} u · ${esc(p.fisico)}</b>` + (p.factor > 1 ? ` (${p.cant > 1 ? esc(p.cant) + ' packs' : 'pack'} x${esc(p.factor)})` : '')
    + (p.titulo && p.titulo !== p.fisico ? `\n   <i>${esc(p.titulo)}</i>` : '')).join('\n');
  const total = ordenes.reduce((t, o) => t + (Number(o.total_amount) || 0), 0);

  const lineas = [
    `${tipo === 'FLEX' ? '🛵' : '📦'} <b>Venta ${tipo}</b>${tipo === 'FLEX' ? ' · despachar' : ''} — ${esc(fmtPesos.format(total))}`,
    items,
  ];

  const dir = envio?.receiver_address;
  if (dir) {
    const calle = [dir.street_name, dir.street_number].filter(Boolean).join(' ') || dir.address_line;
    const zona = [dir.neighborhood?.name, dir.city?.name].filter(Boolean).join(', ');
    lineas.push('', `📍 ${esc(calle)}${zona ? ' — ' + esc(zona) : ''}`);
    if (dir.comment) lineas.push(`📝 ${esc(dir.comment)}`);
    // ML suele ocultar el teléfono ("XXXXXXX"): solo lo mostramos si trae dígitos.
    const tel = /\d{6,}/.test(String(dir.receiver_phone || '')) ? dir.receiver_phone : null;
    if (dir.receiver_name) lineas.push(`👤 ${esc(dir.receiver_name)}${tel ? ' · ' + esc(tel) : ''}`);
  }

  // Fecha límite de entrega que ML le prometió al comprador.
  const so = envio?.shipping_option || {};
  const limite = fecha(so.estimated_delivery_limit?.date)
    || fecha(so.estimated_delivery_final?.date)
    || fecha(so.estimated_delivery_time?.date);
  if (limite) lineas.push(`⏰ Entregar antes de: <b>${esc(limite)}</b>`);

  if (tipo === 'FLEX' && productos.length) {
    lineas.push('', 'Para el mensajero:', `<code>${esc(textoMensajero(productos))}</code>`);
    const quedan = quedanEnFlex(productos, mapa.__flex, orden.date_created, orden.pack_id || orden.id);
    if (quedan.length) lineas.push('', quedan.map(q => `📦 Quedan en Flex: <b>${q.aprox ? '≈' : ''}${esc(q.unidades)} u</b>${q.nombre ? ' de ' + esc(q.nombre) : ''}${q.unidades <= 3 ? ' ⚠ reponer' : ''}`).join('\n'));
  }
  const nro = String(orden.pack_id || orden.id);
  lineas.push('', `Venta …${esc(nro.slice(-6))}` + (ordenes.length > 1 ? ` · ${ordenes.length} productos en un envío` : '')
    + (orden.buyer?.nickname ? ' · ' + esc(orden.buyer.nickname) : ''));
  return lineas.join('\n');
}

function linkVenta(orden) {
  return `https://www.mercadolibre.com.ar/ventas/${orden.pack_id || orden.id}/detalle`;
}
function botonesDe(orden, envio, { ordenes = [orden], mapa = {} } = {}) {
  const b = { url: linkVenta(orden), urlEtiqueta: '🧾 Abrir venta y etiqueta' };
  const productos = productosDe(ordenes, mapa);
  if (tipoEnvio(envio?.logistic_type) === 'FLEX' && productos.length) {
    b.copiar = textoMensajero(productos);
    b.copiarEtiqueta = '📋 Copiar texto para el mensajero';
  }
  return b;
}

module.exports = (app) => {
  const store = app.locals.store;

  async function ctx() {
    const token = await app.locals.getAccessTokenValido();
    return { API: app.locals.ML_API, auth: { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 } };
  }

  // Trae orden + envío. Devuelve null si no corresponde avisar.
  async function evaluarOrden(ordenId, { forzar } = {}) {
    const c = await ctx();
    const orden = (await axios.get(`${c.API}/orders/${ordenId}`, c.auth)).data;
    if (!forzar && orden.status !== 'paid') return { avisar: false, motivo: `estado ${orden.status}` };

    let envio = null;
    const sid = orden.shipping?.id;
    if (sid) envio = (await axios.get(`${c.API}/shipments/${sid}`, c.auth)).data;

    const esFlex = envio?.logistic_type === 'self_service';
    if (!forzar && !esFlex && process.env.NOTIFICAR_TODAS !== '1') {
      // Sin tipo de envío todavía no se sabe: puede terminar siendo Flex.
      return { avisar: false, motivo: `envío ${envio?.logistic_type || 'sin envío'}`, definitivo: Boolean(envio?.logistic_type) };
    }
    // Solo avisamos lo que todavía hay que despachar. ML vuelve a notificar la
    // orden cuando se despacha, se entrega, se califica, etc.: esos cambios no
    // son ventas nuevas y no tienen que generar mensaje.
    if (!forzar && envio && !PENDIENTE_DESPACHO.includes(envio.status)) {
      return { avisar: false, motivo: `envío en estado ${envio.status}`, definitivo: Boolean(envio.status) };
    }
    // Red de seguridad: una orden de hace más de 3 días no es una venta nueva.
    const horas = (Date.now() - new Date(orden.date_created).getTime()) / 3600000;
    if (!forzar && horas > HORAS_VENTA_NUEVA) return { avisar: false, motivo: `orden de hace ${Math.round(horas)} h` };

    // Carrito con varios productos (pack de ML): las órdenes que salen en el MISMO envío van en
    // un solo mensaje, porque es una sola etiqueta. Si falla la consulta, sigue con esta orden sola.
    let ordenes = [orden];
    if (orden.pack_id && sid) {
      try {
        const pack = (await axios.get(`${c.API}/packs/${orden.pack_id}`, c.auth)).data || {};
        for (const p of pack.orders || []) {
          if (String(p.id) === String(orden.id)) continue;
          const o = (await axios.get(`${c.API}/orders/${p.id}`, c.auth)).data;
          if (o && (forzar || o.status === 'paid') && String(o.shipping?.id) === String(sid)) ordenes.push(o);
        }
      } catch (e) {
        console.error(`[notif] orden ${ordenId}: no se pudo leer el carrito ${orden.pack_id}:`, e.response?.status || e.message);
        ordenes = [orden];
      }
    }
    const mapa = await productosPanel();
    const opts = { ordenes, mapa };
    return { avisar: true, orden, envio, ordenes, mensaje: armarMensaje(orden, envio, opts), botones: botonesDe(orden, envio, opts) };
  }

  // SKU y tamaño de pack de cada publicación, desde Costos (estado del panel). Se guarda 5 minutos.
  let cacheProductos = { en: 0, mapa: {} };
  async function productosPanel() {
    if (Date.now() - cacheProductos.en < 5 * 60 * 1000) return cacheProductos.mapa;
    const mapa = {};
    try {
      const g = await store.readKey('jopex_estado_panel');
      const costos = JSON.parse((g && g.datos && g.datos.jopex_costos_productos) || '[]');
      for (const c of costos) {
        if (!c || !c.mlItemId) continue;
        const comp = Array.isArray(c.componentes) && c.componentes.length === 1 ? c.componentes[0] : null;
        mapa[c.mlItemId] = { sku: (c.sku || '').trim(), familia: (c.familia || '').trim(), factor: comp ? Math.max(1, Number(comp.cantidad) || 1) : 1 };
      }
      try { mapa.__flex = JSON.parse((g && g.datos && g.datos.jopex_flex_stock) || 'null'); } catch (e) { mapa.__flex = null; }
      cacheProductos = { en: Date.now(), mapa };
    } catch (e) {
      console.error('[notif] no se pudieron leer los productos del panel:', e.message);
    }
    return mapa;
  }

  // Avisa una sola vez. La marca definitiva se pone DESPUÉS de que Telegram acepta el
  // mensaje: si el proceso se corta en el medio, el aviso no se pierde (en el peor caso
  // se repite). El turno evita que el webhook y la búsqueda avisen a la vez. El turno es
  // por envío: las órdenes de un mismo carrito comparten etiqueta y van en un solo mensaje.
  const enviadas = new Set(); // por si Telegram aceptó el mensaje pero no se pudo guardar la marca
  async function yaAvisada(ordenId) {
    return enviadas.has(String(ordenId)) || store.estaMarcada(`jopex_avisada_${ordenId}`);
  }
  async function avisarUnaVez(ordenId, mensaje, { botones, ordenes, envioId } = {}) {
    if (await yaAvisada(ordenId)) return false;
    const turno = `jopex_avisando_${envioId || ordenId}`;
    if (!(await store.marcarUnaVez(turno, TTL_AVISANDO))) return false;
    try {
      if (await yaAvisada(ordenId)) return false;
      await enviarTelegram(mensaje, { botones });
      const ids = [...new Set([String(ordenId), ...(ordenes || []).map(o => String(o.id))])];
      for (const id of ids) {
        enviadas.add(id);
        await store.marcarUnaVez(`jopex_avisada_${id}`, TTL_AVISADA)
          .catch(e => console.error(`[notif] orden ${id}: avisada, pero no se pudo guardar la marca:`, e.message));
      }
      return true;
    } finally {
      await store.desmarcar(turno).catch(() => {});
    }
  }
  const extrasDe = r => ({ botones: r.botones, ordenes: r.ordenes, envioId: r.envio?.id || r.orden?.shipping?.id });

  // ---- Búsqueda de ventas sin avisar ----
  const descartadas = new Set(); // ventas que ya se sabe que no van (no Flex, ya despachadas)

  async function ventasPagadasDesde(desdeMs) {
    const c = await ctx();
    const { user_id } = app.locals.leerTokens();
    const desde = new Date(desdeMs - 3 * 3600000).toISOString().replace('Z', '-03:00');
    const ordenes = new Map();
    for (let offset = 0; offset < 1000; offset += 50) {
      const r = await axios.get(`${c.API}/orders/search`, {
        ...c.auth, timeout: 20000,
        params: { seller: user_id, 'order.status': 'paid', 'order.date_created.from': desde, sort: 'date_desc', limit: 50, offset },
      });
      if (!Array.isArray(r.data?.results)) throw new Error('Respuesta inesperada de Mercado Libre al buscar ventas.');
      for (const o of r.data.results) ordenes.set(String(o.id), o);
      if (r.data.results.length < 50) return [...ordenes.values()];
    }
    throw new Error('Hay demasiadas ventas para revisarlas todas.');
  }

  // simular: no avisa, no marca y no guarda nada (para revisar antes de activar).
  async function buscarSinAvisar({ simular = false } = {}) {
    const ahora = Date.now();
    const guardado = await store.readKey(CLAVE_DESDE); // si falla la lectura, corta acá: no se toma como primera vez
    let activa = guardado ? Date.parse(guardado.desde) : null;
    if (guardado && !Number.isFinite(activa)) throw new Error('La fecha de inicio de la búsqueda no es válida.');
    if (!guardado) {
      activa = ahora;
      if (!simular) await store.saveKey(CLAVE_DESDE, { desde: new Date(ahora).toISOString() });
    }
    const minimo = ahora - HORAS_VENTA_NUEVA * 3600000;
    const out = { primera_vez: !guardado, desde: new Date(activa).toISOString(), revisadas: 0, avisadas: 0, errores: 0, ventas: [] };

    // De la más vieja a la más nueva: así el "Quedan en Flex" de cada aviso sale en orden.
    const pagadas = (await ventasPagadasDesde(simular ? minimo : Math.max(minimo, activa))).sort((a, b) => Date.parse(a.date_created) - Date.parse(b.date_created));
    for (const o of pagadas) {
      const id = String(o.id);
      const creada = Date.parse(o.date_created);
      const anterior = !(creada >= activa); // también si la fecha no se entiende
      if (!simular && (anterior || descartadas.has(id))) continue;
      out.revisadas++;
      let resultado;
      try {
        if (await yaAvisada(id)) resultado = 'ya avisada';
        else {
          const r = await evaluarOrden(id);
          if (!r.avisar) {
            resultado = r.motivo;
            if (r.definitivo && !simular) descartadas.add(id);
          } else if (anterior) resultado = 'sin avisar, pero es anterior a la activación: no se avisa';
          else if (simular) resultado = 'se avisaría';
          else {
            const min = Math.floor((ahora - creada) / 60000);
            const tarde = min >= MIN_ATRASO ? `⚠️ <b>Aviso atrasado</b>: la venta es del ${esc(fecha(o.date_created))}\n\n` : '';
            resultado = (await avisarUnaVez(id, tarde + r.mensaje, extrasDe(r))) ? 'avisada' : 'la está avisando otro proceso';
            if (resultado === 'avisada') { out.avisadas++; console.log(`[notif] orden ${id}: avisada por la búsqueda`); }
          }
        }
      } catch (e) {
        out.errores++;
        resultado = 'error: ' + (e.response?.status || e.message);
        console.error(`[notif] búsqueda, orden ${id}:`, e.response?.status || e.message);
      }
      if (simular) out.ventas.push({ orden: id, fecha: o.date_created, resultado });
    }
    if (descartadas.size > 5000) descartadas.clear();
    if (enviadas.size > 5000) enviadas.clear();
    return out;
  }

  let buscando = false;
  let fallas = 0;
  async function correrBusqueda() {
    if (buscando || !app.locals.leerTokens()) return;
    buscando = true;
    try {
      const r = await buscarSinAvisar();
      fallas = r.errores ? fallas + 1 : 0;
    } catch (e) {
      fallas++;
      console.error('[notif] búsqueda de ventas:', e.response?.status || e.message);
    } finally {
      buscando = false;
    }
    // Que la red de seguridad no falle en silencio: un aviso cada 6 horas como máximo.
    if (fallas >= 3) {
      const clave = 'jopex_flex_busqueda_falla';
      try {
        if (!(await store.marcarUnaVez(clave, 6 * 3600))) return;
        try { await enviarTelegram('⚠️ <b>JOPEX</b>: falló varias veces la búsqueda de ventas Flex sin avisar. Revisá las ventas en Mercado Libre.'); }
        catch (e) { await store.desmarcar(clave); throw e; }
      } catch (e) { console.error('[notif] no se pudo avisar la falla:', e.message); }
    }
  }
  function programar() {
    setTimeout(correrBusqueda, 20 * 1000);
    setInterval(correrBusqueda, CADA_MS);
  }

  async function procesarNotificacion(n) {
    const tokens = app.locals.leerTokens();
    if (tokens && n.user_id && String(n.user_id) !== String(tokens.user_id)) return; // no es de esta cuenta

    // Preguntas: las atiende el bot (si está apagado, no hace nada).
    if (n.topic === 'questions') {
      if (app.locals.botPreguntas) await app.locals.botPreguntas.alNotificar(n.resource);
      return;
    }

    const m = String(n.resource || '').match(/\/orders\/(\d+)/);
    if (n.topic !== 'orders_v2' || !m) return;
    const ordenId = m[1];

    // Stock compartido de las familias de SKU: se recalcula con cualquier cambio de la orden
    // (venta, cancelación). Corre aparte: no depende de que la venta sea Flex ni del aviso.
    if (app.locals.familiaStock) {
      app.locals.familiaStock.alNotificar(ordenId).catch(e =>
        console.error('[familia-stock] orden', ordenId, e.response?.data || e.message));
    }

    const r = await evaluarOrden(ordenId);
    if (!r.avisar) { console.log(`[notif] orden ${ordenId}: sin aviso (${r.motivo})`); return; }

    // Si Telegram falla, no queda marcada: la próxima búsqueda vuelve a probar.
    if (await avisarUnaVez(ordenId, r.mensaje, extrasDe(r))) console.log(`[notif] orden ${ordenId}: avisada por Telegram`);
  }

  // ---- Webhook público que llama Mercado Libre ----
  const webhook = express.Router();
  webhook.post('/ml', (req, res) => {
    res.status(200).end(); // ML pide respuesta inmediata; procesamos después
    const n = req.body || {};
    procesarNotificacion(n).catch(e =>
      console.error('[notif] error procesando', n.resource, e.response?.data || e.message));
  });
  // ML a veces valida la URL con un GET
  webhook.get('/ml', (req, res) => res.status(200).send('ok'));

  // ---- Rutas de configuración (con API key) ----
  const api = express.Router();

  api.get('/chat-id', async (req, res) => {
    const bot = process.env.TELEGRAM_BOT_TOKEN;
    if (!bot) return res.status(400).json({ error: 'Falta TELEGRAM_BOT_TOKEN en Render.' });
    try {
      const r = await axios.get(`https://api.telegram.org/bot${bot}/getUpdates`, { timeout: 10000 });
      const chats = {};
      for (const u of r.data.result || []) {
        const ch = (u.message || u.channel_post || {}).chat;
        if (ch) chats[ch.id] = { chat_id: ch.id, nombre: [ch.first_name, ch.last_name].filter(Boolean).join(' ') || ch.title, usuario: ch.username || null };
      }
      res.json({ chats: Object.values(chats), ayuda: 'Si sale vacío: escribile cualquier cosa al bot desde Telegram y volvé a abrir esta URL.' });
    } catch (e) {
      res.status(500).json({ error: e.response?.data?.description || e.message });
    }
  });

  // Mensaje libre al Telegram de JOPEX (lo usa la tarea mensual en la nube que revisa los
  // costos de Mercado Libre). Body: { "texto": "..." }. Va en texto plano, escapado.
  api.post('/mensaje', async (req, res) => {
    const texto = String((req.body && req.body.texto) || '').trim();
    if (!texto) return res.status(400).json({ error: 'Falta "texto".' });
    try {
      await enviarTelegram(esc(texto.slice(0, 3800)));
      res.json({ ok: true, enviado_a: chatIds().length });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // Qué avisaría la búsqueda de ventas, sin avisar ni marcar nada. Sin datos del comprador.
  api.get('/pendientes', async (req, res) => {
    try {
      res.json(await buscarSinAvisar({ simular: true }));
    } catch (e) {
      res.status(500).json({ error: 'No se pudo revisar las ventas: ' + (e.response?.status || e.message) });
    }
  });

  api.get('/test', async (req, res) => {
    try {
      await enviarTelegram('✅ <b>JOPEX</b>: las notificaciones de ventas Flex están funcionando.');
      res.json({ ok: true, enviado_a: chatIds() });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // Simula el aviso con una orden real (no marca nada como avisado).
  // Acepta el ID de orden o el número de venta que muestra ML ("Venta #…", que es el pack).
  api.get('/orden/:id', async (req, res) => {
    try {
      let id = req.params.id;
      try {
        const c = await ctx();
        await axios.get(`${c.API}/orders/${id}`, c.auth);
      } catch (e) {
        if (e.response?.status !== 404) throw e;
        const c = await ctx();
        const pack = (await axios.get(`${c.API}/packs/${id}`, c.auth)).data;
        const primera = (pack.orders || [])[0];
        if (!primera) throw new Error('No se encontró orden ni pack con ese número.');
        id = primera.id;
      }
      const r = await evaluarOrden(id, { forzar: true });
      if (req.query.enviar === '1') {
        await enviarTelegram(r.mensaje, { botones: r.botones });
        // La prueba cuenta como aviso: así ML no la vuelve a mandar más tarde.
        for (const o of r.ordenes || [r.orden]) await store.marcarUnaVez(`jopex_avisada_${o.id}`, TTL_AVISADA).catch(() => {});
      }
      res.json({ tipo: tipoEnvio(r.envio?.logistic_type), enviado: req.query.enviar === '1', mensaje: r.mensaje, botones: r.botones });
    } catch (e) {
      res.status(500).json({ error: e.response?.data || e.message });
    }
  });

  return { webhook, api, enviarTelegram, programar, buscarSinAvisar, correrBusqueda, procesarNotificacion };
};
module.exports.esc = esc; // lo usa el bot de preguntas
// Para las pruebas: el panel (bandeja "Para despachar") arma el mismo texto con la misma regla.
module.exports.textoMensajero = textoMensajero;
module.exports.productosDe = productosDe;
