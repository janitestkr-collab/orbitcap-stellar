// The public API, including POST /api/preview and GET /api/verify-proofs,
// uses the same read-only RPC implementation as the local judge console.
import DEPLOYMENT from '../../deployments/testnet.json' with {type:'json'};
import {publicApi} from '../../packages/testnet-rpc/public.ts';
import {TESTNET_HORIZON, TESTNET_RPC} from '../../packages/testnet-rpc/client.ts';

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://soroban-testnet.stellar.org; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
};

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const rpcUrl = env?.SOROBAN_RPC_URL || TESTNET_RPC;
    const horizonUrl = env?.HORIZON_URL || TESTNET_HORIZON;
    const buildCommit = env?.BUILD_COMMIT || null;

    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          ...SECURITY_HEADERS,
        },
      });
    }

    if (url.pathname.startsWith('/api/')) {
      return withSecurityHeaders(await publicApi(request, DEPLOYMENT, {rpcUrl, horizonUrl, buildCommit}));
    }

    if (env?.ASSETS) {
      let assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404 && request.method === 'GET' && !url.pathname.includes('.')) {
        assetRes = await env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
      }
      return withSecurityHeaders(assetRes);
    }

    return withSecurityHeaders(Response.json({error:'Not found'}, {status:404}));
  },
};
