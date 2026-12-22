import "server-only";
import Anthropic from "@anthropic-ai/sdk";

/** El Claude más barato: leer y extraer no necesita más. */
export const MODEL = "claude-haiku-5-5";

/** `null` sin clave: el boletín sale igual, con los titulares agrupados por medio. */
export function claude(): Anthropic | null {
  return process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
}

/** Una pregunta al modelo, o null si no hay clave. Con `schema` contesta JSON. Lanza si falla. */
export async function askModel(
  prompt: string,
  schema?: Record<string, unknown>,
): Promise<{ text: string; model: string } | null> {
  const client = claude();
  if (!client) return null;

  const res = await client.messages.create(
    {
      model: MODEL,
      max_tokens: 8_000,
      output_config: { effort: "low", ...(schema ? { format: { type: "json_schema", schema } } : {}) },
      messages: [{ role: "user", content: prompt }],
    },
    // Reintentos incluidos: cabe con las fuentes y la búsqueda en los 60 s de la función.
    { signal: AbortSignal.timeout(30_000) },
  );
  const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim();
  // Cortada a medias o rechazada no se publica.
  if (res.stop_reason !== "end_turn" || !text) throw new Error(`respuesta inservible: ${res.stop_reason}`);
  return { text, model: res.model };
}
