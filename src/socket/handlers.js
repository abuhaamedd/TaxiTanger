import db from '../config/database.js';

// Calcule la distance en km entre deux points GPS (formule Haversine)
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Map: socketId → { userId, role }
const socketUsers = new Map();
// Map: driverId → { socketId, lat, lng, heading, passengers }
const activeDrivers = new Map();

export function registerSocketHandlers(io) {

  io.on('connection', (socket) => {
    console.log('Socket connecté:', socket.id);

    // Identification de l'utilisateur
    socket.on('identify', ({ userId, role }) => {
      socketUsers.set(socket.id, { userId, role });
      socket.join(`user:${userId}`);
      if (role === 'driver') socket.join('drivers');
      if (role === 'client') socket.join('clients');
      console.log(`[identify] user=${userId} role=${role}`);
    });

    // ─── DRIVER : passer en ligne ───────────────────────────────────────────
    socket.on('driver:online', ({ lat, lng, heading }) => {
      const info = socketUsers.get(socket.id);
      if (!info || info.role !== 'driver') return;
      const { userId } = info;

      activeDrivers.set(userId, { socketId: socket.id, lat, lng, heading, passengers: 0 });

      // Créer l'utilisateur s'il n'existe pas (pour le simulateur)
      db.run(`INSERT OR IGNORE INTO users (id, phone, name, role) VALUES (?, ?, ?, 'driver')`,
        [userId, '+212600000000', 'SimTaximan']);

      db.run(
        `INSERT INTO driver_sessions (driver_id, lat, lng, heading, is_active, passengers)
         VALUES (?,?,?,?,1,0)
         ON CONFLICT(driver_id) DO UPDATE SET lat=?, lng=?, heading=?, is_active=1, passengers=0, updated_at=CURRENT_TIMESTAMP`,
        [userId, lat, lng, heading, lat, lng, heading],
        (err) => { if (err) console.warn('driver_sessions insert skipped:', err.message); }
      );

      // Envoyer les demandes en attente proches
      _sendNearbyRequests(socket, lat, lng, userId);

      // Broadcaster sa position aux clients
      io.to('clients').emit('drivers:update', _getActiveDriversList());
    });

    // ─── DRIVER : mise à jour position ─────────────────────────────────────
    socket.on('driver:move', ({ lat, lng, heading }) => {
      const info = socketUsers.get(socket.id);
      if (!info || info.role !== 'driver') return;
      const { userId } = info;

      const session = activeDrivers.get(userId);
      if (session) {
        session.lat = lat; session.lng = lng; session.heading = heading;
      }

      db.run(
        `UPDATE driver_sessions SET lat=?, lng=?, heading=?, updated_at=CURRENT_TIMESTAMP WHERE driver_id=?`,
        [lat, lng, heading, userId],
        (err) => { if (err) console.warn('driver_sessions update skipped:', err.message); }
      );

      io.to('clients').emit('drivers:update', _getActiveDriversList());
    });

    // ─── DRIVER : passer hors ligne ────────────────────────────────────────
    socket.on('driver:offline', () => {
      const info = socketUsers.get(socket.id);
      if (!info || info.role !== 'driver') return;
      _driverGoOffline(info.userId);
      io.to('clients').emit('drivers:update', _getActiveDriversList());
    });

    // ─── CLIENT : demande de taxi ───────────────────────────────────────────
    socket.on('client:request', ({ origin, originAddress, dest, destAddress }) => {
      const info = socketUsers.get(socket.id);
      if (!info) return;
      const { userId } = info;

      db.run(
        `INSERT INTO ride_requests (client_id, origin_lat, origin_lng, dest_lat, dest_lng, dest_address, status)
         VALUES (?,?,?,?,?,?,'pending')`,
        [userId, origin.lat, origin.lng, dest.lat, dest.lng, destAddress || ''],
        function(err) {
          if (err) return socket.emit('error', { message: err.message });
          const requestId = this.lastID;

          // Récupérer le nom du client
          db.get('SELECT name, phone FROM users WHERE id=?', [userId], (err2, user) => {
            const request = {
              id: requestId,
              clientId: userId,
              clientName: user?.name || 'Client',
              clientPhone: user?.phone || '',
              origin,
              originAddress: originAddress || '',
              dest,
              destAddress: destAddress || '',
              status: 'pending',
            };

            socket.emit('request:created', { requestId });

            // Envoyer aux drivers actifs dans un rayon de 1.5 km
            let notified = 0;
            activeDrivers.forEach((driverSession, driverId) => {
              const dist = haversineKm(origin.lat, origin.lng, driverSession.lat, driverSession.lng);
              if (dist <= 50 && driverSession.passengers < 3) {
                io.to(`user:${driverId}`).emit('requests:new', request);
                notified++;
              }
            });

            console.log(`[client:request] requestId=${requestId} notifié ${notified} driver(s)`);
          });
        }
      );
    });

    // ─── DRIVER : accepter un client ───────────────────────────────────────
    socket.on('driver:accept', ({ requestId }) => {
      const info = socketUsers.get(socket.id);
      if (!info || info.role !== 'driver') return;
      const { userId: driverId } = info;

      db.get('SELECT * FROM ride_requests WHERE id=? AND status="pending"', [requestId], (err, req) => {
        if (err || !req) return socket.emit('accept:error', { message: 'Demande introuvable ou déjà prise' });

        db.run(
          `UPDATE ride_requests SET status='accepted', driver_id=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`,
          [driverId, requestId],
          (err2) => {
            if (err2) return socket.emit('accept:error', { message: err2.message });

            // Incrémenter le compteur passagers du driver
            const session = activeDrivers.get(driverId);
            if (session) session.passengers = (session.passengers || 0) + 1;
            db.run('UPDATE driver_sessions SET passengers=passengers+1 WHERE driver_id=?', [driverId]);

            // Notifier le client
            db.get('SELECT name, phone FROM users WHERE id=?', [driverId], (err3, driver) => {
              io.to(`user:${req.client_id}`).emit('driver:accepted', {
                requestId,
                driverName: driver?.name || 'Taximan',
                driverPhone: driver?.phone || '',
              });
            });

            // Confirmer au driver
            socket.emit('accept:ok', { requestId });

            // Retirer cette demande de la liste pour les autres drivers
            io.to('drivers').emit('requests:taken', { requestId });
          }
        );
      });
    });

    // ─── CLIENT : annuler la demande ───────────────────────────────────────
    socket.on('client:cancel', ({ requestId }) => {
      if (!requestId) return;
      db.run(
        `UPDATE ride_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'`,
        [requestId],
        (err) => {
          if (err) return console.warn('client:cancel err:', err.message);
          io.to('drivers').emit('requests:taken', { requestId });
          console.log(`[client:cancel] requestId=${requestId} annulée`);
        }
      );
    });

    // ─── CLIENT : je suis monté ────────────────────────────────────────────
    socket.on('passenger:board', ({ requestId }) => {
      db.run(
        `UPDATE ride_requests SET status='boarded', updated_at=CURRENT_TIMESTAMP WHERE id=?`,
        [requestId]
      );
    });

    // ─── DRIVER : course terminée ──────────────────────────────────────────
    socket.on('ride:done', ({ requestId }) => {
      const info = socketUsers.get(socket.id);
      if (!info) return;
      const { userId: driverId } = info;

      db.get('SELECT client_id FROM ride_requests WHERE id=?', [requestId], (err, req) => {
        db.run(
          `UPDATE ride_requests SET status='done', updated_at=CURRENT_TIMESTAMP WHERE id=?`,
          [requestId]
        );
        if (req) {
          io.to(`user:${req.client_id}`).emit('ride:done', { requestId });
        }
        // Décrémenter passagers
        const session = activeDrivers.get(driverId);
        if (session && session.passengers > 0) session.passengers--;
        db.run('UPDATE driver_sessions SET passengers=MAX(0, passengers-1) WHERE driver_id=?', [driverId]);
      });
    });

    // ─── Déconnexion ────────────────────────────────────────────────────────
    socket.on('disconnect', () => {
      const info = socketUsers.get(socket.id);
      if (info?.role === 'driver') {
        _driverGoOffline(info.userId);
        io.to('clients').emit('drivers:update', _getActiveDriversList());
      }
      socketUsers.delete(socket.id);
      console.log('Socket déconnecté:', socket.id);
    });

    // ─── Helpers internes ────────────────────────────────────────────────────
    function _driverGoOffline(driverId) {
      activeDrivers.delete(driverId);
      db.run('UPDATE driver_sessions SET is_active=0 WHERE driver_id=?', [driverId]);
    }

    function _getActiveDriversList() {
      const list = [];
      activeDrivers.forEach((session, driverId) => {
        list.push({ driverId, ...session });
      });
      return list;
    }

    function _sendNearbyRequests(socket, lat, lng, driverId) {
      db.all(
        `SELECT r.*, u.name as client_name, u.phone as client_phone
         FROM ride_requests r
         JOIN users u ON r.client_id = u.id
         WHERE r.status='pending'
         AND (ABS(r.origin_lat - ?) < 1.0 AND ABS(r.origin_lng - ?) < 1.0)`,
        [lat, lng],
        (err, rows) => {
          if (err || !rows.length) return;
          const nearby = rows.filter(r =>
            haversineKm(lat, lng, r.origin_lat, r.origin_lng) <= 50
          );
          if (nearby.length) {
            socket.emit('requests:nearby', nearby.map(r => ({
              id: r.id,
              clientId: r.client_id,
              clientName: r.client_name,
              clientPhone: r.client_phone,
              origin: { lat: r.origin_lat, lng: r.origin_lng },
              originAddress: r.origin_address || '',
              dest: { lat: r.dest_lat, lng: r.dest_lng },
              destAddress: r.dest_address,
              status: r.status,
            })));
          }
        }
      );
    }
  });
}
