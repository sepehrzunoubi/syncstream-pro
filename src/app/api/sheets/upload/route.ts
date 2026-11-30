import { NextRequest, NextResponse } from "next/server";
import { applyAuthCookies, resolveUser, tooLarge, unauthorized } from "@/lib/auth";
import { readCapped } from "@/lib/read-capped";
import { withRoute } from "@/lib/route";
import { rateLimited } from "@/lib/rate-limit";
import { hasRedis } from "@/lib/sync-store";
import { isSheetUploadId, MAX_SHEET_UPLOAD_PARTS, saveSheetUpload, SHEET_UPLOAD_PART_BYTES } from "@/lib/sheets/uploads";
import { MAX_XLSX_BYTES } from "@/lib/sheets/xlsx";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = withRoute(async (req: NextRequest) => {
  const user = await resolveUser(req);
  if (!user) return unauthorized();
  const limited = await rateLimited(req, "sheets.upload", { max: 36, windowMs: 60_000, userId: user.userId });
  if (limited) return limited;
  if (process.env.VERCEL && !hasRedis()) return NextResponse.json({ error: "Upstash Redis is not configured." }, { status: 500 });

  const params = req.nextUrl.searchParams;
  const part = Number(params.get("part") ?? 0);
  const count = Number(params.get("parts") ?? 1);
  const uploadId = params.get("uploadId");
  if (!Number.isInteger(count) || count < 1 || count > MAX_SHEET_UPLOAD_PARTS || !Number.isInteger(part) || part < 0 || part >= count
    || (part === 0 ? uploadId !== null : !isSheetUploadId(uploadId))) {
    return NextResponse.json({ error: "Invalid upload part." }, { status: 400 });
  }
  const maximum = Math.min(SHEET_UPLOAD_PART_BYTES, MAX_XLSX_BYTES - part * SHEET_UPLOAD_PART_BYTES);
  const large = tooLarge(req, maximum);
  if (large) return large;
  const bytes = await readCapped(req.body, maximum);
  if (!bytes) return NextResponse.json({ error: "This upload part is too large.", code: "too_large" }, { status: 413 });
  if (!bytes.length || (part + 1 < count && bytes.length !== SHEET_UPLOAD_PART_BYTES)) {
    return NextResponse.json({ error: "This upload part is incomplete." }, { status: 400 });
  }
  let name: string;
  try { name = decodeURIComponent(req.headers.get("x-workbook-name") ?? "Workbook.xlsx").slice(0, 240); }
  catch { return NextResponse.json({ error: "Invalid workbook filename." }, { status: 400 }); }

  const id = await saveSheetUpload({ userId: user.userId, name, uploadId, part, count, bytes });
  if (!id) return NextResponse.json({ error: "This upload expired. Select the workbook again." }, { status: 404 });
  return applyAuthCookies(NextResponse.json({ uploadId: id }), user);
});
