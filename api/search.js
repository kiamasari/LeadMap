export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const API_KEY = process.env.DGIS_API_KEY;

  if (!API_KEY) {
    return res.status(500).json({ error: "DGIS_API_KEY is missing" });
  }

  const { city, niche, pages = 2, withoutSiteOnly = true } = req.body || {};

  if (!city || !niche) {
    return res.status(400).json({ error: "city and niche are required" });
  }

  const BASE = "https://catalog.api.2gis.com/3.0";

  async function fetchJSON(url) {
    const response = await fetch(url);
    const text = await response.text();
    let json = null;

    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!response.ok) {
      throw new Error(json?.meta?.error || json?.error || `HTTP ${response.status}`);
    }

    if (json?.meta?.code && json.meta.code !== 200) {
      throw new Error(json?.meta?.error || `2GIS API error ${json.meta.code}`);
    }

    return json;
  }

  function getItems(payload) {
    return payload?.result?.items || payload?.items || [];
  }

  function extractWebsite(item) {
    if (typeof item.site === "string" && item.site) return item.site;
    if (typeof item.url === "string" && item.url.startsWith("http")) return item.url;

    if (Array.isArray(item.sites) && item.sites.length) {
      const site = item.sites.find(Boolean);
      if (typeof site === "string") return site;
      if (site?.url) return site.url;
      if (site?.value) return site.value;
    }

    if (Array.isArray(item.contact_groups)) {
      for (const group of item.contact_groups) {
        for (const contact of group.contacts || []) {
          const type = String(contact?.type || "").toLowerCase();
          if (type.includes("site") || type.includes("website")) {
            return contact?.url || contact?.value || "";
          }
        }
      }
    }

    return "";
  }

  function extractPhone(item) {
    if (Array.isArray(item.contact_groups)) {
      for (const group of item.contact_groups) {
        for (const contact of group.contacts || []) {
          const type = String(contact?.type || "").toLowerCase();
          if (type.includes("phone") || type.includes("tel")) {
            return contact?.value || contact?.text || "";
          }
        }
      }
    }

    return item.phone || "";
  }

  function map2GISItem(item) {
    return {
      id: item.id,
      name: item.name || "Без названия",
      category:
        item?.rubrics?.[0]?.name ||
        item?.rubric?.name ||
        item?.subtitle ||
        "Не указано",
      address:
        item.full_address_name ||
        item.address_name ||
        item?.address?.name ||
        "Адрес не найден",
      phone: extractPhone(item),
      website: extractWebsite(item),
      rating: item?.reviews?.general_rating || item?.reviews?.rating || item?.rating || 0,
      reviewCount:
        item?.reviews?.reviews_count ||
        item?.reviews?.count ||
        item?.reviews?.review_count ||
        0,
      source: "2gis",
    };
  }

  async function findCityId(cityName) {
    const url = `${BASE}/items?type=adm_div.city&q=${encodeURIComponent(cityName)}&key=${encodeURIComponent(API_KEY)}`;
    const payload = await fetchJSON(url);
    const items = getItems(payload);
    return items[0]?.id || null;
  }

  try {
    let cityId = null;

    try {
      cityId = await findCityId(city);
    } catch (e) {
      console.warn("City lookup failed:", e.message);
    }

    const collected = [];
    const safePages = Math.min(5, Math.max(1, Number(pages) || 1));

    for (let page = 1; page <= safePages; page++) {
      const params = new URLSearchParams({
        type: "branch",
        sort: "rating",
        page_size: "10",
        page: String(page),
        key: API_KEY,
      });

      if (cityId) {
        params.set("q", niche);
        params.set("city_id", String(cityId));
      } else {
        params.set("q", `${city} ${niche}`);
      }

      if (withoutSiteOnly) {
        params.set("has_site", "false");
      }

      const url = `${BASE}/items?${params.toString()}`;
      const payload = await fetchJSON(url);
      const items = getItems(payload);

      if (!items.length) break;

      collected.push(...items.map(map2GISItem));
    }

    return res.status(200).json({
      leads: collected,
      cityId,
      total: collected.length,
    });
  } catch (error) {
    return res.status(500).json({
      error: error.message || "Unknown search error",
    });
  }
}
