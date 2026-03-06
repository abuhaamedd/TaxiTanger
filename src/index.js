import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { onDatabaseReady } from './config/database.js';
import authRoutes from './routes/auth.js';
import ridesRoutes from './routes/rides.js';
import { registerSocketHandlers } from './socket/handlers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = express();
const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(cors());
app.use(express.json());
app.use(express.static(join(__dirname, '../public')));

app.get('/api/health', (req, res) => res.json({ ok: true, app: 'TaxiTanger', time: new Date() }));
app.use('/api/auth', authRoutes);
app.use('/api/rides', ridesRoutes);

const PORT = process.env.PORT || 3001;

onDatabaseReady(() => {
  httpServer.listen(PORT, () => {
    console.log(`TaxiTanger backend running on port ${PORT}`);
    console.log(`Mode: ${process.env.NODE_ENV || 'development'}`);
  });
  registerSocketHandlers(io);
});
