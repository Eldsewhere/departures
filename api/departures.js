// Vercel function for /api/departures: the same answers as server.js (see lib/departures.js).
import { departures, corsHeaders } from "../lib/departures.js";

export async function GET(request) {
  const { status, body } = await departures(new URL(request.url).searchParams);
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...corsHeaders(request.headers.get("origin")) },
  });
}

export function OPTIONS(request) {
  return new Response(null, {
    status: 204,
    headers: { "Access-Control-Allow-Methods": "GET", ...corsHeaders(request.headers.get("origin")) },
  });
}
