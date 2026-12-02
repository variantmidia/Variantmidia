import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { collectSalesDaily } from "./_sale-dates";
let adsCache: { expires: number; data: Record<string, unknown> } | undefined;

const SHEETS_SPREADSHEET_ID = process.env.GOOGLE_SHEETS_SPREADSHEET_ID || "1jw5y9dUV-XUUJEj249p3KBl1rYla2ylGxWqJ4pAfCfA";
const RASTREIO_TAB = process.env.GOOGLE_SHEETS_RASTREIO_TAB || "Planilha de Rastreio NÂO ALTERAR";
const CRM_TAB = process.env.GOOGLE_SHEETS_CRM_TAB || "CRM RENATO PRETEL";

type SheetRow = string[];
type CrmDailyRow = {
  date: string;
  totalLeads: number;
  effectiveOnly: number;
  qualified: number;
  effectiveTotal: number;
  converted: number;
  meetingsScheduled: number;
  meetingsHeld: number;
};

const getSheetsAccessToken = async () => {
  if (process.env.GOOGLE_SHEETS_ACCESS_TOKEN) return process.env.GOOGLE_SHEETS_ACCESS_TOKEN;

  const clientId = process.env.GOOGLE_SHEETS_CLIENT_ID || process.env.GOOGLE_ADS_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_SHEETS_CLIENT_SECRET || process.env.GOOGLE_ADS_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_SHEETS_REFRESH_TOKEN || process.env.GOOGLE_ADS_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) return null;

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
  });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    cache: "no-store",
  });
  if (!response.ok) { const error = await response.json(); throw new Error(`OAuth: ${error.error || response.status}`); }
  const json = (await response.json()) as { access_token?: string };
  return json.access_token || null;
};

const readSheetValues = async (accessToken: string, tab: string, range: string) => {
  const quotedTab = `'${tab.replace(/'/g, "''")}'!${range}`;
  const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${SHEETS_SPREADSHEET_ID}/values/${encodeURIComponent(quotedTab)}`);
  url.searchParams.set("valueRenderOption", "FORMATTED_VALUE");
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Sheets API failed: ${response.status}`);
  const json = (await response.json()) as { values?: SheetRow[] };
  return json.values || [];
};

const dateFromBR = (value: string) => {
  const match = String(value || "").match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
};

const syncCrmFromSheets = async () => {
  const accessToken = await getSheetsAccessToken();
  if (!accessToken) throw new Error("Credenciais do CRM ausentes");

  const metadata = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEETS_SPREADSHEET_ID}?fields=sheets(properties(title,sheetId))`, { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" });
  if (!metadata.ok) throw new Error(`Sheets metadata: ${metadata.status}`);
  const tabs = (await metadata.json()).sheets as { properties: { title: string; sheetId: number } }[];
  const trackingTab = tabs.find(t => t.properties.sheetId === 1253000786)?.properties.title || tabs.find(t => t.properties.title === RASTREIO_TAB)?.properties.title;
  if (!trackingTab) throw new Error("Aba de rastreio nao encontrada");

  const [trackingTable, crmTable] = await Promise.all([
    readSheetValues(accessToken, trackingTab, "A1:AZ"),
    readSheetValues(accessToken, CRM_TAB, "A1:AZ"),
  ]);
  const rastreioRows = trackingTable.slice(1), crmRows = crmTable.slice(1);
  const daily = new Map<string, CrmDailyRow>();
  const getRow = (date: string) => daily.get(date) || {
    date,
    totalLeads: 0,
    effectiveOnly: 0,
    qualified: 0,
    effectiveTotal: 0,
    converted: 0,
    meetingsScheduled: 0,
    meetingsHeld: 0,
  };

  const seen = new Set<string>();
  for (const row of rastreioRows) {
    const date = dateFromBR(row[0]);
    if (!date) continue;
    const identity = `${date}:${row[4] || row[0]}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const effective = String(row[14] || "").trim().toUpperCase() === "TRUE";
    const qualified = String(row[15] || "").trim().toUpperCase() === "TRUE"
      || String(row[12] || "").trim().toLowerCase() === "leads qualificados";
    const converted = String(row[16] || "").trim().toUpperCase() === "TRUE";
    const current = getRow(date);
    current.totalLeads += 1;
    if (effective || qualified || converted) current.effectiveTotal += 1;
    if (qualified) current.qualified += 1;
    if (effective && !qualified) current.effectiveOnly += 1;
    if (converted) current.converted += 1;
    daily.set(date, current);
  }

  // The CRM tab can receive a classification before the rastreio row is marked.
  // Use it only for dates that have no classified rastreio data, preventing duplicates.
  for (const row of crmRows) {
    const date = dateFromBR(row[0]);
    const effective = Number(String(row[1] || "").replace(",", ".")) || 0;
    const qualified = Number(String(row[2] || "").replace(",", ".")) || 0;
    if (!date) continue;
    const scheduled = Number(row[3]) || 0;
    const held = Number(row[4]) || 0;
    const tracked = daily.get(date);
    if (!tracked && !effective && !qualified && !scheduled && !held) continue;
    const current = tracked || getRow(date);
    if (!tracked) {
      current.totalLeads = Math.max(effective, qualified);
      current.effectiveOnly = Math.max(0, effective - qualified);
      current.qualified = qualified;
      current.effectiveTotal = Math.max(effective, qualified);
      current.converted = Number(String(row[5] || "").replace(",", ".")) || 0;
    }
    current.meetingsScheduled += scheduled;
    current.meetingsHeld += held;
    daily.set(date, current);
  }

  const dailyRows = [...daily.values()].sort((a, b) => a.date.localeCompare(b.date));
  return {
    source: "Planilha de Rastreio + CRM Renato Pretel (ao vivo)",
    totalLeads: dailyRows.reduce((sum, row) => sum + row.totalLeads, 0),
    effectiveLeads: dailyRows.reduce((sum, row) => sum + row.effectiveTotal, 0),
    effectiveOnlyLeads: dailyRows.reduce((sum, row) => sum + row.effectiveOnly, 0),
    qualifiedLeads: dailyRows.reduce((sum, row) => sum + row.qualified, 0),
    sales: dailyRows.reduce((sum, row) => sum + row.converted, 0),
    daily: dailyRows,
    salesDaily: collectSalesDaily(trackingTable, crmTable),
  };
};

export async function loadReport() {
  const json = await readFile(join(process.cwd(), "app", "dashboard", "renato-pretel", "data", "report.json"), "utf8");
  const report = JSON.parse(json) as Record<string, unknown>;
  report.salesConfirmation = JSON.parse(await readFile(join(process.cwd(), "app", "dashboard", "renato-pretel", "data", "sales-confirmation.json"), "utf8"));
  const sync: Record<string, unknown> = {};
  await Promise.all([(async () => { try {
    const liveCrm = await syncCrmFromSheets();
    if (liveCrm) {
      report.crm = { ...(report.crm as Record<string, unknown>), ...liveCrm };
      sync.crm = { status: "live", checkedAt: new Date().toISOString() };
      report.updatedAt = new Intl.DateTimeFormat("pt-BR", {
        dateStyle: "short",
        timeStyle: "short",
        timeZone: "America/Sao_Paulo",
      }).format(new Date());
    }
  } catch (error) {
    sync.crm = { status: "error", message: error instanceof Error ? error.message : "Falha no CRM" };
  }
  })(), (async () => { try { Object.assign(report, await syncAds()); sync.ads = { status: "live", checkedAt: new Date().toISOString() }; }
  catch (error) { sync.ads = { status: "error", message: error instanceof Error ? error.message : "Falha no Google Ads" }; }
  })()]);
  report.sync = sync;
  report.dataEnd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
  const end = new Date(`${report.dataEnd}T12:00:00Z`);
  end.setUTCDate(end.getUTCDate() - 13);
  report.defaultRange = { start: end.toISOString().slice(0, 10), end: report.dataEnd };
  const confirmation = report.salesConfirmation as { cycle: { start: string; end: string } };
  if (String(report.dataEnd) >= confirmation.cycle.start && String(report.dataEnd) <= confirmation.cycle.end) {
    report.defaultRange = { start: confirmation.cycle.start, end: report.dataEnd };
  }

  return report;
}

async function syncAds() {
  if (adsCache && adsCache.expires > Date.now()) return adsCache.data;
  const clean = (value?: string) => (value || "").trim();
  const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: clean(process.env.GOOGLE_ADS_CLIENT_ID), client_secret: clean(process.env.GOOGLE_ADS_CLIENT_SECRET), refresh_token: clean(process.env.GOOGLE_ADS_REFRESH_TOKEN), grant_type: "refresh_token" }), cache: "no-store" });
  const auth = await response.json();
  if (!response.ok) throw new Error(`Ads OAuth: ${auth.error || response.status}`);
  const headers: Record<string, string> = { Authorization: `Bearer ${auth.access_token}`, "developer-token": clean(process.env.GOOGLE_ADS_DEVELOPER_TOKEN), "Content-Type": "application/json" };
  if (process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) headers["login-customer-id"] = clean(process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID).replace(/-/g, "");
  const customer = clean(process.env.GOOGLE_ADS_CUSTOMER_ID || "2957414935").replace(/-/g, "");
  const configuredVersion = Number(clean(process.env.GOOGLE_ADS_API_VERSION).replace(/^v/, "")) || 26;
  const version = `v${Math.max(26, configuredVersion)}`;
  const search = async (gaql: string) => {
    const res = await fetch(`https://googleads.googleapis.com/${version}/customers/${customer}/googleAds:searchStream`, { method: "POST", headers, body: JSON.stringify({ query: gaql }), cache: "no-store" });
    if (!res.ok) { const detail = await res.json(); const error = detail.error || detail[0]?.error; const reason = error?.details?.[0]?.errors?.[0]; throw new Error(`Google Ads: ${reason?.message || error?.message || res.status}`); }
    const chunks = await res.json();
    return chunks.flatMap((chunk: { results?: Record<string, any>[] }) => chunk.results || []);
  };
  const query = (resource: string, dimension = "") => search(`SELECT segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions${dimension ? `, ${dimension}` : ""} FROM ${resource} WHERE segments.date >= '2026-07-13' AND segments.date <= '${new Date().toISOString().slice(0,10)}' ORDER BY segments.date`);
  const map = (r: Record<string, any>) => ({ date: r.segments.date, label: r.segments.date.slice(5).split("-").reverse().join("/"), impressions: Number(r.metrics.impressions || 0), clicks: Number(r.metrics.clicks || 0), spend: Number(r.metrics.costMicros || 0) / 1e6, conversions: Number(r.metrics.conversions || 0) });
  const [dailyRows, genderRows, ageRows] = await Promise.all([query("customer"), query("gender_view", "ad_group_criterion.gender.type"), query("age_range_view", "ad_group_criterion.age_range.type")]);
  const daily = dailyRows.map(map);
  const genderDaily = genderRows.map((r: Record<string, any>) => ({ ...map(r), key: r.adGroupCriterion.gender.type }));
  const ageDaily = ageRows.map((r: Record<string, any>) => ({ ...map(r), key: r.adGroupCriterion.ageRange.type }));
  let pageViews: Record<string, unknown>;
  try {
    const actions = (await search("SELECT conversion_action.resource_name, conversion_action.name, conversion_action.category, conversion_action.counting_type, conversion_action.primary_for_goal FROM conversion_action WHERE conversion_action.status = 'ENABLED'"))
      .map((r: Record<string, any>) => r.conversionAction)
      .filter((a: Record<string, any>) => a.category === "PAGE_VIEW" || /page[ _-]?view|visualiza.*p[aá]gina/i.test(a.name));
    if (actions.length === 1) {
      const action = actions[0];
      const rows = await search(`SELECT segments.date, segments.conversion_action, metrics.all_conversions FROM customer WHERE segments.conversion_action = '${action.resourceName}' AND segments.date >= '2026-07-13' AND segments.date <= '${new Date().toISOString().slice(0,10)}' ORDER BY segments.date`);
      pageViews = { status: "live", actionName: action.name, countingType: action.countingType, primary: action.primaryForGoal, source: "Google Ads / Todas as conversoes / data do clique", daily: rows.map((r: Record<string, any>) => ({ date: r.segments.date, events: Number(r.metrics.allConversions || 0) })) };
    } else pageViews = { status: "unavailable", message: actions.length ? "Mais de uma acao de Page View: selecionar a fonte para evitar duplicidade." : "Nenhuma acao de Page View ativa encontrada.", actions: actions.map((a: Record<string, any>) => a.name), daily: [] };
  } catch (error) { pageViews = { status: "unavailable", message: error instanceof Error ? error.message : "Consulta de Page View indisponivel; demais metricas preservadas.", daily: [] }; }
  const data = { daily, genderDaily, ageDaily, pageViews, adsUpdatedAt: new Date().toISOString() };
  adsCache = { expires: Date.now() + 60000, data };
  return data;
}
