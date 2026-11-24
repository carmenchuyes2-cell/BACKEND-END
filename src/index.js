const express = require("express");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
app.use(express.json());

const pool = new Pool({
  host: process.env.DB_HOST || "localhost",
  port: +process.env.DB_PORT || 5432,
  user: process.env.DB_USER || "postgres",
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || "restaurante",
});

const IGV_PORCENTAJE = 18;
const MAX_ITEMS = 20;
const ESTADOS = ["PENDIENTE", "COBRADO", "ANULADO"];

// Sesiones en memoria: token -> datos del usuario (se pierden al reiniciar)
const SESIONES = new Map();
// Pagos Yape: token -> { monto, pagado }
const YAPE = new Map();

class ErrorHttp extends Error {
  constructor(status, mensaje) {
    super(mensaje);
    this.status = status;
  }
}

const str = (v) => (typeof v === "string" ? v : "");
const esEntero = (v) => Number.isInteger(v) && v >= 0;
const soloDigitos = (s, n) => new RegExp(`^[0-9]{${n}}$`).test(s);
const correoValido = (s) => s.length <= 80 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
const codigoPedido = (id) => "P-" + String(id).padStart(4, "0");
const codigoBoleta = (num) => "B001-" + String(num).padStart(6, "0");
const conCodigo = (p) => ({ ...p, codigo: codigoPedido(p.id) });

// Envuelve los handlers async para que los errores lleguen a un solo lugar
const ruta = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof ErrorHttp) return res.status(e.status).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: "Error interno del servidor" });
  }
};

// Exige un token válido de alguno de los tipos indicados
const exigir = (...tipos) => (req, res, next) => {
  const token = (req.get("Authorization") || "").replace(/^Bearer /, "");
  const sesion = SESIONES.get(token);
  if (!sesion || !tipos.includes(sesion.tipo)) {
    return res.status(401).json({ error: "Inicia sesión" });
  }
  req.sesion = sesion;
  next();
};

// Ejecuta una función dentro de una transacción
async function transaccion(fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

function crearSesion(datos) {
  const token = crypto.randomBytes(24).toString("hex");
  SESIONES.set(token, datos);
  return token;
}

// Consulta base de pedidos con el nombre del cliente, sus productos y el
// número de boleta (si ya fue cobrado)
const SQL_PEDIDOS = `
  SELECT p.id, p.dni_cliente, c.nombre AS cliente, p.estado, p.cantidad,
         p.subtotal, p.igv, p.total, p.metodo, p.atendio, p.fecha, v.num AS boleta,
         COALESCE((
           SELECT json_agg(json_build_object(
             'id', pi.producto_id, 'nombre', pr.nombre, 'emoji', pr.emoji,
             'cantidad', pi.cantidad, 'precio', pi.precio
           ) ORDER BY pi.producto_id)
           FROM pedido_items pi JOIN productos pr ON pr.id = pi.producto_id
           WHERE pi.pedido_id = p.id
         ), '[]') AS items
  FROM pedidos p
  JOIN clientes c ON c.dni = p.dni_cliente
  LEFT JOIN ventas v ON v.pedido_id = p.id`;

// ---------- Salud y catálogo ----------

app.get("/api/salud", ruta(async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
}));

app.get("/api/productos", ruta(async (_req, res) => {
  const r = await pool.query("SELECT id, nombre, emoji, precio, stock FROM productos ORDER BY id");
  res.json(r.rows);
}));

// ---------- Clientes ----------

app.post("/api/clientes/registro", ruta(async (req, res) => {
  const dni = str(req.body.dni);
  const nombre = str(req.body.nombre).trim();
  const correo = str(req.body.correo);
  const clave = str(req.body.clave);
  const clave2 = str(req.body.clave2);

  if (!soloDigitos(dni, 8)) throw new ErrorHttp(400, "El DNI debe tener 8 dígitos");
  if (nombre.length < 3) throw new ErrorHttp(400, "El nombre es muy corto");
  if (!correoValido(correo)) throw new ErrorHttp(400, "El correo no es válido");
  if (clave.length < 6 || clave.length > 40) {
    throw new ErrorHttp(400, "La contraseña debe tener entre 6 y 40 caracteres");
  }
  if (clave !== clave2) throw new ErrorHttp(400, "Las contraseñas no coinciden");

  try {
    await pool.query(
      "INSERT INTO clientes (dni, nombre, correo, clave) VALUES ($1, $2, $3, crypt($4, gen_salt('bf')))",
      [dni, nombre, correo, clave]
    );
  } catch (e) {
    if (e.code === "23505") throw new ErrorHttp(409, "El DNI o el correo ya están registrados");
    throw e;
  }
  res.status(201).json({ ok: true });
}));

app.post("/api/clientes/login", ruta(async (req, res) => {
  const r = await pool.query(
    "SELECT dni, nombre FROM clientes WHERE dni = $1 AND clave = crypt($2, clave)",
    [str(req.body.dni), str(req.body.clave)]
  );
  if (!r.rowCount) throw new ErrorHttp(401, "DNI o contraseña incorrectos");
  const { dni, nombre } = r.rows[0];
  const token = crearSesion({ tipo: "cliente", dni, nombre });
  res.json({ token, dni, nombre });
}));

// ---------- Empleados (cajeros y admin) ----------

app.post("/api/cajeros/login", ruta(async (req, res) => {
  const r = await pool.query(
    "SELECT usuario, nombre, rol FROM empleados WHERE (usuario = $1 OR dni = $1) AND clave = crypt($2, clave)",
    [str(req.body.usuario), str(req.body.clave)]
  );
  if (!r.rowCount) throw new ErrorHttp(401, "Usuario o contraseña incorrectos");
  const { usuario, nombre, rol } = r.rows[0];
  const token = crearSesion({ tipo: "cajero", usuario, nombre, rol });
  res.json({ token, usuario, nombre, rol });
}));

// ---------- Pedidos ----------

// El cliente envía su carrito: se valida el stock, se descuenta y se calculan los totales
app.post("/api/pedidos", exigir("cliente"), ruta(async (req, res) => {
  const dni = req.sesion.dni;
  const metodo = req.body.metodo === undefined ? 0 : Number(req.body.metodo);
  const items = Array.isArray(req.body.items) ? req.body.items : [];

  if (!esEntero(metodo)) throw new ErrorHttp(400, "Método de pago inválido");

  // Une productos repetidos y valida cantidades
  const pedido = new Map();
  for (const it of items) {
    const id = Number(it.id);
    const cantidad = Number(it.cantidad);
    if (!esEntero(id) || !Number.isInteger(cantidad) || cantidad < 1) {
      throw new ErrorHttp(400, "Cantidad inválida");
    }
    pedido.set(id, (pedido.get(id) || 0) + cantidad);
  }
  if (!pedido.size) throw new ErrorHttp(400, "El carrito está vacío");
  if (pedido.size > MAX_ITEMS) throw new ErrorHttp(400, "Demasiados productos distintos");

  const creado = await transaccion(async (c) => {
    const cliente = await c.query("SELECT 1 FROM clientes WHERE dni = $1", [dni]);
    if (!cliente.rowCount) throw new ErrorHttp(404, "El cliente no existe");

    const mp = await c.query("SELECT 1 FROM metodos_pago WHERE id = $1", [metodo]);
    if (!mp.rowCount) throw new ErrorHttp(400, "Método de pago inválido");

    let subtotal = 0;
    let cantidadTotal = 0;
    const lineas = [];
    for (const [id, cantidad] of pedido) {
      const p = await c.query("SELECT precio, stock FROM productos WHERE id = $1 FOR UPDATE", [id]);
      if (!p.rowCount) throw new ErrorHttp(400, `El producto ${id} no existe`);
      const { precio, stock } = p.rows[0];
      if (cantidad > stock) throw new ErrorHttp(409, `Sin stock suficiente del producto ${id}`);
      await c.query("UPDATE productos SET stock = stock - $1 WHERE id = $2", [cantidad, id]);
      lineas.push({ id, cantidad, precio });
      subtotal += precio * cantidad;
      cantidadTotal += cantidad;
    }

    const igv = Math.floor((subtotal * IGV_PORCENTAJE + 50) / 100);
    const total = subtotal + igv;

    const ins = await c.query(
      `INSERT INTO pedidos (dni_cliente, metodo, estado, cantidad, subtotal, igv, total)
       VALUES ($1, $2, 'PENDIENTE', $3, $4, $5, $6) RETURNING id`,
      [dni, metodo, cantidadTotal, subtotal, igv, total]
    );
    const id = ins.rows[0].id;
    for (const l of lineas) {
      await c.query(
        "INSERT INTO pedido_items (pedido_id, producto_id, cantidad, precio) VALUES ($1, $2, $3, $4)",
        [id, l.id, l.cantidad, l.precio]
      );
    }
    return { id, cantidad: cantidadTotal, subtotal, igv, total };
  });

  res.status(201).json({ ...creado, codigo: codigoPedido(creado.id) });
}));

// Cola de caja (cajero) o pedidos propios (cliente)
app.get("/api/pedidos", exigir("cajero", "cliente"), ruta(async (req, res) => {
  const estado = req.query.estado || null;
  if (estado && !ESTADOS.includes(estado)) throw new ErrorHttp(400, "Estado inválido");
  const dni = req.sesion.tipo === "cliente" ? req.sesion.dni : null;
  const r = await pool.query(
    `${SQL_PEDIDOS}
     WHERE ($1::text IS NULL OR p.estado = $1)
       AND ($2::text IS NULL OR p.dni_cliente = $2)
     ORDER BY p.id`,
    [estado, dni]
  );
  res.json(r.rows.map(conCodigo));
}));

app.get("/api/pedidos/:id", exigir("cajero", "cliente"), ruta(async (req, res) => {
  const id = Number(req.params.id);
  if (!esEntero(id)) throw new ErrorHttp(400, "Número de pedido inválido");
  const r = await pool.query(`${SQL_PEDIDOS} WHERE p.id = $1`, [id]);
  if (!r.rowCount) throw new ErrorHttp(404, "El pedido no existe");
  const pedido = r.rows[0];
  if (req.sesion.tipo === "cliente" && pedido.dni_cliente.trim() !== req.sesion.dni) {
    throw new ErrorHttp(403, "Ese pedido no es tuyo");
  }
  res.json(conCodigo(pedido));
}));

// El cajero cobra un pedido pendiente y genera la boleta
app.post("/api/pedidos/:id/cobrar", exigir("cajero"), ruta(async (req, res) => {
  const id = Number(req.params.id);
  const metodo = req.body.metodo === undefined ? 0 : Number(req.body.metodo);
  const recibido = req.body.recibido === undefined ? 0 : Number(req.body.recibido);
  if (!esEntero(id)) throw new ErrorHttp(400, "Número de pedido inválido");
  if (!esEntero(metodo)) throw new ErrorHttp(400, "Método de pago inválido");
  if (!esEntero(recibido)) throw new ErrorHttp(400, "Monto recibido inválido");

  const venta = await transaccion(async (c) => {
    const p = await c.query("SELECT estado, total FROM pedidos WHERE id = $1 FOR UPDATE", [id]);
    if (!p.rowCount) throw new ErrorHttp(404, "El pedido no existe");
    if (p.rows[0].estado !== "PENDIENTE") throw new ErrorHttp(409, "El pedido ya fue atendido");

    const mp = await c.query("SELECT 1 FROM metodos_pago WHERE id = $1", [metodo]);
    if (!mp.rowCount) throw new ErrorHttp(400, "Método de pago inválido");

    const total = p.rows[0].total;
    let vuelto = 0;
    let entregado = 0;
    if (metodo === 0) {
      if (recibido < total) throw new ErrorHttp(400, "El efectivo no alcanza para pagar");
      entregado = recibido;
      vuelto = recibido - total;
    }

    const v = await c.query(
      `INSERT INTO ventas (pedido_id, metodo, recibido, vuelto, vendedor)
       VALUES ($1, $2, $3, $4, $5) RETURNING num`,
      [id, metodo, entregado, vuelto, req.sesion.usuario]
    );
    await c.query(
      "UPDATE pedidos SET estado = 'COBRADO', metodo = $1, atendio = $2 WHERE id = $3",
      [metodo, req.sesion.usuario, id]
    );
    return { num: v.rows[0].num, vuelto, recibido: entregado, total };
  });

  res.status(201).json({ boleta: codigoBoleta(venta.num), ...venta, pedido: codigoPedido(id) });
}));

// Anula un pedido pendiente y devuelve el stock. Lo puede hacer el cajero o el cliente dueño
app.post("/api/pedidos/:id/anular", exigir("cajero", "cliente"), ruta(async (req, res) => {
  const id = Number(req.params.id);
  if (!esEntero(id)) throw new ErrorHttp(400, "Número de pedido inválido");

  await transaccion(async (c) => {
    const p = await c.query("SELECT estado, dni_cliente FROM pedidos WHERE id = $1 FOR UPDATE", [id]);
    if (!p.rowCount) throw new ErrorHttp(404, "El pedido no existe");
    const pedido = p.rows[0];
    if (req.sesion.tipo === "cliente" && pedido.dni_cliente.trim() !== req.sesion.dni) {
      throw new ErrorHttp(403, "Ese pedido no es tuyo");
    }
    if (pedido.estado !== "PENDIENTE") throw new ErrorHttp(409, "El pedido ya fue atendido");

    const items = await c.query("SELECT producto_id, cantidad FROM pedido_items WHERE pedido_id = $1", [id]);
    for (const it of items.rows) {
      await c.query("UPDATE productos SET stock = stock + $1 WHERE id = $2", [it.cantidad, it.producto_id]);
    }
    const quien = req.sesion.tipo === "cliente" ? "cliente" : req.sesion.usuario;
    await c.query("UPDATE pedidos SET estado = 'ANULADO', atendio = $1 WHERE id = $2", [quien, id]);
  });

  res.json({ ok: true, pedido: codigoPedido(id) });
}));

// ---------- Ventas (boletas) ----------

const SQL_VENTAS = `
  SELECT v.num, v.pedido_id, v.fecha, v.metodo, v.recibido, v.vuelto, v.vendedor,
         p.total, p.cantidad, p.igv, p.dni_cliente, c.nombre AS cliente
  FROM ventas v
  JOIN pedidos p ON p.id = v.pedido_id
  JOIN clientes c ON c.dni = p.dni_cliente`;

app.get("/api/ventas", exigir("cajero"), ruta(async (_req, res) => {
  const r = await pool.query(`${SQL_VENTAS} ORDER BY v.num`);
  res.json(r.rows.map((v) => ({ ...v, boleta: codigoBoleta(v.num), pedido: codigoPedido(v.pedido_id) })));
}));

app.get("/api/ventas/:num", exigir("cajero"), ruta(async (req, res) => {
  const num = Number(req.params.num);
  if (!esEntero(num)) throw new ErrorHttp(400, "Número de boleta inválido");
  const r = await pool.query(`${SQL_VENTAS} WHERE v.num = $1`, [num]);
  if (!r.rowCount) throw new ErrorHttp(404, "La boleta no existe");
  const v = r.rows[0];
  res.json({ ...v, boleta: codigoBoleta(v.num), pedido: codigoPedido(v.pedido_id) });
}));

// ---------- Stubs para el frontend (pendientes de integración real) ----------

// Devuelve la URL pública del sistema para generar el QR de Yape
app.get("/api/ip", (_req, res) => {
  res.json({ url: process.env.PUBLIC_URL || null });
});

// Pago con Yape (simulado): el frontend registra un token con el monto,
// el celular abre /yape.html?t=TOKEN y confirma con /pagar, y el frontend consulta hasta ver pagado.
app.post("/api/yape/:token", (req, res) => {
  // Limpia tokens viejos (más de 15 minutos) para que el Map no crezca sin límite
  const limite = Date.now() - 15 * 60 * 1000;
  for (const [t, p] of YAPE) if (p.creado < limite) YAPE.delete(t);
  YAPE.set(req.params.token, { monto: Number(req.query.monto) || 0, pagado: false, creado: Date.now() });
  res.status(201).json({ ok: true });
});

app.get("/api/yape/:token", (req, res) => {
  const pago = YAPE.get(req.params.token);
  res.json({ pagado: Boolean(pago?.pagado), monto: pago ? pago.monto : 0, existe: Boolean(pago) });
});

// Lo llama la página yape.html cuando la persona pulsa "Pagar" en su celular
app.post("/api/yape/:token/pagar", (req, res) => {
  const pago = YAPE.get(req.params.token);
  if (!pago) return res.status(404).json({ error: "El código de pago venció. Genera uno nuevo en la pantalla del restaurante." });
  pago.pagado = true;
  res.json({ ok: true });
});

app.listen(3000, () => console.log("Back-end en el puerto 3000"));
