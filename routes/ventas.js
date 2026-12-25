const express = require('express');
const axios = require('axios');

// ---------------------------------------------------------------------------
// GET /api/ventas?meses=6
//
// Devuelve las ventas REALES por publicación, agregadas por mes y por día.
// Alimenta el módulo Stock: hoy esas unidades se cargan a mano mes por mes.
//
// Solo cuenta órdenes pagadas (excluye canceladas), porque una venta cancelada
// no consumió stock. Excepción, solo para el "control" (stock físico): una orden cancelada cuyo envío
// figura ENTREGADO (reclamo con reembolso) sí sacó el producto; va aparte como rec_full / rec_propias /
// rec_flex y no entra en el modelo de reposición.
//
// GET /api/ventas?meses=24&meses_modelo=6
//   Lee 24 meses, pero todo lo que usa el modelo de reposición (mensuales, diarias, totales)
//   sale de los últimos 6. La ventana completa va en "control" (por día y por vía) y en
//   diarias_flex / diarias_propias, que descuentan los depósitos desde su fecha de conteo.
//
// GET /api/ventas/envios-dudosos?desde=AAAA-MM-DD&items=MLA1,MLA2   (solo lectura)
//   Ventas que pueden haber movido stock sin quedar bien contadas: no pagadas pero con envío,
//   o pagadas cuyo envío se canceló o no se entregó. Sin datos del comprador.
// ---------------------------------------------------------------------------

const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

// El servidor de Render corre en UTC, pero el negocio está en Argentina (UTC-3).
// Sin esto, después de las 21:00 hora argentina el servidor ya cuenta el día
// siguiente, y una venta de la noche se imputaría al día equivocado.
const TZ_AR = 'America/Argentina/Buenos_Aires';
const fmtAR = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ_AR, year: 'numeric', month: '2-digit', day: '2-digit'
});

// Devuelve la fecha de un instante EN HORA ARGENTINA, como {anio, mes, dia, iso}
function fechaAR(d) {
  const iso = fmtAR.format(d || new Date()); // en-CA da YYYY-MM-DD
  const [anio, mes, dia] = iso.split('-').map(Number);
  return { anio, mes, dia, iso };
}

function diasDelMes(anio, mesIdx) {
  return new Date(Date.UTC(anio, mesIdx + 1, 0)).getUTCDate();
}

module.exports = (app) => {
  const router = express.Router();

  router.get('/', async (req, res) => {
    try {
      const token = await app.locals.getAccessTokenValido();
      const tokens = app.locals.leerTokens();
      const API = app.locals.ML_API;
      const auth = { headers: { Authorization: `Bearer ${token}` } };
      const uid = tokens.user_id;

      const meses = Math.min(Math.max(Number(req.query.meses) || 6, 1), 24);
      const mesesModelo = Math.min(Math.max(Number(req.query.meses_modelo) || meses, 1), meses);
      // Qué estados cuentan como venta. Por defecto solo 'paid'.
      // El panel de métricas de ML puede contar otros estados, por eso es configurable.
      const estadosOk = String(req.query.estados || 'paid').split(',').map(s => s.trim()).filter(Boolean);
      // Todo el cálculo de fechas se hace en hora argentina, no en la del servidor.
      const hoyAR = fechaAR();
      const hasta = new Date();
      // Primer día del mes, "meses" atrás, en hora argentina
      let anioDesde = hoyAR.anio;
      let mesDesde = hoyAR.mes - meses; // 1..12
      while (mesDesde <= 0) { mesDesde += 12; anioDesde -= 1; }
      // Primer día que usa el modelo de reposición (igual a "desde" si no se pide meses_modelo).
      let anioModelo = hoyAR.anio;
      let mesModelo = hoyAR.mes - mesesModelo;
      while (mesModelo <= 0) { mesModelo += 12; anioModelo -= 1; }
      const desdeModelo = anioModelo + '-' + String(mesModelo).padStart(2, '0') + '-01';
      // 03:00 UTC = 00:00 en Argentina
      const desde = new Date(Date.UTC(anioDesde, mesDesde - 1, 1, 3, 0, 0));

      // ---- Traer TODAS las órdenes del período (paginado) ----
      const todas = [];
      let offset = 0;
      const limit = 50;
      let total = null;
      while (offset < 2000) {
        const r = await axios.get(`${API}/orders/search`, {
          ...auth,
          params: {
            seller: uid,
            'order.date_created.from': desde.toISOString().slice(0, 19) + '.000-00:00',
            'order.date_created.to': hasta.toISOString().slice(0, 19) + '.000-00:00',
            sort: 'date_asc',
            limit,
            offset,
          },
        });
        const res_ = r.data.results || [];
        todas.push(...res_);
        total = r.data.paging?.total ?? res_.length;
        offset += limit;
        if (offset >= total || res_.length === 0) break;
      }

      // ---- Clasificar cada venta por vía de despacho ----
      // FULL (fulfillment) descuenta del stock que informa ML.
      // Envío propio (correo/colecta) descuenta de TU depósito.
      // Sin esto no se puede saber de dónde salió cada unidad.
      // También se leen los envíos de las órdenes canceladas: una venta entregada y cancelada después
      // (reclamo con reembolso) sí sacó el producto del stock. Esas van al control como rec_<vía>, aparte
      // de las pagadas, y no entran en el modelo de reposición (25/12/2026).
      const tipoPorShipment = {};
      const estadoPorShipment = {};
      const idsEnvio = [];
      todas.forEach((o) => {
        const sid = o.shipping && o.shipping.id;
        if (sid && !(sid in tipoPorShipment)) { tipoPorShipment[sid] = null; idsEnvio.push(sid); }
      });
      let enviosLeidos = 0, enviosFallidos = 0;
      for (let i = 0; i < idsEnvio.length; i += 5) {
        const tanda = idsEnvio.slice(i, i + 5);
        await Promise.all(tanda.map(async (sid) => {
          try {
            const r = await axios.get(`${API}/shipments/${sid}`, { ...auth, timeout: 8000 });
            tipoPorShipment[sid] = r.data?.logistic_type || null;
            estadoPorShipment[sid] = r.data?.status || null;
            enviosLeidos++;
          } catch (e) {
            enviosFallidos++;
          }
        }));
      }
      const esFull = (o) => {
        const sid = o.shipping && o.shipping.id;
        const lt = sid ? tipoPorShipment[sid] : null;
        return lt === 'fulfillment';
      };

      // ---- Agregar por publicación ----
      const porItem = {};
      let contadasPagadas = 0, ignoradasCanceladas = 0, entregadasCanceladas = 0;
      const itemVacio = (id, titulo) => ({
        ml_item_id: id,
        titulo: titulo || null,
        meses: {},
        dias: {},
        unidades_total: 0,
        unidades_full: 0,      // vendidas y despachadas por FULL
        unidades_propias: 0,   // vendidas y despachadas por vos (retiro / correo)
        unidades_flex: 0,      // despachadas por Flex (self_service: sale del depósito del courier)
        dias_flex: {},
        control: {},           // toda la ventana: por día, { full, propias, flex, sin_dato, rec_full, rec_propias, rec_flex }
        dias_propias: {},      // Mercado Envíos tradicional por día (sale de Rodríguez Peña)
        unidades_sin_dato: 0,
      });
      const diaControlVacio = () => ({ full: 0, propias: 0, flex: 0, sin_dato: 0, rec_full: 0, rec_propias: 0, rec_flex: 0 });
      // Desglose por estado: sirve para comparar contra el panel de métricas de ML
      // y entender de dónde sale cualquier diferencia.
      const porEstado = {};

      todas.forEach((o) => {
        const st = o.status || 'desconocido';
        if (!porEstado[st]) porEstado[st] = { ordenes: 0, unidades: 0 };
        porEstado[st].ordenes++;
        (o.order_items || []).forEach((it) => {
          porEstado[st].unidades += Number(it.quantity) || 0;
        });

        const pagada = estadosOk.includes(st);
        // La fecha de la orden también se interpreta en hora argentina.
        const fAR = fechaAR(new Date(o.date_created));
        const enModelo = fAR.iso >= desdeModelo;
        if (!pagada) {
          if (enModelo) ignoradasCanceladas++;
          // Cancelada pero entregada: el producto salió (reclamo con reembolso). Solo para el control.
          // Las que volvieron sin entregarse (not_delivered / returned) no cuentan: el producto volvió.
          const sidC = o.shipping && o.shipping.id;
          if (st === 'cancelled' && sidC && estadoPorShipment[sidC] === 'delivered') {
            const ltC = tipoPorShipment[sidC];
            const viaC = ltC === 'fulfillment' ? 'full' : ltC === 'self_service' ? 'flex' : ltC ? 'propias' : null;
            if (viaC) {
              entregadasCanceladas++;
              (o.order_items || []).forEach((it) => {
                const id = it.item?.id;
                if (!id) return;
                const x = porItem[id] || (porItem[id] = itemVacio(id, it.item?.title));
                x.control[fAR.iso] = x.control[fAR.iso] || diaControlVacio();
                x.control[fAR.iso]['rec_' + viaC] += Number(it.quantity) || 0;
              });
            }
          }
          return;
        }
        if (enModelo) contadasPagadas++;
        const claveMes = fAR.anio + '-' + String(fAR.mes).padStart(2, '0');
        const claveDia = fAR.iso;

        (o.order_items || []).forEach((it) => {
          const id = it.item?.id;
          if (!id) return;
          if (!porItem[id]) porItem[id] = itemVacio(id, it.item?.title);
          const q = Number(it.quantity) || 0;
          const sid = o.shipping && o.shipping.id;
          const lt = sid ? tipoPorShipment[sid] : null;
          const via = lt === 'fulfillment' ? 'full' : lt === 'self_service' ? 'flex' : lt ? 'propias' : 'sin_dato';
          const x = porItem[id];
          x.control[claveDia] = x.control[claveDia] || diaControlVacio();
          x.control[claveDia][via] += q;
          if (via === 'flex') x.dias_flex[claveDia] = (x.dias_flex[claveDia] || 0) + q;
          if (via === 'propias') x.dias_propias[claveDia] = (x.dias_propias[claveDia] || 0) + q;
          if (!enModelo) return; // lo que sigue alimenta el modelo de reposición
          x.meses[claveMes] = (x.meses[claveMes] || 0) + q;
          x.dias[claveDia] = (x.dias[claveDia] || 0) + q;
          x.unidades_total += q;
          x['unidades_' + via] += q;
        });
      });

      // ---- Armar la serie de meses continua (incluye meses sin ventas) ----
      const claveMesActual = hoyAR.anio + '-' + String(hoyAR.mes).padStart(2, '0');
      const diasTranscurridosMesActual = hoyAR.dia; // hoy es el día N del mes, en Argentina
      const serieMeses = [];
      const cursor = new Date(Date.UTC(anioModelo, mesModelo - 1, 1, 12, 0, 0));
      const finSerie = new Date(Date.UTC(hoyAR.anio, hoyAR.mes - 1, 1, 12, 0, 0));
      while (cursor <= finSerie) {
        const clave = cursor.getUTCFullYear() + '-' + String(cursor.getUTCMonth() + 1).padStart(2, '0');
        const esMesActual = clave === claveMesActual;
        const calendario = diasDelMes(cursor.getUTCFullYear(), cursor.getUTCMonth());
        serieMeses.push({
          clave,
          mes: MESES[cursor.getUTCMonth()],
          anio: cursor.getUTCFullYear(),
          es_mes_actual: esMesActual,
          dias_calendario: calendario,
          // Para el mes en curso hay que dividir por los días TRANSCURRIDOS, no por
          // el mes entero: si no, el ritmo del mes actual queda subestimado y el
          // modelo de stock termina pidiendo de menos.
          dias_transcurridos: esMesActual ? diasTranscurridosMesActual : calendario,
        });
        cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      }

      const items = Object.values(porItem).map((x) => ({
        ml_item_id: x.ml_item_id,
        titulo: x.titulo,
        unidades_total: x.unidades_total,
        // De dónde salió cada unidad vendida:
        unidades_vendidas_full: x.unidades_full,
        unidades_vendidas_propias: x.unidades_propias,
        unidades_vendidas_flex: x.unidades_flex,
        unidades_vendidas_sin_dato: x.unidades_sin_dato,
        mensuales: serieMeses.map((m) => ({
          mes: m.mes,
          anio: m.anio,
          clave: m.clave,
          unidades: x.meses[m.clave] || 0,
          es_mes_actual: m.es_mes_actual,
          dias_calendario: m.dias_calendario,
          // Días a usar como divisor: el mes entero, salvo el mes en curso, donde
          // van los días transcurridos. OJO: el modelo usa "días CON STOCK", que
          // puede ser menor si hubo quiebre. Ese ajuste lo hace el usuario.
          dias_transcurridos: m.dias_transcurridos,
        })),
        diarias: Object.keys(x.dias).sort().map((f) => ({ fecha: f, unidades: x.dias[f] })),
        diarias_flex: Object.keys(x.dias_flex).sort().map((f) => ({ fecha: f, unidades: x.dias_flex[f] })),
        control: Object.keys(x.control).sort().map((f) => ({ fecha: f, ...x.control[f] })),
        diarias_propias: Object.keys(x.dias_propias).sort().map((f) => ({ fecha: f, unidades: x.dias_propias[f] })),
      }));

      const unidadesContadas = items.reduce((a, x) => a + x.unidades_total, 0);
      const totalTodosLosEstados = Object.values(porEstado)
        .reduce((a, x) => ({ ordenes: a.ordenes + x.ordenes, unidades: a.unidades + x.unidades }),
                { ordenes: 0, unidades: 0 });

      res.json({
        generado_en: new Date().toISOString(),
        envios_consultados: enviosLeidos,
        envios_sin_dato: enviosFallidos,
        zona_horaria: TZ_AR,
        hoy_en_argentina: hoyAR.iso,
        desde: desdeModelo,
        control_desde: fechaAR(desde).iso,
        // false si ML tiene más órdenes de las que se leen acá: el control quedaría incompleto.
        control_completo: total == null || todas.length >= total,
        hasta: hoyAR.iso,
        estados_contados: estadosOk,
        ordenes_leidas: todas.length,
        ordenes_pagadas: contadasPagadas,
        ordenes_ignoradas: ignoradasCanceladas,
        // Canceladas después de entregadas (reclamo con reembolso): van al control como rec_<vía>.
        ordenes_entregadas_canceladas: entregadasCanceladas,
        unidades_contadas: unidadesContadas,
        // Para comparar contra el panel de métricas de Mercado Libre:
        comparacion: {
          contando_solo: estadosOk.join(', '),
          ordenes: contadasPagadas,
          unidades: unidadesContadas,
          contando_todos_los_estados: totalTodosLosEstados,
          por_estado: porEstado
        },
        meses: serieMeses,
        items,
      });
    } catch (err) {
      console.error(err.response?.data || err.message);
      res.status(500).json({
        error: 'No se pudieron obtener las ventas.',
        detalle: err.response?.data || err.message,
      });
    }
  });

  router.get('/envios-dudosos', async (req, res) => {
    const desde = String(req.query.desde || '');
    const items = new Set(String(req.query.items || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !items.size) {
      return res.status(400).json({ error: 'Faltan "desde" (AAAA-MM-DD) e "items".' });
    }
    try {
      const token = await app.locals.getAccessTokenValido();
      const uid = app.locals.leerTokens().user_id;
      const API = app.locals.ML_API;
      const auth = { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 };
      const ordenes = [];
      let offset = 0;
      let total = 0;
      do {
        const r = await axios.get(`${API}/orders/search`, {
          ...auth,
          params: { seller: uid, 'order.date_created.from': `${desde}T00:00:00.000-03:00`, sort: 'date_asc', limit: 50, offset },
        });
        const pag = r.data.results || [];
        ordenes.push(...pag.filter((o) => (o.order_items || []).some((it) => it.item && items.has(it.item.id))));
        total = r.data.paging?.total ?? 0;
        offset += 50;
        if (!pag.length) break;
      } while (offset < total && offset < 3000);

      const dia = (f) => (f ? fechaAR(new Date(f)).iso : null);
      const filas = [];
      const resumen = {};
      let sinEnvio = 0;
      for (let i = 0; i < ordenes.length; i += 5) {
        await Promise.all(ordenes.slice(i, i + 5).map(async (o) => {
          const sid = o.shipping && o.shipping.id;
          const pagada = o.status === 'paid';
          let s = null;
          let error = null;
          if (sid) {
            try { s = (await axios.get(`${API}/shipments/${sid}`, auth)).data; } catch (e) { error = e.response?.data?.message || e.message; }
          } else if (!pagada) sinEnvio++;
          const h = (s && s.status_history) || {};
          const raro = s && ['cancelled', 'not_delivered'].includes(s.status);
          const clave = `${o.status} / envío ${s ? s.status : error ? 'sin leer' : 'no tiene'}`;
          resumen[clave] = (resumen[clave] || 0) + 1;
          if ((!pagada && sid) || raro || error) {
            filas.push({
              orden: o.id, dia: dia(o.date_created), estado_orden: o.status,
              detalle_orden: (o.status_detail && (o.status_detail.description || o.status_detail.code)) || o.status_detail || null,
              reclamos: (o.mediations || []).length,
              items: o.order_items.filter((it) => it.item && items.has(it.item.id))
                .map((it) => ({ item: it.item.id, sku: it.item.seller_sku || null, cant: Number(it.quantity) || 0 })),
              envio: sid || null, via: s ? s.logistic_type : null,
              estado_envio: s ? s.status : null, subestado: s ? s.substatus : null,
              despachado: dia(h.date_shipped), entregado: dia(h.date_delivered), no_entregado: dia(h.date_not_delivered),
              devuelto: dia(h.date_returned), cancelado: dia(h.date_cancelled), error,
            });
          }
        }));
      }
      filas.sort((a, b) => (a.dia < b.dia ? -1 : 1));
      res.json({ desde, ordenes_revisadas: ordenes.length, completo: offset >= total, no_pagadas_sin_envio: sinEnvio, resumen, filas });
    } catch (err) {
      console.error(err.response?.data || err.message);
      res.status(500).json({ error: 'No se pudieron revisar los envíos.', detalle: err.response?.data || err.message });
    }
  });

  return router;
};
