/** Cloudflare Worker entry point: every request goes to the vinext app router. */
import { enabled, sponsored } from "./sponsored.mjs";
import handler from "vinext/server/app-router-entry";

interface Env {
  ASSETS: Fetcher;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

const worker = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/api/sponsor") {
      return Promise.resolve(Response.json({enabled: enabled(env)}, {headers: {"Cache-Control":"no-store"}}));
    }
    if (path === "/api/sponsored") {
      return sponsored(request, env, (internal: Request) => handler.fetch(internal,env,ctx));
    }
    return handler.fetch(request, env, ctx);
  },
};

export default worker;
