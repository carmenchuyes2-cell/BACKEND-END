cat << 'EOF' > BACKEND-END/src/index.js
const express = require("express");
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

app.get("/api/salud", async (_req, res) => {
  try { await pool.query("SELECT 1"); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ ok: false }); }
});

app.get("/api/productos", async (_req, res) => {
  const r = await pool.query("SELECT id, nombre, emoji, precio, stock FROM productos ORDER BY id");
  res.json(r.rows);
});

app.post("/api/sincronizar", async (req, res) => {
  const { pedidos = [], ventas = [], clientes = [] } = req.body;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (const c of clientes) {
      await client.query(
        `INSERT INTO clientes (dni, nombre, correo, clave)
         VALUES ($1, $2, $3, 'sync_web')
         ON CONFLICT (dni) DO NOTHING`,
        [c.dni, c.nombre, c.correo || `${c.dni}@cliente.local`]
      );
    }

    for (const p of pedidos) {
      await client.query(
        `INSERT INTO pedidos (id, dni_cliente, metodo, estado, atendio, cantidad, subtotal, igv, total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO UPDATE SET
           estado = EXCLUDED.estado,
           atendio = EXCLUDED.atendio,
           metodo = EXCLUDED.metodo`,
        [p.id, p.dni, p.metodo, p.estado, p.atendio || null, p.cantidad, p.subtotal, p.igv, p.total]
      );

      for (const it of p.items) {
        await client.query(
          `INSERT INTO pedido_items (pedido_id, producto_id, cantidad, precio)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (pedido_id, producto_id) DO NOTHING`,
          [p.id, it.producto_id, it.cantidad, it.precio]
        );
      }
    }

    for (const v of ventas) {
      const ins = await client.query(
        `INSERT INTO ventas (num, pedido_id, metodo, recibido, vuelto, vendedor)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (num) DO NOTHING RETURNING num`,
        [v.num, v.pedido_id, v.metodo, v.recibido, v.vuelto, v.vendedor]
      );
      if (ins.rowCount > 0) {
        const ped = pedidos.find(x => x.id === v.pedido_id);
        if (ped) {
          for (const it of ped.items) {
            await client.query(
              `UPDATE productos SET stock = GREATEST(0, stock - $1) WHERE id = $2`,
              [it.cantidad, it.producto_id]
            );
          }
        }
      }
    }

    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("Error sincronizando:", e.message);
    res.status(500).json({ ok: false, error: e.message });
  } finally {
    client.release();
  }
});

app.listen(3000, () => console.log("Back-end en el puerto 3000"));
EOF
