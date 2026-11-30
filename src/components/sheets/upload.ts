const PART_BYTES = 4_000_000;

export async function uploadWorkbook(file: File): Promise<string> {
  const parts = Math.ceil(file.size / PART_BYTES);
  let uploadId = "";
  for (let part = 0; part < parts; part++) {
    const query = new URLSearchParams();
    if (parts > 1) {
      query.set("part", String(part));
      query.set("parts", String(parts));
      if (part) query.set("uploadId", uploadId);
    }
    const reply = await fetch(`/api/sheets/upload${query.size ? `?${query}` : ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Workbook-Name": encodeURIComponent(file.name) },
      body: file.slice(part * PART_BYTES, (part + 1) * PART_BYTES),
    });
    const data = (await reply.json().catch(() => null)) as { uploadId?: string; error?: string } | null;
    if (reply.status === 401) throw new Error("Your Google sign-in expired. Reconnect your account, then start again.");
    if (!reply.ok || typeof data?.uploadId !== "string") throw new Error(data?.error ?? "Couldn't upload the workbook. Try again.");
    uploadId = data.uploadId;
  }
  return uploadId;
}
