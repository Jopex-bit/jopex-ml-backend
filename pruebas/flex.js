// Prueba de la búsqueda de ventas Flex sin avisar, con Mercado Libre, Telegram y
// el almacén simulados (no se conecta a nada). Uso: node pruebas/flex.js
const Module = require('module');
const path = require('path');
const assert = require('assert');

process.env.TELEGRAM_BOT_TOKEN = 'TOKEN';
process.env.TELEGRAM_CHAT_ID = '111';
delete process.env.NOTIFICAR_TODAS;

const express = { Router: () => { const r = { rutas: {} }; r.get = (p, f) => { r.rutas['GET ' + p] = f; }; r.post = (p, f) => { r.rutas['POST ' + p] = f; }; return r; } };
let M; // el mundo simulado
const err = (status) => Object.assign(new Error('HTTP ' + status), { response: { status, data: {} } });
const axios = {
  get: async (url, cfg) => {
    M.gets.push({ url, params: cfg && cfg.params });
    if (url.endsWith('/orders/search')) {
      if (M.fallaBusqueda) throw err(500);
      const p = cfg.params;
      const desde = Date.parse(p['order.date_created.from']);
      const l = M.ordenes.filter((o) => o.status === p['order.status'] && Date.parse(o.date_created) >= desde)
        .sort((a, b) => Date.parse(b.date_created) - Date.parse(a.date_created));
      return { data: { results: l.slice(p.offset, p.offset + p.limit).map((o) => ({ id: o.id, date_created: o.date_created })) } };
    }
    let m = url.match(/\/orders\/(\d+)$/);
    if (m) { if (M.fallaOrden === m[1]) throw err(503); return { data: M.ordenes.find((o) => String(o.id) === m[1]) }; }
    m = url.match(/\/shipments\/(\d+)$/);
    if (m) return { data: M.envios[m[1]] };
    m = url.match(/\/packs\/(\d+)$/);
    if (m) { if (M.fallaPack) throw err(500); return { data: { orders: M.ordenes.filter((o) => String(o.pack_id) === m[1]).map((o) => ({ id: o.id })) } }; }
    throw new Error('GET inesperado ' + url);
  },
  post: async (url, body) => {
    assert(url.startsWith('https://api.telegram.org/'), 'escritura inesperada: ' + url);
    if (M.alEnviar) await M.alEnviar();
    if (M.fallaTelegram) throw err(502);
    if (M.rechazaBotones && body.reply_markup) throw err(400);
    M.mensajes.push(body.text);
    M.cuerpos.push(body);
    return { data: {} };
  },
};
const orig = Module._load;
Module._load = (n, ...a) => (n === 'axios' ? axios : n === 'express' ? express : orig(n, ...a));
const crear = require(path.join(__dirname, '..', 'routes', 'notificaciones.js'));
Module._load = orig;

const HORA = 3600000;
const venta = (id, horas, o = {}) => {
  M.envios[id] = { logistic_type: 'self_service', status: 'ready_to_ship', receiver_address: { street_name: 'CALLE-SECRETA', receiver_name: 'COMPRADOR-SECRETO' }, ...o.envio };
  M.ordenes.push({ id, status: 'paid', date_created: new Date(Date.now() - horas * HORA).toISOString(), total_amount: 100, shipping: { id },
    order_items: [{ quantity: 1, item: { title: 'Collar' } }], buyer: { nickname: 'APODO-SECRETO' }, ...o.orden });
};
// activaHace: horas desde que se activó la búsqueda (null = nunca corrió)
function mundo(activaHace = 24) {
  M = { ordenes: [], envios: {}, mensajes: [], cuerpos: [], gets: [], datos: {}, marcas: {}, guardados: 0 };
  if (activaHace !== null) M.datos.jopex_flex_busqueda_desde = { desde: new Date(Date.now() - activaHace * HORA).toISOString() };
  return reiniciar();
}
// Un proceso nuevo con el mismo almacén (como cuando Render despierta).
function reiniciar() {
  const store = {
    readKey: async (k) => { if (M.fallaLectura) throw new Error('almacén caído'); return M.datos[k] ?? null; },
    saveKey: async (k, v) => { M.guardados++; M.datos[k] = v; },
    estaMarcada: async (k) => Boolean(M.marcas[k]),
    marcarUnaVez: async (k) => {
      if (M.fallaMarcaFinal && k.startsWith('jopex_avisada_')) throw new Error('almacén caído');
      if (M.marcas[k]) return false; M.marcas[k] = 1; return true;
    },
    desmarcar: async (k) => { delete M.marcas[k]; },
  };
  return crear({ locals: { store, ML_API: 'https://ml', getAccessTokenValido: async () => 'T', leerTokens: () => ({ user_id: 5 }) } });
}

let n = 0;
const prueba = async (nombre, f) => { await f(); n++; console.log('OK  ' + nombre); };
const callar = async (f) => { const e = console.error, l = console.log; console.error = console.log = () => {}; try { return await f(); } finally { console.error = e; console.log = l; } };

(async () => {
  await prueba('la primera vez no avisa ninguna venta anterior', async () => {
    const a = mundo(null);
    venta(1, 0.1); venta(2, 5); venta(3, 60);
    const r = await a.buscarSinAvisar();
    assert.deepStrictEqual([r.primera_vez, r.avisadas, M.mensajes.length], [true, 0, 0]);
    const r2 = await reiniciar().buscarSinAvisar();
    assert.deepStrictEqual([r2.primera_vez, r2.avisadas, M.mensajes.length], [false, 0, 0]);
  });
  await prueba('avisa una venta Flex perdida, una sola vez, aunque se reinicie', async () => {
    const a = mundo(); venta(1, 2);
    await callar(async () => { await a.buscarSinAvisar(); await a.buscarSinAvisar(); await reiniciar().buscarSinAvisar(); });
    assert.strictEqual(M.mensajes.length, 1);
    assert(M.mensajes[0].includes('Aviso atrasado') && M.mensajes[0].includes('Venta FLEX'));
  });
  await prueba('una venta recién hecha no dice que está atrasada', async () => {
    const a = mundo(); venta(1, 0.05);
    await callar(() => a.buscarSinAvisar());
    assert(M.mensajes.length === 1 && !M.mensajes[0].includes('atrasado'));
  });
  await prueba('no avisa las que no son Flex, las despachadas, las canceladas ni las de más de 72 h', async () => {
    const a = mundo(24 * 10);
    venta(1, 1, { envio: { logistic_type: 'fulfillment' } });
    venta(2, 1, { envio: { status: 'shipped' } });
    venta(3, 1, { orden: { status: 'cancelled' } });
    venta(4, 80);
    await a.buscarSinAvisar();
    assert.strictEqual(M.mensajes.length, 0);
  });
  await prueba('no vuelve a consultar las que ya se descartaron', async () => {
    const a = mundo(); venta(1, 1, { envio: { logistic_type: 'fulfillment' } });
    await a.buscarSinAvisar(); M.gets = [];
    await a.buscarSinAvisar();
    assert.strictEqual(M.gets.length, 1);
  });
  await prueba('si el envío todavía no existe, la vuelve a revisar y después la avisa', async () => {
    const a = mundo(); venta(1, 1); const o = M.ordenes[0]; const sh = o.shipping; o.shipping = null;
    await a.buscarSinAvisar(); assert.strictEqual(M.mensajes.length, 0);
    o.shipping = sh;
    await callar(() => a.buscarSinAvisar()); assert.strictEqual(M.mensajes.length, 1);
  });
  await prueba('si falla Telegram, la próxima búsqueda lo reintenta', async () => {
    const a = mundo(); venta(1, 1); M.fallaTelegram = true;
    const r = await callar(() => a.buscarSinAvisar());
    assert.deepStrictEqual([r.errores, M.mensajes.length, Object.keys(M.marcas).length], [1, 0, 0]);
    M.fallaTelegram = false;
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(M.mensajes.length, 1);
  });
  await prueba('si el webhook falla por Telegram, la búsqueda recupera el aviso', async () => {
    const a = mundo(); venta(1, 0.2); M.fallaTelegram = true;
    await assert.rejects(a.procesarNotificacion({ topic: 'orders_v2', user_id: 5, resource: '/orders/1' }));
    M.fallaTelegram = false;
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(M.mensajes.length, 1);
  });
  await prueba('el webhook y la búsqueda a la vez mandan un solo aviso', async () => {
    const a = mundo(); const b = reiniciar(); venta(1, 0.2);
    M.alEnviar = () => new Promise((r) => setTimeout(r, 20));
    const w = { topic: 'orders_v2', user_id: 5, resource: '/orders/1' };
    await callar(() => Promise.all([a.procesarNotificacion(w), a.procesarNotificacion(w), b.procesarNotificacion(w), a.buscarSinAvisar(), b.buscarSinAvisar()]));
    assert.strictEqual(M.mensajes.length, 1);
  });
  await prueba('si el proceso se corta antes de enviar, el aviso no se pierde', async () => {
    const a = mundo(); venta(1, 1);
    M.marcas.jopex_avisando_1 = 1; // quedó el turno de un proceso cortado
    await a.buscarSinAvisar(); assert.strictEqual(M.mensajes.length, 0);
    delete M.marcas.jopex_avisando_1; // vence solo a los 2 minutos
    await callar(() => a.buscarSinAvisar()); assert.strictEqual(M.mensajes.length, 1);
  });
  await prueba('si no se puede guardar la marca, no repite el aviso cada 5 minutos', async () => {
    const a = mundo(); venta(1, 1); M.fallaMarcaFinal = true;
    await callar(async () => { for (let i = 0; i < 4; i++) await a.buscarSinAvisar(); });
    assert.strictEqual(M.mensajes.length, 1);
  });
  await prueba('un error en una venta no frena las demás', async () => {
    const a = mundo(); venta(1, 1); venta(2, 2); M.fallaOrden = '1';
    const r = await callar(() => a.buscarSinAvisar());
    assert.deepStrictEqual([r.avisadas, r.errores], [1, 1]);
  });
  await prueba('recorre todas las páginas', async () => {
    const a = mundo(); for (let i = 1; i <= 120; i++) venta(i, 1 + i / 1000);
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(M.mensajes.length, 120);
  });
  await prueba('si no puede leer desde cuándo busca, no avisa ni cambia nada', async () => {
    const a = mundo(); venta(1, 1); M.fallaLectura = true;
    await assert.rejects(a.buscarSinAvisar());
    M.fallaLectura = false; M.datos.jopex_flex_busqueda_desde = { desde: 'cualquiera' };
    await assert.rejects(a.buscarSinAvisar());
    assert.deepStrictEqual([M.mensajes.length, M.guardados], [0, 0]);
  });
  await prueba('la vista previa no avisa, no marca, no guarda y no muestra datos del comprador', async () => {
    const a = mundo(null); venta(1, 1); venta(2, 1, { envio: { logistic_type: 'drop_off' } });
    let cuerpo;
    await a.api.rutas['GET /pendientes']({}, { json: (b) => { cuerpo = b; }, status: () => ({ json: (b) => { cuerpo = b; } }) });
    assert.deepStrictEqual([M.mensajes.length, M.guardados, Object.keys(M.marcas).length], [0, 0, 0]);
    assert(cuerpo.ventas.find((v) => v.orden === '1').resultado.includes('anterior a la activación'));
    assert(!/SECRET/.test(JSON.stringify(cuerpo)));
    M.datos.jopex_flex_busqueda_desde = { desde: new Date(Date.now() - 24 * HORA).toISOString() };
    const r = await a.buscarSinAvisar({ simular: true });
    assert.strictEqual(r.ventas.find((v) => v.orden === '1').resultado, 'se avisaría');
    assert.strictEqual(M.mensajes.length, 0);
  });
  await prueba('si falla tres veces seguidas, manda un solo mensaje de alerta', async () => {
    const a = mundo(); M.fallaBusqueda = true;
    await callar(async () => { for (let i = 0; i < 6; i++) await a.correrBusqueda(); });
    assert.strictEqual(M.mensajes.length, 1);
    assert(M.mensajes[0].includes('falló varias veces'));
  });
  await prueba('las ventas de otra cuenta y las preguntas (con el bot apagado) no mandan avisos', async () => {
    const a = mundo(); venta(1, 1);
    await a.procesarNotificacion({ topic: 'orders_v2', user_id: 99, resource: '/orders/1' });
    await a.procesarNotificacion({ topic: 'questions', user_id: 5, resource: '/questions/1' });
    assert.strictEqual(M.mensajes.length, 0);
  });
  // ---- Texto para el mensajero, packs y carritos ----
  const panelCon = (costos) => { M.datos.jopex_estado_panel = { datos: { jopex_costos_productos: JSON.stringify(costos) } }; };
  const item = (id, sku, cant = 1, o = {}) => ({ quantity: cant, item: { id, title: 'Collar Gato Rastreador', seller_sku: sku, ...o } });
  const copiado = (i = 0) => M.cuerpos[i].reply_markup.inline_keyboard[0][0].copy_text.text;
  await prueba('el aviso trae el texto para el mensajero y los botones copiar y abrir venta', async () => {
    const a = mundo(); panelCon([]);
    venta(1, 0.1, { orden: { order_items: [item('MLA1', 'COLLAR-TAG-GATOS-GENERICO')] } });
    await callar(() => a.buscarSinAvisar());
    const b = M.cuerpos[0];
    assert(b.text.includes('Hola, tengo 1 unidad de COLLAR-TAG-GATOS-GENERICO'), b.text);
    const [[cop], [abrir]] = b.reply_markup.inline_keyboard;
    assert.strictEqual(cop.copy_text.text, 'Hola, tengo 1 unidad de COLLAR-TAG-GATOS-GENERICO');
    assert(abrir.url.endsWith('/ventas/1/detalle'));
  });
  await prueba('un pack x2 cuenta 2 unidades físicas con el SKU sin -PACK2', async () => {
    const a = mundo();
    panelCon([{ mlItemId: 'MLA2', sku: 'COLLAR-TAG-GATOS-PACK2', componentes: [{ cantidad: '2' }] }]);
    venta(1, 0.1, { orden: { order_items: [item('MLA2', 'COLLAR-TAG-GATOS-PACK2')] } });
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(copiado(), 'Hola, tengo 2 unidades de COLLAR-TAG-GATOS (van juntas, pack x2)');
  });
  await prueba('dos packs x3 en la misma venta son 6 unidades (SKU tomado de Costos)', async () => {
    const a = mundo();
    panelCon([{ mlItemId: 'MLA3', sku: 'COLLAR-TAG-GATOS-PACK3', componentes: [{ cantidad: '3' }] }]);
    venta(1, 0.1, { orden: { order_items: [item('MLA3', '', 2)] } });
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(copiado(), 'Hola, tengo 6 unidades de COLLAR-TAG-GATOS (van juntas, 2 packs x3)');
  });
  await prueba('un carrito con dos productos en un mismo envío manda UN mensaje y marca las dos órdenes', async () => {
    const a = mundo(); panelCon([]);
    venta(1, 0.1, { orden: { pack_id: 900, order_items: [item('MLA1', 'COLLAR-TAG-GATOS-GENERICO', 2)] } });
    venta(2, 0.1, { orden: { pack_id: 900, shipping: { id: 1 }, order_items: [item('MLB', 'BANDAS-ELASTICAS-100G')] } });
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(M.mensajes.length, 1);
    assert.strictEqual(copiado(), 'Hola, tengo para esta venta: 2 unidades de COLLAR-TAG-GATOS-GENERICO y 1 unidad de BANDAS-ELASTICAS-100G');
    assert(M.marcas.jopex_avisada_1 && M.marcas.jopex_avisada_2);
    assert(M.cuerpos[0].reply_markup.inline_keyboard[1][0].url.endsWith('/ventas/900/detalle'));
  });
  await prueba('una orden del carrito con OTRO envío no se junta', async () => {
    const a = mundo(); panelCon([]);
    venta(1, 0.1, { orden: { pack_id: 900, order_items: [item('MLA1', 'A')] } });
    venta(2, 0.1, { orden: { pack_id: 900, order_items: [item('MLB', 'B')] } });
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(M.mensajes.length, 2);
  });
  await prueba('si no puede leer el carrito, avisa igual con su orden', async () => {
    const a = mundo(); panelCon([]); M.fallaPack = true;
    venta(1, 0.1, { orden: { pack_id: 900, order_items: [item('MLA1', 'X')] } });
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(M.mensajes.length, 1);
  });
  await prueba('si Telegram rechaza los botones, el aviso sale igual sin botones y con el link', async () => {
    const a = mundo(); panelCon([]); M.rechazaBotones = true;
    venta(1, 0.1, { orden: { order_items: [item('MLA1', 'X')] } });
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(M.mensajes.length, 1);
    assert(!M.cuerpos[0].reply_markup && M.mensajes[0].includes('/ventas/1/detalle'));
  });
  await prueba('sin datos del panel, usa el título si no hay SKU', async () => {
    const a = mundo();
    venta(1, 0.1, { orden: { order_items: [{ quantity: 1, item: { id: 'MLZ', title: 'Pala sanitaria' } }] } });
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(copiado(), 'Hola, tengo 1 unidad de Pala sanitaria');
  });
  await prueba('el texto copiado no pasa el límite de 256 caracteres y no tiene datos del comprador', async () => {
    const a = mundo(); panelCon([]);
    venta(1, 0.1, { orden: { order_items: Array.from({ length: 12 }, (_, i) => item('M' + i, 'PRODUCTO-CON-NOMBRE-LARGO-' + i)) } });
    await callar(() => a.buscarSinAvisar());
    assert(copiado().length <= 256);
    assert(!/SECRET/.test(copiado()));
  });
  await prueba('dice cuántas quedan en Flex y descuenta las ventas que el panel todavía no vio', async () => {
    const a = mundo();
    M.datos.jopex_estado_panel = { datos: {
      jopex_costos_productos: JSON.stringify([{ mlItemId: 'MLF1', sku: 'COLLAR-TAG-GATOS', familia: 'COLLAR TAG GATOS' },
        { mlItemId: 'MLF2', sku: 'COLLAR-TAG-GATOS-PACK2', familia: 'COLLAR TAG GATOS', componentes: [{ cantidad: '2' }] }]),
      jopex_flex_stock: JSON.stringify({ fecha: new Date(Date.now() - 2 * HORA).toISOString(), porFamilia: { 'COLLAR TAG GATOS': 10 }, porSku: {} })
    } };
    venta(501, 1, { orden: { order_items: [item('MLF1', 'COLLAR-TAG-GATOS')] } });
    venta(502, 0.5, { orden: { order_items: [item('MLF2', 'COLLAR-TAG-GATOS-PACK2')] } });
    await callar(() => a.buscarSinAvisar());
    assert.strictEqual(M.mensajes.length, 2);
    const quedan = M.mensajes.map(t => (t.match(/Quedan en Flex: <b>([^<]+)<\/b>/) || [])[1]).sort();
    assert.deepStrictEqual(quedan, ['≈7 u', '≈9 u']);
    assert(M.mensajes.every(t => t.includes('de COLLAR TAG GATOS')));
  });
  await prueba('sin la foto de Flex del panel, no inventa cuántas quedan', async () => {
    const a = mundo(); panelCon([]);
    venta(503, 0.1, { orden: { order_items: [item('MLA1', 'X')] } });
    await callar(() => a.buscarSinAvisar());
    assert(!M.mensajes[0].includes('Quedan en Flex'));
  });
  console.log('\n' + n + ' pruebas OK');
})().catch((e) => { console.error('FALLÓ', e); process.exit(1); });
