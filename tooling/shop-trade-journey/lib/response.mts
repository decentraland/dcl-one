/** A rejected reply may still be streaming. Do not copy its contents into the report. */
export async function readJson(response: Response, what: string) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(what + " (HTTP " + response.status + ")");
  }
  return response.json();
}
