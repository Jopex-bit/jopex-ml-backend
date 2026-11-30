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
    throw new Error('GET inesperado ' + url);
  },
  post: async (url, body) => {
    assert(url.startsWith('https://api.telegram.org/'), 'escritura inesperada: ' + url);
    if (M.alEnviar) await M.alEnviar();
    if (M.fallaTelegram) throw err(502);
    M.mensajes.push(body.text);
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
  M = { ordenes: [], envios: {}, mensajes: [], gets: [], datos: {}, marcas: {}, guardados: 0 };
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
  console.log('\n' + n + ' pruebas OK');
})().catch((e) => { console.error('FALLÓ', e); process.exit(1); });
