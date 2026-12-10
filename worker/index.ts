// Worker の入口。Cloudflare は入口ファイルの export を「処理の入口」としてしか受け付けないので、
// 中身(定数・関数)は api.ts に置き、ここでは default だけを出す。
import { handleApi, type Env, type WaitUntil } from './api';

export default {
  async fetch(request: Request, env: Env, ctx?: WaitUntil): Promise<Response> {
    if (new URL(request.url).pathname.startsWith('/api/')) return handleApi(request, env, ctx);
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('not found', { status: 404 });
  },
};
