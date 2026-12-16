import { Router, type Request, type Response } from 'express';
import type { AppConfig } from '../config.js';
import { parseBasicClientCredentials } from '../lib/mcpOauth.js';
import { getDb } from '../lib/firebase.js';
import { resolvePublicOrigin } from '../lib/origin.js';
import {
  completeMcpOauthAuthorization,
  exchangeMcpOauthToken,
  revokeMcpOauthToken,
  startMcpOauthAuthorization,
  type McpOauthFlowDeps,
  type OauthEndpointResult,
} from '../services/mcpOauthFlow.js';

function queryValue(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function sendOauthResult(res: Response, result: OauthEndpointResult): void {
  res.setHeader('Cache-Control', 'no-store');
  switch (result.kind) {
    case 'redirect':
      res.redirect(302, result.url);
      return;
    case 'json':
      if (result.authenticateHeader !== undefined) {
        res.setHeader('WWW-Authenticate', result.authenticateHeader);
      }
      res.status(result.status).json(result.body);
      return;
    case 'empty':
      res.status(result.status).send();
      return;
    default: {
      const exhaustive: never = result;
      throw new Error(`Unhandled OAuth result: ${String(exhaustive)}`);
    }
  }
}

export function createMcpOauthRouter(config: AppConfig, deps: McpOauthFlowDeps): Router {
  const router = Router();

  router.get('/oauth/authorize', (req: Request, res: Response, next) => {
    void startMcpOauthAuthorization(
      {
        config,
        origin: resolvePublicOrigin(req),
        clientId: queryValue(req, 'client_id'),
        redirectUri: queryValue(req, 'redirect_uri'),
        responseType: queryValue(req, 'response_type'),
        codeChallenge: queryValue(req, 'code_challenge'),
        codeChallengeMethod: queryValue(req, 'code_challenge_method'),
        state: queryValue(req, 'state'),
      },
      deps,
    )
      .then((result) => {
        sendOauthResult(res, result);
      })
      .catch(next);
  });

  router.get('/oauth/callback', (req: Request, res: Response, next) => {
    void completeMcpOauthAuthorization(
      {
        config,
        origin: resolvePublicOrigin(req),
        code: queryValue(req, 'code'),
        state: queryValue(req, 'state'),
        oauthError: queryValue(req, 'error'),
        db: deps.db ?? getDb(),
      },
      deps,
    )
      .then((result) => {
        sendOauthResult(res, result);
      })
      .catch(next);
  });

  router.post('/oauth/token', (req: Request, res: Response, next) => {
    void exchangeMcpOauthToken(
      {
        config,
        basic: parseBasicClientCredentials(req.header('authorization')),
        body: req.body,
      },
      deps,
    )
      .then((result) => {
        sendOauthResult(res, result);
      })
      .catch(next);
  });

  router.post('/oauth/revoke', (req: Request, res: Response, next) => {
    void revokeMcpOauthToken(
      {
        config,
        basic: parseBasicClientCredentials(req.header('authorization')),
        body: req.body,
      },
      deps,
    )
      .then((result) => {
        sendOauthResult(res, result);
      })
      .catch(next);
  });

  return router;
}
