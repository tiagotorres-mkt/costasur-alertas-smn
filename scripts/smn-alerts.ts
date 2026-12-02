// Baja las alertas oficiales del SMN (CAP SAT + avisos a corto plazo) y las guarda en smn-alerts.json.
// Lógica copiada del servidor de CostaSur (server.ts: fetchLiveSmnAlerts y sus parsers).
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const SMN_CAP_RSS_URL = "https://ssl.smn.gob.ar/CAP/AR.php";
const SMN_ACP_RSS_URL = "https://ssl.smn.gob.ar/feeds/avisocorto_GeoRSS.xml";

export type SmnCapLevel = "amarillo" | "naranja" | "rojo";

export interface ParsedSmnCapAlert {
  id: string;
  event: string;
  headline: string;
  severity: string;
  level: SmnCapLevel;
  urgency: string;
  certainty: string;
  sent: string;
  onset: string;
  expires: string;
  description: string;
  instruction: string;
  areaDesc: string;
  polygons: Array<Array<[number, number]>>;
  bbox: [number, number, number, number]; // [minLat, minLng, maxLat, maxLng]
  sourceUrl: string;
}

export interface ParsedSmnShortTermAlert {
  id: string;
  title: string;
  description: string;
  pubDate: string;
  polygons: Array<Array<[number, number]>>;
  point: [number, number] | null;
  link: string;
}

export interface SmnAlertsPayload {
  ok: boolean;
  source: string;
  fetchedAt: string;
  stale: boolean;
  alerts: ParsedSmnCapAlert[];
  shortTermAlerts: ParsedSmnShortTermAlert[];
}

let cachedPayload: { data: SmnAlertsPayload; storedAt: number } | null = null;
let inflightRefresh: Promise<SmnAlertsPayload> | null = null;

function decodeXmlEntities(raw: string): string {
  if (!raw) return "";
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    aacute: "á",
    eacute: "é",
    iacute: "í",
    oacute: "ó",
    uacute: "ú",
    ntilde: "ñ",
    Aacute: "Á",
    Eacute: "É",
    Iacute: "Í",
    Oacute: "Ó",
    Uacute: "Ú",
    Ntilde: "Ñ",
    uuml: "ü",
    Uuml: "Ü",
    deg: "°"
  };

  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&([a-zA-Z]+);/g, (full, key) => named[key] ?? full)
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(xml: string, tagName: string): string {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${escaped}>`, "i");
  const match = re.exec(xml);
  return match ? decodeXmlEntities(match[1]) : "";
}

function extractAllTags(xml: string, tagName: string): string[] {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<(?:[a-zA-Z0-9_-]+:)?${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-zA-Z0-9_-]+:)?${escaped}>`, "gi");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    out.push(m[1]);
  }
  return out;
}

function isAllowedSmnCapUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "ssl.smn.gob.ar" &&
      parsed.pathname.startsWith("/feeds/CAP/") &&
      parsed.pathname.endsWith(".xml")
    );
  } catch {
    return false;
  }
}

function parsePolygonString(raw: string): Array<[number, number]> {
  const cleaned = decodeXmlEntities(raw);
  if (!cleaned) return [];
  const tokens = cleaned.split(/\s+/);
  const ring: Array<[number, number]> = [];
  for (const token of tokens) {
    const parts = token.split(",");
    if (parts.length !== 2) continue;
    const lat = Number(parts[0]);
    const lng = Number(parts[1]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      ring.push([lat, lng]);
    }
  }
  return ring.length >= 3 ? ring : [];
}

function computeBbox(polygons: Array<Array<[number, number]>>): [number, number, number, number] {
  let minLat = 90;
  let maxLat = -90;
  let minLng = 180;
  let maxLng = -180;
  for (const ring of polygons) {
    for (const [lat, lng] of ring) {
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
    }
  }
  return [minLat, minLng, maxLat, maxLng];
}

function mapCapSeverityToLevel(severity: string): SmnCapLevel | null {
  switch (severity.trim().toLowerCase()) {
    case "extreme":
      return "rojo";
    case "severe":
      return "naranja";
    case "moderate":
    case "minor":
      return "amarillo";
    default:
      return null;
  }
}

function cleanSmnDescription(desc: string): string {
  if (!desc) return "";
  return desc.replace(/^El\s+ser[aá]\s+afectad/i, "El área será afectad");
}

async function fetchTextWithTimeout(url: string, timeoutMs = 7000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "CostaSurApp/1.0 (+https://costasurapp.web.app)",
        Accept: "application/xml, application/rss+xml, text/xml, */*"
      }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} al consultar ${url}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function runNext() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }
  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runNext());
  await Promise.all(runners);
  return results;
}

function parseCapXml(xml: string, sourceUrl: string): ParsedSmnCapAlert | null {
  const status = extractTag(xml, "status");
  const msgType = extractTag(xml, "msgType");
  if (status && status.toLowerCase() !== "actual") return null;
  if (msgType && ["cancel", "error"].includes(msgType.toLowerCase())) return null;

  const infoBlock = extractAllTags(xml, "info")[0] || xml;
  const severity = extractTag(infoBlock, "severity");
  const level = mapCapSeverityToLevel(severity);
  if (!level) return null;

  const expires = extractTag(infoBlock, "expires");
  const expiresMs = expires ? Date.parse(expires) : Number.NaN;
  if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
    return null;
  }

  const rawPolygons = extractAllTags(infoBlock, "polygon");
  const polygons = rawPolygons.map(parsePolygonString).filter((p) => p.length >= 3);
  if (polygons.length === 0) return null;

  const event = extractTag(infoBlock, "event") || "Alerta Meteorológica";
  const headline = extractTag(infoBlock, "headline") || event;
  const description = cleanSmnDescription(extractTag(infoBlock, "description"));
  const instruction = extractTag(infoBlock, "instruction");
  const onset = extractTag(infoBlock, "onset") || extractTag(xml, "sent");
  const sent = extractTag(xml, "sent");
  const identifier = extractTag(xml, "identifier") || sourceUrl;
  const areaDesc = extractTag(infoBlock, "areaDesc");

  return {
    id: identifier,
    event,
    headline,
    severity,
    level,
    urgency: extractTag(infoBlock, "urgency"),
    certainty: extractTag(infoBlock, "certainty"),
    sent,
    onset,
    expires,
    description,
    instruction,
    areaDesc,
    polygons,
    bbox: computeBbox(polygons),
    sourceUrl
  };
}

function parseShortTermRss(xml: string): ParsedSmnShortTermAlert[] {
  const items = extractAllTags(xml, "item");
  const out: ParsedSmnShortTermAlert[] = [];

  for (let i = 0; i < items.length; i++) {
    const itemXml = items[i];
    const title = extractTag(itemXml, "title");
    const description = extractTag(itemXml, "description");
    const link = extractTag(itemXml, "link");
    const pubDate = extractTag(itemXml, "pubDate");

    if (
      !title &&
      !description
    ) {
      continue;
    }
    if (/no se han emitido avisos meteorol/i.test(description)) {
      continue;
    }

    const rawPolys = extractAllTags(itemXml, "polygon");
    const polygons: Array<Array<[number, number]>> = [];
    for (const rawPoly of rawPolys) {
      // GeoRSS polygons are space-separated "lat lng lat lng ..." OR comma pairs
      const cleaned = decodeXmlEntities(rawPoly);
      if (!cleaned) continue;
      if (cleaned.includes(",")) {
        const ring = parsePolygonString(cleaned);
        if (ring.length >= 3) polygons.push(ring);
      } else {
        const nums = cleaned.split(/\s+/).map(Number).filter(Number.isFinite);
        const ring: Array<[number, number]> = [];
        for (let k = 0; k + 1 < nums.length; k += 2) {
          ring.push([nums[k], nums[k + 1]]);
        }
        if (ring.length >= 3) polygons.push(ring);
      }
    }

    let point: [number, number] | null = null;
    const rawPoint = extractTag(itemXml, "point");
    if (rawPoint) {
      const nums = rawPoint.split(/[\s,]+/).map(Number);
      if (nums.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
        point = [nums[0], nums[1]];
      }
    }

    out.push({
      id: `acp-${i}-${pubDate || title}`,
      title: title || "Aviso a Muy Corto Plazo",
      description,
      pubDate,
      polygons,
      point,
      link
    });
  }

  return out;
}

const PREV_BY_URL = new Map<string, ParsedSmnCapAlert>();

async function fetchLiveSmnAlerts(): Promise<SmnAlertsPayload> {
  const [capRssXml, acpRssXml] = await Promise.all([
    fetchTextWithTimeout(SMN_CAP_RSS_URL, 8000),
    fetchTextWithTimeout(SMN_ACP_RSS_URL, 6000).catch(() => "")
  ]);

  const itemBlocks = extractAllTags(capRssXml, "item");
  const capLinks: string[] = [];
  const seenLinks = new Set<string>();
  for (const itemXml of itemBlocks) {
    const link = extractTag(itemXml, "link");
    if (isAllowedSmnCapUrl(link) && !seenLinks.has(link)) {
      seenLinks.add(link);
      capLinks.push(link);
    }
  }

  const capErrors: string[] = [];
  let reusadas = 0;
  const parsedResults = await mapWithConcurrency(capLinks, 2, async (link) => {
    // Cada XML del SMN es inmutable (lleva fecha en el nombre): si ya lo teníamos, no se vuelve a pedir
    const cached = PREV_BY_URL.get(link);
    if (cached) {
      reusadas++;
      return cached;
    }
    for (let intento = 0; intento < 4; intento++) {
      try {
        const capXml = await fetchTextWithTimeout(link, 20000);
        const parsed = parseCapXml(capXml, link);
        if (!parsed && capErrors.length < 3) capErrors.push(`sin datos utiles: ${link} -> ${capXml.slice(0, 120)}`);
        return parsed;
      } catch (err) {
        if (intento === 3 && capErrors.length < 3) capErrors.push(`${link}: ${err instanceof Error ? err.message : err}`);
        await new Promise((r) => setTimeout(r, 4000 * (intento + 1)));
      }
    }
    return null;
  });
  console.log(`CAP: ${capLinks.length} enlaces en el RSS (${reusadas} reutilizadas de la corrida anterior)`);
  capErrors.forEach((e) => console.log("  aviso:", e));

  const alerts = parsedResults.filter((a): a is ParsedSmnCapAlert => a !== null);
  const shortTermAlerts = acpRssXml ? parseShortTermRss(acpRssXml) : [];

  return {
    ok: true,
    source: "SMN Argentina Oficial (CAP SAT)",
    fetchedAt: new Date().toISOString(),
    stale: false,
    alerts,
    shortTermAlerts
  };
}


async function main() {
  const out = process.argv[2] || "smn-alerts.json";
  const prev = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null;
  for (const a of prev?.alerts || []) if (a && a.sourceUrl) PREV_BY_URL.set(a.sourceUrl, a);
  const payload = await fetchLiveSmnAlerts();
  // Coordenadas a 3 decimales (~100 m): alcanza para saber si un lugar cae dentro del aviso y baja mucho el peso
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  for (const a of payload.alerts) {
    a.polygons = a.polygons.map((poly) => poly.map(([la, ln]) => [r3(la), r3(ln)] as [number, number]));
    a.bbox = a.bbox.map(r3) as [number, number, number, number];
  }
  // Si el SMN respondió pero vacío por un error de red en todos los CAP, no pisar datos buenos recientes
  const sameContent =
    prev && JSON.stringify(prev.alerts) === JSON.stringify(payload.alerts) &&
    JSON.stringify(prev.shortTermAlerts) === JSON.stringify(payload.shortTermAlerts);
  // Resguardo: si no se pudo bajar ninguna alerta CAP, se conservan las anteriores que sigan vigentes
  if (payload.alerts.length === 0 && prev && Array.isArray(prev.alerts) && prev.alerts.length > 0) {
    const now = Date.now();
    const vigentes = prev.alerts.filter((a: any) => !a.expires || Date.parse(a.expires) > now);
    console.log(`Sin alertas CAP nuevas: se conservan ${vigentes.length} vigentes de la corrida anterior`);
    payload.alerts = vigentes;
    payload.stale = true;
  }
  writeFileSync(out, JSON.stringify(payload) + "\n");
  console.log(`SMN: ${payload.alerts.length} alertas CAP, ${payload.shortTermAlerts.length} avisos a corto plazo${sameContent ? " (sin cambios)" : ""}`);
}

main().catch((err) => {
  console.error("No se pudo consultar el SMN:", err instanceof Error ? err.message : err);
  process.exit(1);
});
