import { BRAND, IS_HUB, LANGUAGE, siteUrl } from "@/config";
import { translator } from "@/i18n";
import { regionSlug } from "@/domain/scout";
import { getSite } from "@/server/emergency";

/** GET /llms.txt — el índice para asistentes de IA: qué es esto y qué página contesta qué. */
export async function GET() {
  if (IS_HUB) return new Response(null, { status: 404 });
  const t = translator(LANGUAGE.default);
  const { country } = await getSite();
  const base = siteUrl();
  const text = [
    `# ${BRAND.name}`,
    "",
    `> ${t("situation.metaDesc", { country: country.name })}`,
    "",
    `- [${t("situation.title", { country: country.name })}](${base}/situacion)`,
    `- [API](${base}/docs/api)`,
    "",
    `## ${t("situation.whereTitle", { country: country.name })}`,
    "",
    ...country.regions.map((r) => `- [${t("situation.regionMeta", { region: r.name })}](${base}/situacion/${regionSlug(r.code)})`),
    "",
  ].join("\n");
  return new Response(text, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, s-maxage=3600" },
  });
}
