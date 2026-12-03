import { handleAdmin } from "./admin";
import { handleDrop } from "./drop";
import { HttpError, json, type Env } from "./util";

const PAGE_HEADERS = {
  // The share URL *is* the credential — never leak it via Referer, and keep it out of search engines.
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
  "cache-control": "no-store",
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    try {
      let segments: string[];
      try {
        segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      } catch {
        throw new HttpError(400, "Bad URL");
      }
      if (segments[0] === "api" && segments[1] === "admin") {
        return await handleAdmin(request, env, segments.slice(2));
      }
      if (segments[0] === "api" && segments[1] === "drop" && segments[2]) {
        return await handleDrop(request, env, ctx, segments.slice(2));
      }

      if (request.method === "GET" || request.method === "HEAD") {
        // Recipient page: /d/<link id>. The page reads the id from its own URL.
        if (segments[0] === "d" && segments[1] && segments.length === 2) {
          const page = await env.ASSETS.fetch(new URL("/drop", url));
          const res = new Response(page.body, page);
          for (const [k, v] of Object.entries(PAGE_HEADERS)) res.headers.set(k, v);
          return res;
        }
        if (url.pathname === "/") return Response.redirect(new URL("/admin", url).toString(), 302);
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      if (err instanceof HttpError) {
        return json({ error: err.message, ...err.extra }, err.status);
      }
      console.error(err);
      return json({ error: "Internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
