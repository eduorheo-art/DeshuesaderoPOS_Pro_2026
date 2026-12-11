const allowedDomains = [
  "charm.li",
  "partsouq.com",
  "7zap.com",
  "catcar.info"
];

const corsHeaders = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin"
});

const jsonResponse = (origin: string, status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" }
  });

const normalize = (value: string) => value
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, " ")
  .trim();

const decodeHtml = (value: string) => value
  .replace(/&amp;/g, "&")
  .replace(/&quot;/g, "\"")
  .replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">");

const isAllowedUrl = (value: string) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      allowedDomains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
};

const parseLinks = (html: string, baseUrl: string, terms: string[], requiredTermGroups: string[][] = []) => {
  const links: Array<{ title: string; url: string }> = [];
  const seen = new Set<string>();
  const anchors = html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi);

  for (const match of anchors) {
    const title = decodeHtml(match[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
    if (!title) continue;

    let url: URL;
    try {
      url = new URL(decodeHtml(match[1]), baseUrl);
    } catch {
      continue;
    }
    if (!isAllowedUrl(url.href) || seen.has(url.href)) continue;

    const searchable = normalize(`${title} ${url.pathname}`);
    const matchesQuery = terms.some(term => term.length >= 3 && searchable.includes(term));
    const matchesRequiredGroups = requiredTermGroups.every(group =>
      !group.length || group.some(term => searchable.includes(term))
    );
    if (matchesQuery && matchesRequiredGroups) {
      seen.add(url.href);
      links.push({ title: title.slice(0, 180), url: url.href });
      if (links.length === 5) break;
    }
  }
  return links;
};

const readLimitedText = async (stream: ReadableStream<Uint8Array> | null, maxBytes: number) => {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Response body too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
};

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

const quartile = (values: number[], fraction: number) =>
  values[Math.min(values.length - 1, Math.floor((values.length - 1) * fraction))];

const marketSearchUrl = (make: string, vehicle: string, year: string, part: string) => {
  const query = [make, vehicle, year, part, "usado"].filter(Boolean).join(" ");
  return `https://listado.mercadolibre.com.mx/${query
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")}`;
};

Deno.serve(async request => {
  const origin = (request.headers.get("Origin") || "").replace(/\/$/, "");
  const allowedOrigins = new Set([
    "https://eduorheo-art.github.io",
    "http://127.0.0.1:5500",
    "http://localhost:5500",
    "null",
    ...(Deno.env.get("YONKE_ALLOWED_ORIGINS") || "")
      .split(",")
      .map(value => value.trim().replace(/\/$/, ""))
      .filter(Boolean)
  ]);
  if (!allowedOrigins.has(origin)) return jsonResponse(origin || "*", 403, { error: "Origin not allowed" });
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(origin) });
  if (request.method !== "POST") return jsonResponse(origin, 405, { error: "Method not allowed" });

  const authorization = request.headers.get("Authorization");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!authorization?.startsWith("Bearer ") || !supabaseUrl || !anonKey) {
    return jsonResponse(origin, 503, { error: "Authenticated Supabase session is required" });
  }

  try {
    const identityResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: authorization },
      signal: AbortSignal.timeout(7000)
    });
    if (!identityResponse.ok) return jsonResponse(origin, 401, { error: "Authentication required" });

    const length = Number(request.headers.get("Content-Length") || 0);
    if (length > 16_384) return jsonResponse(origin, 413, { error: "Request too large" });
    let raw: string;
    try {
      raw = await readLimitedText(request.body, 16_384);
    } catch (error) {
      if (error instanceof Error && error.message === "Response body too large") {
        return jsonResponse(origin, 413, { error: "Request too large" });
      }
      throw error;
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(raw);
    } catch {
      return jsonResponse(origin, 400, { error: "Invalid JSON request" });
    }
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return jsonResponse(origin, 400, { error: "Expected a JSON object" });
    }
    const body = parsedBody as Record<string, unknown>;
    if (body.action === "market_prices") {
      if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 20) {
        return jsonResponse(origin, 400, { error: "Provide between 1 and 20 items" });
      }

      const marketToken = Deno.env.get("MERCADOLIBRE_ACCESS_TOKEN") || "";
      const output = await Promise.all(body.items.map(async (rawItem: unknown) => {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return { id: "", error: "Invalid item" };
        }
        const item = rawItem as Record<string, unknown>;
        const value = (key: string) => typeof item[key] === "string" ? item[key].trim().slice(0, 100) : "";
        const id = value("id");
        const make = value("make");
        const vehicle = value("vehicle");
        const year = value("year");
        const part = value("part");
        if (!id || !vehicle || !part) return { id, error: "Vehicle, part and id are required" };

        const searchUrl = marketSearchUrl(make, vehicle, year, part);
        if (!marketToken) {
          return {
            id,
            error: "Falta configurar el secreto MERCADOLIBRE_ACCESS_TOKEN en Supabase para consultar la API. Puedes abrir la búsqueda manual.",
            searchUrl
          };
        }
        const query = [make, vehicle, year, part].filter(Boolean).join(" ");
        const apiUrl = new URL("https://api.mercadolibre.com/sites/MLM/search");
        apiUrl.search = new URLSearchParams({ q: query, limit: "50", condition: "used" }).toString();
        try {
          const headers: Record<string, string> = { Accept: "application/json" };
          if (marketToken) headers.Authorization = `Bearer ${marketToken}`;
          const response = await fetch(apiUrl, {
            headers,
            signal: AbortSignal.timeout(10000)
          });
          if (!response.ok) {
            const error = response.status === 401 || response.status === 403
              ? `Mercado Libre rechazó el acceso (HTTP ${response.status}). Configura o renueva MERCADOLIBRE_ACCESS_TOKEN con un token OAuth autorizado.`
              : `Mercado Libre API respondió HTTP ${response.status}`;
            return {
              id,
              error,
              searchUrl
            };
          }
          if (new URL(response.url).hostname !== "api.mercadolibre.com") {
            return { id, error: "Mercado Libre redirigió fuera de su API permitida", searchUrl };
          }

          const data = await response.json();
          const ignoredTokens = new Set(["con", "del", "para", "por", "una", "uno", "las", "los"]);
          const partTokens = normalize(part).split(/\s+/)
            .filter(token => token.length >= 3 && !ignoredTokens.has(token));
          const vehicleTokens = normalize(`${make} ${vehicle}`).split(/\s+/)
            .filter(token => token.length >= 3 && !ignoredTokens.has(token) && !/^(19|20)\d{2}$/.test(token));
          const rawListings = Array.isArray(data?.results) ? data.results : [];
          const listings = rawListings.filter((listing: {
            title?: string;
            condition?: string;
            currency_id?: string;
            price?: number;
            permalink?: string;
          }) => {
            if (listing.condition !== "used" || listing.currency_id !== "MXN" ||
              !Number.isFinite(Number(listing.price)) || Number(listing.price) <= 0) return false;
            try {
              const listingUrl = new URL(String(listing.permalink || ""));
              if (listingUrl.protocol !== "https:" ||
                !["mercadolibre.com.mx", "mercadolibre.com"].some(domain =>
                  listingUrl.hostname === domain || listingUrl.hostname.endsWith(`.${domain}`)
                )) return false;
            } catch {
              return false;
            }
            const title = normalize(String(listing.title || ""));
            const partHits = partTokens.filter(token => title.includes(token)).length;
            const vehicleHits = vehicleTokens.filter(token => title.includes(token)).length;
            return partHits >= Math.max(1, Math.ceil(partTokens.length * 0.5)) &&
              (!vehicleTokens.length || vehicleHits >= Math.max(1, Math.ceil(vehicleTokens.length * 0.5)));
          }).map((listing: {
            title: string;
            price: number;
            permalink: string;
          }) => ({
            title: String(listing.title).slice(0, 180),
            price: Number(listing.price),
            url: listing.permalink
          }));

          const orderedPrices = listings.map((listing: { price: number }) => listing.price).sort((a: number, b: number) => a - b);
          let stablePrices = orderedPrices;
          if (orderedPrices.length >= 4) {
            const q1 = quartile(orderedPrices, 0.25);
            const q3 = quartile(orderedPrices, 0.75);
            const spread = q3 - q1;
            const filtered = orderedPrices.filter(price => price >= q1 - 1.5 * spread && price <= q3 + 1.5 * spread);
            if (filtered.length >= 3) stablePrices = filtered;
          }
          const sample = listings.filter(listing => stablePrices.includes(listing.price)).slice(0, 5);
          const enoughData = stablePrices.length >= 3;
          return {
            id,
            medianPrice: enoughData ? Math.round(median(stablePrices)) : null,
            sampleCount: stablePrices.length,
            sample,
            searchUrl,
            error: enoughData ? "" : `Solo hay ${stablePrices.length} publicaciones usadas comparables en MXN; se requieren al menos 3 para calcular una mediana.`
          };
        } catch (error) {
          console.warn("Mercado Libre price search failed:", error);
          return { id, error: error instanceof Error ? error.message : "Mercado Libre search failed", searchUrl };
        }
      }));

      return jsonResponse(origin, 200, { source: "Mercado Libre México", results: output });
    }

    if (body.action === "decode_vin") {
      const vin = typeof body.vin === "string" ? body.vin.trim().toUpperCase() : "";
      if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) {
        return jsonResponse(origin, 400, { error: "A valid 17-character VIN is required" });
      }

      const decoderUrl = `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(vin)}?format=json`;
      const decoderResponse = await fetch(decoderUrl, { signal: AbortSignal.timeout(8000) });
      if (!decoderResponse.ok) {
        return jsonResponse(origin, 502, { error: `NHTSA vPIC returned ${decoderResponse.status}` });
      }

      const decoderData = await decoderResponse.json();
      const decodedRow = Array.isArray(decoderData?.Results) ? decoderData.Results[0] || {} : {};
      const getDecodedValue = (variable: string) => {
        const value = String(decodedRow[variable] || "").trim();
        return value && !["Not Applicable", "Not Available", "0", "N/A"].includes(value) ? value : "";
      };

      return jsonResponse(origin, 200, {
        vin,
        source: "NHTSA vPIC",
        sourceUrl: decoderUrl,
        errorCode: String(decodedRow.ErrorCode || ""),
        errorText: String(decodedRow.ErrorText || ""),
        vehicle: {
          make: getDecodedValue("Make"),
          model: getDecodedValue("Model"),
          modelYear: getDecodedValue("ModelYear"),
          trim: getDecodedValue("Trim"),
          series: getDecodedValue("Series"),
          engineModel: getDecodedValue("EngineModel"),
          displacementL: getDecodedValue("DisplacementL"),
          cylinders: getDecodedValue("EngineCylinders"),
          transmission: getDecodedValue("TransmissionStyle"),
          driveType: getDecodedValue("DriveType"),
          bodyClass: getDecodedValue("BodyClass"),
          fuelType: getDecodedValue("FuelTypePrimary")
        }
      });
    }

    const fields = ["make", "vehicle", "year", "part"] as const;
    const input = Object.fromEntries(fields.map(field => [
      field,
      typeof body[field] === "string" ? body[field].trim().slice(0, 100) : ""
    ])) as Record<(typeof fields)[number], string>;
    if (!input.vehicle || !input.part) {
      return jsonResponse(origin, 400, { error: "Vehicle and part are required" });
    }

    const query = [input.make, input.vehicle, input.year, input.part, "OEM parts catalog"]
      .filter(Boolean).join(" ");
    const makeSlug = normalize(input.make || input.vehicle.split(/\s+/)[0]).replace(/\s+/g, "-");
    const catalogUrls = [
      { source: "Charm.li", url: `https://charm.li/?search=${encodeURIComponent(query)}` },
      { source: "PartSouq", url: `https://partsouq.com/en/search/all?q=${encodeURIComponent(query)}` },
      { source: "7zap", url: `https://7zap.com/en/catalog/cars/${makeSlug}/` },
      { source: "Catcar", url: `https://www.catcar.info/en/?q=${encodeURIComponent(query)}` }
    ];

    const terms = normalize(`${input.vehicle} ${input.year} ${input.part}`).split(/\s+/).filter(term => term.length >= 3);
    const makeTerms = normalize(input.make).split(/\s+/).filter(Boolean);
    const modelTerms = normalize(input.vehicle).split(/\s+/)
      .filter(term => term.length >= 3 && !makeTerms.includes(term));
    const partTerms = normalize(input.part).split(/\s+/)
      .filter(term => term.length >= 4 && !["para", "pieza", "parte"].includes(term));
    const requiredTermGroups = [partTerms, [...modelTerms, ...(input.year ? [input.year] : [])]];
    const hasSpecificSearchTerms = partTerms.length > 0 &&
      (modelTerms.length > 0 || Boolean(input.year));
    const results: Array<{ source: string; title: string; url: string }> = [];
    const statuses: Array<{ source: string; available: boolean; resultCount: number }> = [];
    let nhtsaRef = "";

    const lookups = catalogUrls.map(async catalog => {
      if (!isAllowedUrl(catalog.url)) {
        statuses.push({ source: catalog.source, available: false, resultCount: 0 });
        return;
      }

      try {
        const response = await fetch(catalog.url, {
          headers: { "User-Agent": "YonkePOS OEM catalog lookup/1.0", "Accept": "text/html,application/json" },
          signal: AbortSignal.timeout(8000)
        });
        if (!response.ok || !isAllowedUrl(response.url)) {
          statuses.push({ source: catalog.source, available: false, resultCount: 0 });
          return;
        }

        const contentLength = Number(response.headers.get("Content-Length") || 0);
        if (contentLength > 512_000) throw new Error("Catalog response too large");
        const html = await readLimitedText(response.body, 512_000);
        const matches = hasSpecificSearchTerms
          ? parseLinks(html, response.url, terms, requiredTermGroups)
          : [];
        const sourcedMatches = matches
          .map(item => ({ source: catalog.source, ...item }));
        results.push(...sourcedMatches);
        statuses.push({ source: catalog.source, available: true, resultCount: sourcedMatches.length });
      } catch (error) {
        console.warn(`OEM catalog lookup failed for ${catalog.source}:`, error);
        statuses.push({ source: catalog.source, available: false, resultCount: 0 });
      }
    });

    const nhtsaLookup = async () => {
      if (!input.make || !input.year || !/^(19|20)\d{2}$/.test(input.year)) return;
      try {
        const url = `https://vpic.nhtsa.dot.gov/api/vehicles/GetModelsForMakeYear/make/${encodeURIComponent(input.make)}/modelyear/${encodeURIComponent(input.year)}?format=json`;
        const response = await fetch(url, { signal: AbortSignal.timeout(7000) });
        if (!response.ok) throw new Error(`NHTSA vPIC returned ${response.status}`);
        const data = await response.json();
        const models = Array.isArray(data?.Results) ? data.Results : [];
        const modelTokens = input.vehicle.toLowerCase().split(/\s+/).slice(1);
        const match = models.find((model: { Model_Name?: string; Make_Name?: string }) => {
          const modelName = String(model.Model_Name || "").toLowerCase();
          return modelTokens.some(token => token.length >= 3 && modelName.includes(token));
        });
        if (match) {
          nhtsaRef = `NHTSA vPIC: ${String(match.Make_Name || input.make)} ${String(match.Model_Name)} (${input.year})`;
        }
        statuses.push({ source: "NHTSA vPIC", available: true, resultCount: match ? 1 : 0 });
      } catch (error) {
        console.warn("NHTSA vPIC lookup failed:", error);
        statuses.push({ source: "NHTSA vPIC", available: false, resultCount: 0 });
      }
    };

    await Promise.all([...lookups, nhtsaLookup()]);
    return jsonResponse(origin, 200, {
      query,
      nhtsaRef,
      results: results.filter(result => isAllowedUrl(result.url)),
      searchLinks: catalogUrls.map(({ source, url }) => ({ source, url })),
      sources: statuses
    });
  } catch (error) {
    console.error("OEM catalog search failed:", error);
    return jsonResponse(origin, 500, { error: "OEM catalog search failed" });
  }
});
