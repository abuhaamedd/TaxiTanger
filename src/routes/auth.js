import express from 'express';
import db from '../config/database.js';
const router = express.Router();

// Normalise le numéro marocain en +212XXXXXXXXX
function normalizePhone(phone) {
  let p = phone.replace(/\s+/g, '').replace(/-/g, '');
  if (p.startsWith('00212')) return '+' + p.slice(2);
  if (p.startsWith('+212')) return p;
  if (p.startsWith('0') && p.length === 10) return '+212' + p.slice(1);
  return p;
}

function generateOTP() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// POST /api/auth/send-otp
router.post('/send-otp', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Numéro requis' });

  const normalized = normalizePhone(phone);
  const code = generateOTP();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 min

  // Invalider les anciens codes
  db.run('UPDATE otp_codes SET used=1 WHERE phone=? AND used=0', [normalized]);

  // Sauvegarder le nouveau code
  db.run(
    'INSERT INTO otp_codes (phone, code, expires_at) VALUES (?,?,?)',
    [normalized, code, expiresAt],
    async function(err) {
      if (err) return res.status(500).json({ error: err.message });

      // En mode dev : ne pas envoyer de vrai SMS
      const DEV_MODE = process.env.NODE_ENV !== 'production';

      if (DEV_MODE) {
        console.log(`[DEV] OTP pour ${normalized}: ${code}`);
        return res.json({ sent: true, dev: true, hint: `Code de test: ${code}` });
      }

      // En production : Twilio Verify
      try {
        const twilio = (await import('twilio')).default;
        const client = twilio(process.env.TWILIO_SID, process.env.TWILIO_TOKEN);
        await client.verify.v2
          .services(process.env.TWILIO_VERIFY_SID)
          .verifications.create({ to: normalized, channel: 'sms' });
        res.json({ sent: true });
      } catch (e) {
        // Fallback : code custom si Twilio Verify non configuré
        console.error('Twilio Verify error:', e.message);
        res.json({ sent: true, fallback: true });
      }
    }
  );
});

// POST /api/auth/verify-otp
router.post('/verify-otp', (req, res) => {
  const { phone, code } = req.body;
  if (!phone || !code) return res.status(400).json({ error: 'Données manquantes' });

  const normalized = normalizePhone(phone);

  db.get(
    `SELECT * FROM otp_codes
     WHERE phone=? AND code=? AND used=0 AND expires_at > datetime('now')
     ORDER BY id DESC LIMIT 1`,
    [normalized, code.toString()],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      if (!row) return res.status(401).json({ error: 'Code invalide ou expiré' });

      // Marquer comme utilisé
      db.run('UPDATE otp_codes SET used=1 WHERE id=?', [row.id]);

      // Récupérer ou créer l'utilisateur
      db.get('SELECT * FROM users WHERE phone=?', [normalized], (err2, user) => {
        if (err2) return res.status(500).json({ error: err2.message });
        if (user) {
          return res.json({ ok: true, user, isNew: false });
        }
        // Nouvel utilisateur : pas encore de nom ni rôle
        db.run(
          'INSERT INTO users (phone) VALUES (?)',
          [normalized],
          function(err3) {
            if (err3) return res.status(500).json({ error: err3.message });
            db.get('SELECT * FROM users WHERE id=?', [this.lastID], (err4, newUser) => {
              res.json({ ok: true, user: newUser, isNew: true });
            });
          }
        );
      });
    }
  );
});

// POST /api/auth/complete-profile
router.post('/complete-profile', (req, res) => {
  const { phone, name, role } = req.body;
  if (!phone || !name || !role) return res.status(400).json({ error: 'Données manquantes' });
  const normalized = normalizePhone(phone);

  db.run(
    'UPDATE users SET name=?, role=? WHERE phone=?',
    [name, role, normalized],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      db.get('SELECT * FROM users WHERE phone=?', [normalized], (err2, user) => {
        if (err2) return res.status(500).json({ error: err2.message });
        res.json({ ok: true, user });
      });
    }
  );
});

// POST /api/auth/update-push-token
router.post('/update-push-token', (req, res) => {
  const { userId, pushToken } = req.body;
  db.run('UPDATE users SET push_token=? WHERE id=?', [pushToken, userId], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ ok: true });
  });
});

export default router;
