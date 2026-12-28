import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import { requireAuth } from './middleware/auth.js';
import promptRoutes, { claudeToken } from './routes/prompt.js';

dotenv.config();

// Fail fast when no login is mounted: otherwise the container stays "up" while
// every prompt returns 500. See docker-compose.yml for the token mounts.
function verifyClaudeAuth() {
  const missing = ['cl', 'cls'].filter((engine) => !claudeToken(engine));
  if (missing.length === 2) throw new Error('no Claude token mounted (cl, cls)');
  if (missing.length) console.warn(`No Claude token for ${missing[0]}: that engine will fail`);
}

try {
  verifyClaudeAuth();
} catch (err) {
  console.error('Claude auth check failed:', err.message);
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 3100;

import crypto from 'crypto';

app.set('trust proxy', 1);

// Correlation ID middleware
app.use((req, res, next) => {
  req.id = req.headers['x-request-id'] || crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
});

app.use(helmet());

// Rate limiting - Claude Code calls are expensive
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// CORS
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
  : ['*'];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
}));

// Routes
// A prompt can carry a picture. The body is read only after the auth check.
app.use('/api/prompt', requireAuth, apiLimiter, express.json({ limit: '15mb' }), promptRoutes);

app.use(express.json({ limit: '1mb' }));

// Health check (no auth required, for monitoring)
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.use((err, req, res, next) => {
  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'CORS policy violation' });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Claude API running on port ${PORT}`);
});

export default app;
