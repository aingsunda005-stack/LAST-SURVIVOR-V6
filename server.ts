import express from 'express';
import { createServer as createHttpServer } from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { createCloudDownloadRouter } from './server/cloudRoutes.ts';
import { verifyFirebaseIdToken } from './server/authVerify.ts';
import { createMultiplayerEngine } from './server/multiplayerEngine.ts';

const FIREBASE_CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'firebase-applet-config.json'
);
let FIREBASE_PROJECT_ID = 'gen-lang-client-0055092992';
try {
  const rawCfg = JSON.parse(fs.readFileSync(FIREBASE_CONFIG_PATH, 'utf8')) as { projectId?: string };
  if (rawCfg.projectId) {
    FIREBASE_PROJECT_ID = rawCfg.projectId;
  }
} catch {
  // use default projectId fallback
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

const mpEngine = createMultiplayerEngine({
  firebaseProjectId: FIREBASE_PROJECT_ID,
});

interface PendingOAuthState {
  provider: 'vk' | 'x';
  codeVerifier: string;
  redirectUri: string;
  createdAt: number;
}

interface SupportTicketRecord {
  ticketId: string;
  category: string;
  playerCode: string;
  contactEmail: string;
  subject: string;
  description: string;
  receivedAt: string;
}

const oauthPendingStates = new Map<string, PendingOAuthState>();
const supportTickets: SupportTicketRecord[] = [];
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function cleanupExpiredOAuthStates() {
  const cutoff = Date.now() - OAUTH_STATE_TTL_MS;
  for (const [k, v] of oauthPendingStates.entries()) {
    if (v.createdAt < cutoff) {
      oauthPendingStates.delete(k);
    }
  }
}

function resolveAppBaseUrl(req: express.Request): string {
  const envUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (envUrl) return envUrl;
  const protoHeader = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim();
  const hostHeader = String(req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`)
    .split(',')[0]
    .trim();
  const safeProto = protoHeader === 'https' ? 'https' : 'http';
  return `${safeProto}://${hostHeader}`;
}

function getOAuthProviderConfig(provider: 'vk' | 'x') {
  if (provider === 'vk') {
    const clientId = (process.env.VK_CLIENT_ID || '').trim();
    const clientSecret = (process.env.VK_CLIENT_SECRET || '').trim();
    return {
      configured: Boolean(clientId && clientSecret),
      clientId,
      clientSecret,
      label: 'VK',
    };
  }
  const clientId = (process.env.X_CLIENT_ID || '').trim();
  const clientSecret = (process.env.X_CLIENT_SECRET || '').trim();
  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
    label: 'X',
  };
}

function renderOAuthCallbackHtml(
  messagePayload: Record<string, unknown>,
  heading: string,
  subtitle: string
): string {
  const safeJson = JSON.stringify(messagePayload).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const safeHeading = heading.replace(/[<>&"]/g, '');
  const safeSubtitle = subtitle.replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="id">
  <head>
    <meta charset="utf-8" />
    <title>LAST SURVIVOR — OAuth</title>
    <style>
      body { background:#050914; color:#f1f5f9; font-family:system-ui,sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }
      .card { background:#0d1424; border:1px solid #f59e0b; padding:24px 28px; max-width:360px; text-align:center; }
      h1 { font-size:16px; margin:0 0 8px; letter-spacing:0.06em; }
      p { font-size:13px; color:#94a3b8; margin:0; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${safeHeading}</h1>
      <p>${safeSubtitle}</p>
    </div>
    <script>
      (function () {
        var data = ${safeJson};
        try {
          if (window.opener && typeof window.opener.postMessage === 'function') {
            window.opener.postMessage(data, '*');
          }
        } catch (e) {}
        setTimeout(function () { window.close(); }, 350);
      })();
    </script>
  </body>
</html>`;
}

async function startServer() {
  const app = express();
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.json(mpEngine.getHealthStats());
  });

  app.use('/api/cloud', createCloudDownloadRouter());

  app.post('/api/auth/verify-token', async (req, res) => {
    const idToken = typeof req.body?.idToken === 'string' ? req.body.idToken : '';
    if (!idToken || idToken.length > 8192) {
      return res.status(400).json({ ok: false, error: 'Missing or invalid idToken' });
    }
    try {
      const verified = await verifyFirebaseIdToken(idToken, FIREBASE_PROJECT_ID);
      return res.json({
        ok: true,
        uid: verified.uid,
        email: verified.email,
        provider: verified.provider,
        authTime: verified.authTime,
        expiresAt: verified.expiresAt,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Token verification failed';
      const isNetworkIssue =
        msg.includes('Failed to fetch Google public keys') ||
        msg.includes('fetch failed') ||
        msg.includes('ENOTFOUND') ||
        msg.includes('EAI_AGAIN');
      return res.status(isNetworkIssue ? 503 : 401).json({
        ok: false,
        networkUnavailable: isNetworkIssue,
        error: msg,
      });
    }
  });

  app.get('/api/auth/providers', (req, res) => {
    const baseUrl = resolveAppBaseUrl(req);
    const vk = getOAuthProviderConfig('vk');
    const x = getOAuthProviderConfig('x');
    res.json({
      ok: true,
      providers: {
        guest: { configured: true, mode: 'anonymous' },
        google: { configured: true, mode: 'firebase' },
        facebook: { configured: true, mode: 'firebase' },
        vk: {
          configured: vk.configured,
          mode: 'oauth2',
          callbackUrl: `${baseUrl}/api/auth/oauth/vk/callback`,
        },
        x: {
          configured: x.configured,
          mode: 'oauth2',
          callbackUrl: `${baseUrl}/api/auth/oauth/x/callback`,
        },
      },
    });
  });

  app.get('/api/auth/oauth/:provider/url', (req, res) => {
    const rawProvider = req.params.provider;
    if (rawProvider !== 'vk' && rawProvider !== 'x') {
      return res.status(400).json({ ok: false, error: 'Unsupported OAuth provider' });
    }
    const cfg = getOAuthProviderConfig(rawProvider);
    if (!cfg.configured) {
      return res.status(501).json({
        ok: false,
        configured: false,
        provider: rawProvider,
        error: `Integrasi OAuth ${cfg.label} belum dikonfigurasi pada server (${rawProvider.toUpperCase()}_CLIENT_ID / ${rawProvider.toUpperCase()}_CLIENT_SECRET belum diisi).`,
      });
    }

    cleanupExpiredOAuthStates();
    const state = crypto.randomBytes(24).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    const redirectUri = `${resolveAppBaseUrl(req)}/api/auth/oauth/${rawProvider}/callback`;

    oauthPendingStates.set(state, {
      provider: rawProvider,
      codeVerifier,
      redirectUri,
      createdAt: Date.now(),
    });

    if (rawProvider === 'vk') {
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        display: 'popup',
        scope: 'email',
        response_type: 'code',
        v: '5.199',
        state,
      });
      return res.json({
        ok: true,
        provider: 'vk',
        url: `https://oauth.vk.com/authorize?${params.toString()}`,
      });
    }

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      scope: 'users.read tweet.read',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    return res.json({
      ok: true,
      provider: 'x',
      url: `https://twitter.com/i/oauth2/authorize?${params.toString()}`,
    });
  });

  app.get(
    ['/api/auth/oauth/:provider/callback', '/api/auth/oauth/:provider/callback/'],
    async (req, res) => {
      const rawProvider = req.params.provider;
      if (rawProvider !== 'vk' && rawProvider !== 'x') {
        return res
          .status(400)
          .type('html')
          .send(
            renderOAuthCallbackHtml(
              { type: 'OAUTH_AUTH_ERROR', error: 'Provider OAuth tidak dikenal.' },
              'Autentikasi Gagal',
              'Provider OAuth tidak valid.'
            )
          );
      }

      const errorParam = typeof req.query.error === 'string' ? req.query.error : '';
      const codeParam = typeof req.query.code === 'string' ? req.query.code : '';
      const stateParam = typeof req.query.state === 'string' ? req.query.state : '';

      if (errorParam) {
        return res
          .status(400)
          .type('html')
          .send(
            renderOAuthCallbackHtml(
              { type: 'OAUTH_AUTH_ERROR', provider: rawProvider, error: errorParam },
              'Login Dibatalkan',
              'Otorisasi dibatalkan oleh pengguna atau ditolak provider.'
            )
          );
      }

      const pending = stateParam ? oauthPendingStates.get(stateParam) : undefined;
      if (stateParam) oauthPendingStates.delete(stateParam);
      if (!pending || pending.provider !== rawProvider || !codeParam) {
        return res
          .status(400)
          .type('html')
          .send(
            renderOAuthCallbackHtml(
              { type: 'OAUTH_AUTH_ERROR', provider: rawProvider, error: 'State OAuth tidak valid atau kedaluwarsa.' },
              'Sesi Kedaluwarsa',
              'State verifikasi OAuth tidak valid. Silakan ulangi login.'
            )
          );
      }

      const cfg = getOAuthProviderConfig(rawProvider);
      if (!cfg.configured) {
        return res
          .status(501)
          .type('html')
          .send(
            renderOAuthCallbackHtml(
              { type: 'OAUTH_AUTH_ERROR', provider: rawProvider, error: 'Provider belum dikonfigurasi.' },
              'Belum Dikonfigurasi',
              'Kredensial OAuth server belum tersedia.'
            )
          );
      }

      try {
        let externalUid = '';
        let nickname = '';
        let email = '';

        if (rawProvider === 'vk') {
          const tokenUrl = new URL('https://oauth.vk.com/access_token');
          tokenUrl.searchParams.set('client_id', cfg.clientId);
          tokenUrl.searchParams.set('client_secret', cfg.clientSecret);
          tokenUrl.searchParams.set('redirect_uri', pending.redirectUri);
          tokenUrl.searchParams.set('code', codeParam);
          const tokenRes = await fetch(tokenUrl.toString());
          const tokenData = (await tokenRes.json()) as {
            access_token?: string;
            user_id?: number;
            email?: string;
            error_description?: string;
          };
          if (!tokenRes.ok || !tokenData.access_token || !tokenData.user_id) {
            throw new Error(tokenData.error_description || 'Gagal menukar kode OAuth VK.');
          }
          externalUid = `vk_${tokenData.user_id}`;
          email = typeof tokenData.email === 'string' ? tokenData.email : '';
          nickname = `VK_${String(tokenData.user_id).slice(-6)}`;
        } else {
          const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
          const tokenRes = await fetch('https://api.twitter.com/2/oauth2/token', {
            method: 'POST',
            headers: {
              Authorization: `Basic ${basic}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              code: codeParam,
              grant_type: 'authorization_code',
              client_id: cfg.clientId,
              redirect_uri: pending.redirectUri,
              code_verifier: pending.codeVerifier,
            }).toString(),
          });
          const tokenData = (await tokenRes.json()) as {
            access_token?: string;
            error_description?: string;
          };
          if (!tokenRes.ok || !tokenData.access_token) {
            throw new Error(tokenData.error_description || 'Gagal menukar kode OAuth X.');
          }
          const userRes = await fetch('https://api.twitter.com/2/users/me', {
            headers: { Authorization: `Bearer ${tokenData.access_token}` },
          });
          const userData = (await userRes.json()) as {
            data?: { id?: string; username?: string; name?: string };
          };
          if (!userRes.ok || !userData.data?.id) {
            throw new Error('Gagal memuat profil X pengguna.');
          }
          externalUid = `x_${userData.data.id}`;
          nickname = (userData.data.username || userData.data.name || 'XSurvivor').slice(0, 18);
        }

        return res.type('html').send(
          renderOAuthCallbackHtml(
            {
              type: 'OAUTH_AUTH_SUCCESS',
              provider: rawProvider,
              profile: {
                uid: externalUid,
                nickname,
                email,
              },
            },
            'Autentikasi Berhasil',
            'Menutup jendela dan kembali ke LAST SURVIVOR...'
          )
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Verifikasi OAuth gagal.';
        return res
          .status(502)
          .type('html')
          .send(
            renderOAuthCallbackHtml(
              { type: 'OAUTH_AUTH_ERROR', provider: rawProvider, error: msg },
              'Autentikasi Gagal',
              msg
            )
          );
      }
    }
  );

  app.post('/api/support/ticket', (req, res) => {
    const body = req.body || {};
    const allowedCategories = new Set([
      'account_help',
      'login_issue',
      'account_recovery',
      'bug_report',
      'general_support',
    ]);
    const category =
      typeof body.category === 'string' && allowedCategories.has(body.category)
        ? body.category
        : '';
    const subject = typeof body.subject === 'string' ? body.subject.trim().slice(0, 120) : '';
    const description =
      typeof body.description === 'string' ? body.description.trim().slice(0, 1500) : '';
    const playerCode =
      typeof body.playerCode === 'string' ? body.playerCode.trim().slice(0, 32) : '';
    const contactEmail =
      typeof body.contactEmail === 'string' ? body.contactEmail.trim().slice(0, 120) : '';

    if (!category || subject.length < 3 || description.length < 10) {
      return res.status(400).json({
        ok: false,
        error: 'Kategori, subjek (min 3 karakter), dan deskripsi (min 10 karakter) wajib diisi.',
      });
    }

    const ticketId = `CS-${Date.now().toString(36).toUpperCase()}-${crypto
      .randomBytes(2)
      .toString('hex')
      .toUpperCase()}`;
    const receivedAt = new Date().toISOString();
    supportTickets.unshift({
      ticketId,
      category,
      playerCode,
      contactEmail,
      subject,
      description,
      receivedAt,
    });
    if (supportTickets.length > 200) {
      supportTickets.pop();
    }

    return res.status(201).json({
      ok: true,
      ticketId,
      category,
      status: 'received',
      receivedAt,
    });
  });

  app.get('/api/online-players', (_req, res) => {
    res.json({
      players: mpEngine.getOnlinePlayers(),
    });
  });

  app.get('/api/leaderboard', (_req, res) => {
    res.json({ entries: mpEngine.getLeaderboard() });
  });

  app.post('/api/match/validate', (req, res) => {
    const result = mpEngine.validateMatchResultHttp((req.body || {}) as Record<string, unknown>);
    return res.status(result.status).json(result.body);
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found');
      }
    });
  }

  const httpServer = createHttpServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  mpEngine.attachToWss(wss);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Last Survivor server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Last Survivor server:', err);
  process.exit(1);
});
