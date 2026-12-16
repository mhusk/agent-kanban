import type { IncomingMessage } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { getConfig, type AppConfig } from '../config.js';
import { EMULATOR_JWT_ISSUER } from '../lib/emulatorAuth.js';
import { logCaughtError } from '../lib/errorLog.js';
import { AppError } from '../lib/errors.js';
import { resolvePublicOrigin } from '../lib/origin.js';
import { captureResponseText, readMcpRequest } from '../lib/requestLog.js';
import { createMcpServer } from '../mcp/server.js';
import {
  buildMcpOauthAuthorizationServerMetadata,
  isMcpOauthClientConfigured,
} from '../lib/mcpOauth.js';
import { createAuthMiddleware } from '../middleware/auth.js';

export function createMcpRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const baseAuthMiddleware = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );

  const buildProtectedResourceMetadata = (req: Request) => {
    const config = configOverride ?? getConfig();
    const origin = resolvePublicOrigin(req);
    const authorizationServer = isMcpOauthClientConfigured(config)
      ? origin
      : (config.workosIssuer ?? EMULATOR_JWT_ISSUER);

    return {
      resource: `${origin}/mcp`,
      authorization_servers: [authorizationServer],
      bearer_methods_supported: ['header'],
      scopes_supported: isMcpOauthClientConfigured(config)
        ? ['openid', 'profile', 'email', 'offline_access']
        : ['openid', 'profile', 'email'],
    };
  };

  router.get('/.well-known/oauth-protected-resource', (req: Request, res: Response) => {
    res.status(200).json(buildProtectedResourceMetadata(req));
  });

  router.get('/.well-known/oauth-protected-resource/mcp', (req: Request, res: Response) => {
    res.status(200).json(buildProtectedResourceMetadata(req));
  });

  router.get('/.well-known/oauth-authorization-server', (req: Request, res: Response) => {
    const config = configOverride ?? getConfig();
    if (!isMcpOauthClientConfigured(config)) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'OAuth authorization server is not configured',
        },
      });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(buildMcpOauthAuthorizationServerMetadata(resolvePublicOrigin(req)));
  });

  const requireMcpAuth = (req: Request, res: Response, next: NextFunction): void => {
    baseAuthMiddleware(req, res, (err?: unknown) => {
      if (err instanceof AppError && err.statusCode === 401) {
        const origin = resolvePublicOrigin(req);
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        );
      }
      next(err);
    });
  };

  router.post('/mcp', requireMcpAuth, (req: Request, res: Response, next: NextFunction) => {
    // Credential actor stays on req.auth (JWT human vs API key agent). Tool handlers
    // still stamp actorType agent via toMcpAgentAuth. Capture only tools/call bodies.
    const mcpRequest = readMcpRequest(req.body);
    if (mcpRequest.method === 'tools/call') {
      const readResponseText = captureResponseText(res);
      req.mcpObservation = { startedNs: process.hrtime.bigint(), readResponseText };
    }

    void (async () => {
      const auth = req.auth;
      if (!auth) {
        throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
      }

      const config = configOverride ?? getConfig();
      const server = createMcpServer(auth, {
        headerAgentName: req.header('x-agent-name'),
        householdTimezone: config.householdTimezone,
        publicOrigin: resolvePublicOrigin(req),
        requestId: req.requestId,
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on('close', () => {
        void transport.close();
        void server.close();
      });

      res.setHeader('Cache-Control', 'no-store');
      await server.connect(transport);
      await transport.handleRequest(req as unknown as IncomingMessage, res, req.body);
    })().catch((error: unknown) => {
      if (res.headersSent) {
        logCaughtError('Unhandled MCP request error', error, {
          requestId: req.requestId,
          method: req.method,
          route: '/mcp',
          tool: mcpRequest.tool,
          agentName: req.header('x-agent-name'),
        });
        return;
      }
      next(error);
    });
  });

  const handleMethodNotAllowed = (_req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      error: {
        code: 'METHOD_NOT_ALLOWED',
        message: 'Stateless MCP endpoint accepts POST requests only',
      },
    });
  };

  router.get('/mcp', handleMethodNotAllowed);
  router.delete('/mcp', handleMethodNotAllowed);

  return router;
}
