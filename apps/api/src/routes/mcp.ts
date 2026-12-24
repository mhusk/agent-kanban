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
import { resolveMcpResourceUri } from '../lib/workosConnect.js';
import { createMcpAuthMiddleware } from '../middleware/auth.js';
import { fetchWorkosAuthorizationServerMetadata } from '../services/workosConnectClient.js';

export function createMcpRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const baseAuthMiddleware = createMcpAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );

  const buildProtectedResourceMetadata = (req: Request) => {
    const config = configOverride ?? getConfig();
    if (config.authMode === 'workos' && config.workosAuthkitDomain && !config.publicAppOrigin) {
      throw new AppError(
        500,
        'AUTH_MISCONFIGURED',
        'PUBLIC_APP_ORIGIN must be configured for WorkOS MCP OAuth',
      );
    }
    const origin = resolvePublicOrigin(req, config);
    const authorizationServer =
      config.authMode === 'workos' && config.workosAuthkitDomain
        ? config.workosAuthkitDomain
        : (config.workosIssuer ?? EMULATOR_JWT_ISSUER);

    return {
      resource: resolveMcpResourceUri(origin, config.publicAppOrigin),
      authorization_servers: [authorizationServer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
    };
  };

  router.get('/.well-known/oauth-protected-resource', (req: Request, res: Response) => {
    res.status(200).json(buildProtectedResourceMetadata(req));
  });

  router.get('/.well-known/oauth-protected-resource/mcp', (req: Request, res: Response) => {
    res.status(200).json(buildProtectedResourceMetadata(req));
  });

  router.get(
    '/.well-known/oauth-authorization-server',
    (req: Request, res: Response, next: NextFunction) => {
      const config = configOverride ?? getConfig();
      if (config.authMode !== 'workos' || !config.workosAuthkitDomain) {
        res.status(404).json({
          error: {
            code: 'NOT_FOUND',
            message: 'OAuth authorization server is not configured',
          },
        });
        return;
      }

      void fetchWorkosAuthorizationServerMetadata(config.workosAuthkitDomain)
        .then((metadata) => {
          res.setHeader('Cache-Control', 'no-store');
          res.status(200).json(metadata);
        })
        .catch(next);
    },
  );

  const requireMcpAuth = (req: Request, res: Response, next: NextFunction): void => {
    baseAuthMiddleware(req, res, (err?: unknown) => {
      if (err instanceof AppError && err.statusCode === 401) {
        const config = configOverride ?? getConfig();
        const origin = resolvePublicOrigin(req, config);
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
        publicOrigin: resolvePublicOrigin(req, config),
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
