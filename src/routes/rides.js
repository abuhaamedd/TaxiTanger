import express from 'express';
import db from '../config/database.js';
const router = express.Router();

// GET /api/rides/history/:userId
router.get('/history/:userId', (req, res) => {
  const { userId } = req.params;
  db.all(
    `SELECT r.*, u.name as driver_name, u.phone as driver_phone
     FROM ride_requests r
     LEFT JOIN users u ON r.driver_id = u.id
     WHERE r.client_id = ?
     ORDER BY r.created_at DESC LIMIT 20`,
    [userId],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

// GET /api/rides/active/:userId — course en cours pour un client
router.get('/active/:userId', (req, res) => {
  db.get(
    `SELECT r.*, u.name as driver_name, u.phone as driver_phone
     FROM ride_requests r
     LEFT JOIN users u ON r.driver_id = u.id
     WHERE r.client_id = ? AND r.status IN ('pending','accepted','boarded')
     ORDER BY r.created_at DESC LIMIT 1`,
    [req.params.userId],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(row || null);
    }
  );
});

// GET /api/rides/drivers-online — positions des taxis actifs
router.get('/drivers-online', (req, res) => {
  db.all(
    `SELECT ds.*, u.name, u.phone
     FROM driver_sessions ds
     JOIN users u ON ds.driver_id = u.id
     WHERE ds.is_active = 1`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

export default router;
