// D1 serializes writes. Both limits are checked in the same statement that
// reserves one upstream call. Errors never fall back to unlimited access.
export const reserveSQL = `INSERT INTO grants(day,client,calls)
  SELECT ?1,?2,1 WHERE (SELECT coalesce(sum(calls),0) FROM grants WHERE day=?1) < ?3
  ON CONFLICT(day,client) DO UPDATE SET calls=calls+1 WHERE calls < ?4`;

export function enabled(env) {
  const ok = value => Number.isSafeInteger(+value) && +value > 0;
  return !!(env.QUOTA && env.SITE_KEY && env.QUOTA_SALT && ok(env.SITE_DAILY) && ok(env.CLIENT_DAILY));
}

export async function sponsored(request, env, forward) {
  const response = (status,error)=>Response.json({error},{status,headers:{"Cache-Control":"no-store"}});
  if (!enabled(env)) return response(403,"Cuewise · OFF");
  const url = new URL(request.url);
  const ip = request.headers.get("cf-connecting-ip");
  if (!ip || request.headers.get("origin") !== url.origin || request.method!=="POST" ||
      !request.headers.get("content-type")?.startsWith("application/json")) return response(403,"Cuewise · 403");
  const length = Number(request.headers.get("content-length"));
  if (!length || length > 16384) return response(413,"16 KiB");
  try {
    const input = await request.json();
    if (!input || !Array.isArray(input.items) || input.items.length>12) return response(400,"Cuewise · 400");
    const day=new Date().toISOString().slice(0,10);
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode([day,ip,env.QUOTA_SALT].join("|")));
    const client=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
    const result=await env.QUOTA.prepare(reserveSQL).bind(day,client,+env.SITE_DAILY,+env.CLIENT_DAILY).run();
    if (result.meta.changes!==1) return response(429,"Cuewise · 429");
    const upstream=await forward(new Request(new URL("/api/translate",url),{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({...input,provider:"deepseek",model:"deepseek-v4-flash",apiKey:env.SITE_KEY,singlePass:true}),
    }));
    // In a single pass our internal route can return a partial batch as 502.
    // Keep its completed work and metering, never its upstream error text.
    if (!upstream.ok && upstream.status !== 502) return response(403,"Cuewise · "+upstream.status);
    const {translations,usage}=await upstream.json();
    return Response.json({translations,usage},{status:upstream.status,headers:{"Cache-Control":"no-store"}});
  } catch {return response(403,"Cuewise · OFF");}
}
