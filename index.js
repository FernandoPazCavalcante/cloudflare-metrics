/**
 * ============================================================
 *  Cloudflare Monthly Metrics Extractor
 *  Métricas: usuários ativos, requisições com sucesso, tempo de resposta
 * ============================================================
 *
 *  CONFIG — preencha as variáveis abaixo antes de executar
 * ============================================================
 */

const CONFIG = {
  CLOUDFLARE_API_TOKEN: "SEU_API_TOKEN_AQUI", // API Token com Zone:Read + Analytics:Read
  ZONE_ID: "SEU_ZONE_ID_AQUI", // Zone ID (dashboard > Overview > sidebar direita)

  // Período: últimos 30 dias (ou ajuste manualmente)
  DATE_FROM: getDateNDaysAgo(30), // ex: "2025-01-01"
  DATE_TO: getTodayDate(), // ex: "2025-01-31"
};

// ============================================================
//  HELPERS DE DATA
// ============================================================

function getDateNDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().split("T")[0];
}

function getTodayDate() {
  return new Date().toISOString().split("T")[0];
}

function formatDate(dateStr) {
  return new Date(dateStr);
}

// ============================================================
//  CLOUDFLARE GRAPHQL CLIENT
// ============================================================

async function queryCloudflare(query) {
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CONFIG.CLOUDFLARE_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query }),
  });

  if (!response.ok) {
    throw new Error(`Error HTTP ${response.status}: ${response.statusText}`);
  }

  const json = await response.json();

  if (json.errors) {
    throw new Error(`Errors GraphQL: ${JSON.stringify(json.errors, null, 2)}`);
  }

  return json.data;
}

// ============================================================
//  QUERIES GRAPHQL
// ============================================================

/**
 * Busca dados diários: requisições totais, requisições com sucesso e visitas únicas
 */
function buildRequestsQuery() {
  return `
    {
      viewer {
        zones(filter: { zoneTag: "${CONFIG.ZONE_ID}" }) {
          httpRequests1dGroups(
            limit: 31
            filter: {
              date_geq: "${CONFIG.DATE_FROM}"
              date_leq: "${CONFIG.DATE_TO}"
            }
            orderBy: [date_ASC]
          ) {
            dimensions {
              date
            }
            sum {
              requests
              pageViews
            }
            uniq {
              uniques
            }
          }
        }
      }
    }
  `;
}

/**
 * Busca dados de tempo de resposta e status HTTP (amostral, mais detalhado)
 */
function buildPerformanceQuery() {
  return `
    {
      viewer {
        zones(filter: { zoneTag: "${CONFIG.ZONE_ID}" }) {
          httpRequestsAdaptiveGroups(
            limit: 10000
            filter: {
              datetime_geq: "${CONFIG.DATE_FROM}T00:00:00Z"
              datetime_leq: "${CONFIG.DATE_TO}T23:59:59Z"
            }
          ) {
            avg {
              edgeTimeToFirstByteMs
              originResponseDurationMs
              sampleInterval
            }
            sum {
              visits
              edgeResponseBytes
            }
            count
          }
        }
      }
    }
  `;
}

/**
 * Busca distribuição de status HTTP para calcular % de sucesso
 */
function buildStatusQuery() {
  return `
    {
      viewer {
        zones(filter: { zoneTag: "${CONFIG.ZONE_ID}" }) {
          httpRequests1dGroups(
            limit: 31
            filter: {
              date_geq: "${CONFIG.DATE_FROM}"
              date_leq: "${CONFIG.DATE_TO}"
            }
            orderBy: [date_ASC]
          ) {
            dimensions {
              date
            }
            sum {
              requests
              threats
              cachedRequests
            }
            uniq {
              uniques
            }
          }
        }
      }
    }
  `;
}

// ============================================================
//  PROCESSAMENTO DAS MÉTRICAS
// ============================================================

function processRequestsData(data) {
  const groups = data?.viewer?.zones?.[0]?.httpRequests1dGroups ?? [];

  if (groups.length === 0) {
    return null;
  }

  const daily = groups.map((g) => ({
    date: g.dimensions.date,
    requests: g.sum.requests,
    pageViews: g.sum.pageViews,
    uniques: g.uniq?.uniques ?? 0,
  }));

  const totalDays = daily.length;
  const totalRequests = daily.reduce((acc, d) => acc + d.requests, 0);
  const totalPageViews = daily.reduce((acc, d) => acc + d.pageViews, 0);
  const totalUniques = daily.reduce((acc, d) => acc + d.uniques, 0);

  return {
    daily,
    totalDays,
    totalRequests,
    totalPageViews,
    totalUniques,
    avgDailyRequests: Math.round(totalRequests / totalDays),
    avgDailyPageViews: Math.round(totalPageViews / totalDays),
    avgDailyUniques: Math.round(totalUniques / totalDays),
  };
}

function processStatusData(data) {
  const groups = data?.viewer?.zones?.[0]?.httpRequests1dGroups ?? [];

  if (groups.length === 0) return null;

  const totalRequests = groups.reduce((acc, g) => acc + g.sum.requests, 0);
  const totalThreats = groups.reduce((acc, g) => acc + g.sum.threats, 0);
  const totalCached = groups.reduce((acc, g) => acc + g.sum.cachedRequests, 0);
  const totalUniques = groups.reduce(
    (acc, g) => acc + (g.uniq?.uniques ?? 0),
    0,
  );
  const totalDays = groups.length;

  // Cloudflare não separa 2xx/3xx diretamente no 1dGroups,
  // mas "threats" são as requisições bloqueadas/suspeitas.
  // Estimativa de sucesso = total - threats
  const successfulRequests = totalRequests - totalThreats;
  const successRate =
    totalRequests > 0
      ? ((successfulRequests / totalRequests) * 100).toFixed(2)
      : 0;

  return {
    totalRequests,
    totalThreats,
    totalCached,
    totalUniques,
    successfulRequests,
    successRate,
    avgDailyUniques: Math.round(totalUniques / totalDays),
  };
}

function processPerformanceData(data) {
  const groups = data?.viewer?.zones?.[0]?.httpRequestsAdaptiveGroups ?? [];

  if (groups.length === 0) return null;

  // Pode retornar múltiplos grupos; calculamos média ponderada
  let totalRequests = 0;
  let sumTtfb = 0;
  let sumOrigin = 0;
  let totalVisits = 0;

  for (const g of groups) {
    const weight = g.count ?? 1;
    totalRequests += weight;
    sumTtfb += (g.avg?.edgeTimeToFirstByteMs ?? 0) * weight;
    sumOrigin += (g.avg?.originResponseDurationMs ?? 0) * weight;
    totalVisits += g.sum?.visits ?? 0;
  }

  const avgTtfbMs = totalRequests > 0 ? Math.round(sumTtfb / totalRequests) : 0;
  const avgOriginMs =
    totalRequests > 0 ? Math.round(sumOrigin / totalRequests) : 0;

  return {
    avgEdgeTtfbMs: avgTtfbMs,
    avgOriginResponseMs: avgOriginMs,
    avgEdgeTtfbSec: (avgTtfbMs / 1000).toFixed(3),
    avgOriginResponseSec: (avgOriginMs / 1000).toFixed(3),
    totalVisits: Number.isNaN(totalVisits) ? 0 : totalVisits,
  };
}

// ============================================================
//  FORMATAÇÃO DO RELATÓRIO
// ============================================================

function printReport(requests, status, performance) {
  const separator = "=".repeat(60);
  const line = "-".repeat(60);

  console.log(`\n${separator}`);
  console.log("  📊  RELATÓRIO DE MÉTRICAS — CLOUDFLARE");
  console.log(
    `  Período: ${formatDate(CONFIG.DATE_FROM)} → ${formatDate(CONFIG.DATE_TO)}`,
  );
  console.log(separator);

  // ── Usuários Ativos ─────────────────────────────────────
  console.log("\n👥  USUÁRIOS ATIVOS");
  console.log(line);
  if (requests) {
    console.log(
      `  Total de visitantes únicos no período : ${requests.totalUniques.toLocaleString("pt-BR")}`,
    );
    console.log(
      `  Média diária de visitantes únicos     : ${requests.avgDailyUniques.toLocaleString("pt-BR")}`,
    );
    console.log(
      `  Total de pageviews                    : ${requests.totalPageViews.toLocaleString("pt-BR")}`,
    );
    console.log(
      `  Média diária de pageviews             : ${requests.avgDailyPageViews.toLocaleString("pt-BR")}`,
    );
  }
  if (performance?.totalVisits) {
    console.log(
      `  Total de visitas (sessões)            : ${performance.totalVisits.toLocaleString("pt-BR")}`,
    );
  }

  // ── Requisições HTTP com Sucesso ─────────────────────────
  console.log("\n✅  REQUISIÇÕES HTTP");
  console.log(line);
  if (requests && status) {
    console.log(
      `  Total de requisições no período       : ${requests.totalRequests.toLocaleString("pt-BR")}`,
    );
    console.log(
      `  Média diária de requisições           : ${requests.avgDailyRequests.toLocaleString("pt-BR")}`,
    );
    console.log(
      `  Requisições bem-sucedidas (est.)      : ${status.successfulRequests.toLocaleString("pt-BR")}`,
    );
    console.log(
      `  Taxa de sucesso (est.)                : ${status.successRate}%`,
    );
    console.log(
      `  Requisições em cache                  : ${status.totalCached.toLocaleString("pt-BR")}`,
    );
    console.log(
      `  Ameaças/bloqueios                     : ${status.totalThreats.toLocaleString("pt-BR")}`,
    );
  }

  // ── Tempo de Resposta ────────────────────────────────────
  console.log("\n⏱️   TEMPO DE RESPOSTA (médias do período)");
  console.log(line);
  if (performance) {
    console.log(
      `  Edge TTFB médio (borda → cliente)     : ${performance.avgEdgeTtfbMs} ms  (${performance.avgEdgeTtfbSec}s)`,
    );
    console.log(
      `  Origin response médio (origem → borda): ${performance.avgOriginResponseMs} ms  (${performance.avgOriginResponseSec}s)`,
    );
  } else {
    console.log("  ⚠️  Dados de tempo de resposta indisponíveis.");
    console.log(
      "      (Verifique se httpRequestsAdaptiveGroups está habilitado no seu plano)",
    );
  }

  // ── Dados diários ────────────────────────────────────────
  if (requests?.daily?.length > 0) {
    console.log("\n📅  DETALHAMENTO DIÁRIO");
    console.log(line);
    console.log(
      "  Data           | Requisições  | Visitantes únicos | Pageviews",
    );
    console.log("  " + "-".repeat(60));
    for (const d of requests.daily) {
      console.log(
        `  ${d.date} | ${String(d.requests).padStart(12)} | ${String(d.uniques).padStart(17)} | ${d.pageViews}`,
      );
    }
  }

  console.log(`\n${separator}\n`);
}

// ============================================================
//  EXPORTAR RESULTADO COMO JSON (opcional)
// ============================================================

function exportJSON(requests, status, performance) {
  const report = {
    period: {
      from: CONFIG.DATE_FROM,
      to: CONFIG.DATE_TO,
    },
    activeUsers: {
      totalUniqueVisitors: requests?.totalUniques,
      avgDailyUniqueVisitors: requests?.avgDailyUniques,
      totalSessions: performance?.totalVisits,
      totalPageViews: requests?.totalPageViews,
      avgDailyPageViews: requests?.avgDailyPageViews,
    },
    httpRequests: {
      total: requests?.totalRequests,
      avgDaily: requests?.avgDailyRequests,
      successful: status?.successfulRequests,
      successRatePercent: Number(status?.successRate),
      cached: status?.totalCached,
      threats: status?.totalThreats,
    },
    responseTime: {
      avgEdgeTtfbMs: performance?.avgEdgeTtfbMs,
      avgOriginResponseMs: performance?.avgOriginResponseMs,
    },
    dailyBreakdown: requests?.daily ?? [],
  };

  return JSON.stringify(report, null, 2);
}

// ============================================================
//  MAIN
// ============================================================

async function main() {
  // Validação básica de config
  if (
    CONFIG.CLOUDFLARE_API_TOKEN === "SEU_API_TOKEN_AQUI" ||
    CONFIG.ZONE_ID === "SEU_ZONE_ID_AQUI"
  ) {
    console.error(
      "\n❌  Configure CLOUDFLARE_API_TOKEN e ZONE_ID no início do script antes de executar.\n",
    );
    process.exit(1);
  }

  console.log(
    `\n🔍  Buscando métricas de ${CONFIG.DATE_FROM} até ${CONFIG.DATE_TO}...`,
  );

  try {
    // Executa as 3 queries em paralelo para maior velocidade
    const [reqData, statusData, perfData] = await Promise.all([
      queryCloudflare(buildRequestsQuery()),
      queryCloudflare(buildStatusQuery()),
      queryCloudflare(buildPerformanceQuery()),
    ]);

    const requests = processRequestsData(reqData);
    const status = processStatusData(statusData);
    const performance = processPerformanceData(perfData);

    if (!requests && !status) {
      console.warn(
        "\n⚠️  Nenhum dado retornado. Verifique o Zone ID, as data e as permissões do token.\n",
      );
      return;
    }

    // Exibe relatório formatado no terminal
    printReport(requests, status, performance);

    // Exibe também o JSON estruturado (útil para integrar com outras ferramentas)
    console.log("📄  JSON exportado:\n");
    console.log(exportJSON(requests, status, performance));
  } catch (err) {
    console.error("\n❌  Error ao buscar métricas:", err.message, "\n");
    process.exit(1);
  }
}

main();
