// Copyright 2025 Amazon.com, Inc. or its affiliates.
// SPDX-License-Identifier: MIT-0

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import dotenv from 'dotenv';
import swaggerUi from 'swagger-ui-express';
import { swaggerSpec } from './config/swagger';
import { createLogger } from './config/logger';
import { errorHandler } from './middleware/errorHandler';
import { requestLogger } from './middleware/requestLogger';
import { TRUST_PROXY_HOPS } from './config/trustProxy';
import { assertAuthConfig, buildCorsOptions, shouldServeApiDocs } from './config/security';
import { healthRoutes } from './controllers/healthController';
import { mountApiRoutes } from './routes';
import { WebSocketServer } from './websocket/WebSocketServer';
import { SessionService } from './services/SessionService';
import { UserSessionStorage } from './services/UserSessionStorage';

// Load environment variables
dotenv.config();

const app = express();
const logger = createLogger();
const PORT = Number(process.env.PORT) || 3000;
// Loopback by default so a local `npm run dev` is not reachable from other
// machines. The container image sets HOST=0.0.0.0, where the task's security
// group (ALB-only ingress) is the network boundary.
const HOST = process.env.HOST || '127.0.0.1';

// Refuse to start with authentication disabled unless bound to loopback.
assertAuthConfig();

// Behind CloudFront -> ALB there are two trusted proxy hops in front of the
// app. Set a bounded hop count (NOT `true`) so Express derives the real client
// IP from X-Forwarded-For for the rate limiter, without letting a client spoof
// X-Forwarded-For to escape it. The WebSocket upgrade path uses the same value.
app.set('trust proxy', TRUST_PROXY_HOPS);

// Security middleware
app.use(helmet());
// Cross-origin browser access only from the origins listed in CORS_ORIGIN.
app.use(cors(buildCorsOptions()));

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Compression middleware
app.use(compression());

app.use(requestLogger);

// Create shared service instances
const userSessionStorage = new UserSessionStorage();
const sessionService = new SessionService(userSessionStorage);

// API Documentation with authentication
const swaggerOptions = {
  swaggerOptions: {
    persistAuthorization: true,
  }
};

// The API schema is unauthenticated, so serve it only on a loopback bind or
// when ENABLE_API_DOCS=true is set.
if (shouldServeApiDocs()) {
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, swaggerOptions));
  app.get('/api/openapi.json', (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.send(swaggerSpec);
  });
}


// /health stays public for load-balancer and container health checks.
app.use('/health', healthRoutes);

/**
 * @swagger
 * /api:
 *   get:
 *     summary: API root endpoint
 *     description: Returns basic API information and status
 *     responses:
 *       200:
 *         description: API information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 name:
 *                   type: string
 *                   example: "AI Multi-Persona Conversation Ochestrator Backend"
 *                 version:
 *                   type: string
 *                   example: "1.0.0"
 *                 status:
 *                   type: string
 *                   example: "running"
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 */
// Root endpoint - public liveness/info marker (no sensitive data).
app.get('/api/', (req, res) => {
  res.json({
    name: 'AI Multi-Persona Conversation Orchestrator Backend',
    version: '1.0.0',
    status: 'running',
    timestamp: new Date().toISOString(),
  });
});

// Authenticated /api routes (rate limit, auth, controllers); see routes.ts.
mountApiRoutes(app, sessionService, userSessionStorage);

// Error handling middleware (must be last)
app.use(errorHandler);

// Start server
const server = app.listen(PORT, HOST, () => {
  logger.info(`AI Multi-Persona Conversation Ochestrator Backend started on ${HOST}:${PORT}`);
  logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
});

// Initialize WebSocket server with shared SessionService and UserSessionStorage
const webSocketServer = new WebSocketServer(server, sessionService, userSessionStorage);
logger.info('WebSocket server initialized on /ws path');

// CRITICAL FIX: Make WebSocket server globally accessible for audio queue processing
(global as any).webSocketServer = webSocketServer;

// Graceful shutdown
process.on('SIGTERM', () => {
  logger.info('SIGTERM received, shutting down gracefully');
  webSocketServer.shutdown();
  server.close(() => {
    logger.info('Process terminated');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  logger.info('SIGINT received, shutting down gracefully');
  webSocketServer.shutdown();
  server.close(() => {
    logger.info('Process terminated');
    process.exit(0);
  });
});

export default app;
