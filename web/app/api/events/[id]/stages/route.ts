import { NextRequest, NextResponse } from "next/server";
import { getUserFromRequest } from "../../../../../lib/supabase/auth";
import { parseGPXWaypoints, parseGPXCoordinates, kmlToGPX } from "../../../../../lib/geo";
import { unzipSync, strFromU8 } from "fflate";

async function requireOrganizer(request: NextRequest, eventId: string) {
  const { user, supabase } = await getUserFromRequest(request);
  if (!user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  const { data: event } = await supabase
    .from("events").select("id, organizer_id, active_stage_id").eq("id", eventId).single();
  if (!event || event.organizer_id !== user.id) {
    return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return { user, supabase, event };
}

// GET — list stages for an event (+ which is active)
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const guard = await requireOrganizer(request, id);
  if ("error" in guard) return guard.error;

  // ?full=1 also returns each stage's route_line, so the organizer's own
  // maps can draw every stage regardless of the public-page settings.
  const full = request.nextUrl.searchParams.get("full") === "1";

  const { data, error } = await guard.supabase!
    .from("event_stages")
    .select(`id, name, position, color, visible, waypoints, created_at${full ? ", route_line" : ""}`)
    .eq("event_id", id)
    .order("position", { ascending: true })
    .order("created_at", { ascending: true });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ stages: data ?? [], active_stage_id: guard.event!.active_stage_id ?? null });
}

// POST — add a stage (multipart: file + name, or JSON { gpx, name })
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const guard = await requireOrganizer(request, id);
  if ("error" in guard) return guard.error;

  let gpx = "";
  let name = "";
  const contentType = request.headers.get("content-type") ?? "";

  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData();
    const file = form.get("file") as File | null;
    if (!file) return NextResponse.json({ error: "No file provided" }, { status: 400 });
    const lower = file.name.toLowerCase();
    const isGpx = lower.endsWith(".gpx");
    const isKml = lower.endsWith(".kml");
    const isKmz = lower.endsWith(".kmz");
    if (!isGpx && !isKml && !isKmz) {
      return NextResponse.json({ error: "File must be a .gpx, .kml, or .kmz file" }, { status: 400 });
    }
    if (file.size > 10_000_000) {
      return NextResponse.json({ error: "File too large (10 MB max)" }, { status: 400 });
    }
    name = ((form.get("name") as string) || file.name.replace(/\.(gpx|kml|kmz)$/i, "")).trim();
    if (isGpx) {
      gpx = await file.text();
    } else if (isKml) {
      gpx = kmlToGPX(await file.text(), name);
    } else {
      // KMZ = zipped KML; extract the first .kml entry (usually doc.kml)
      try {
        const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
        const kmlName =
          Object.keys(files).find((n) => n.toLowerCase() === "doc.kml") ||
          Object.keys(files).find((n) => n.toLowerCase().endsWith(".kml"));
        if (!kmlName) {
          return NextResponse.json({ error: "That KMZ has no KML inside it." }, { status: 400 });
        }
        gpx = kmlToGPX(strFromU8(files[kmlName]), name);
      } catch {
        return NextResponse.json({ error: "Could not read that KMZ file." }, { status: 400 });
      }
    }
  } else {
    const body = await request.json();
    gpx = body.gpx ?? "";
    name = (body.name ?? "").trim();
  }

  if (!gpx.includes("<gpx")) {
    return NextResponse.json({ error: "That doesn't look like a valid GPX file" }, { status: 400 });
  }
  if (!name) return NextResponse.json({ error: "Give the stage a name" }, { status: 400 });

  // next position = current count
  const { count } = await guard.supabase!
    .from("event_stages").select("*", { count: "exact", head: true }).eq("event_id", id);

  const waypoints = parseGPXWaypoints(gpx);

  // Compact route line for the map — [[lng,lat], ...], downsampled so a
  // dense stage never bloats the live feed. The raw GPX still lives in
  // route_gpx for export, but is never sent to the map.
  const coords = parseGPXCoordinates(gpx);
  const MAX_PTS = 2500;
  const step = coords.length > MAX_PTS ? Math.ceil(coords.length / MAX_PTS) : 1;
  const route_line = coords.filter((_, i) => i % step === 0 || i === coords.length - 1)
    .map((c) => [c.lng, c.lat]);

  const { data, error } = await guard.supabase!
    .from("event_stages")
    .insert({ event_id: id, name, route_gpx: gpx, position: count ?? 0, waypoints, route_line })
    .select("id, name, position, color, visible, waypoints, created_at")
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // If this is the first stage, make it active automatically.
  if ((count ?? 0) === 0) {
    await guard.supabase!.rpc("activate_event_stage", { p_event_id: id, p_stage_id: data.id });
  }

  return NextResponse.json({ stage: data }, { status: 201 });
}
