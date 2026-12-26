import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const CHROME_CANDIDATES = [
  process.env.TRIMTO_CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].filter((p): p is string => Boolean(p));

export function findChromeExecutable(): string | null {
  for (const p of CHROME_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return null;
}

export interface PdfExportResult {
  readonly ok: boolean;
  readonly outPath: string;
  readonly format: "pdf" | "html";
  readonly fallbackReason?: string;
}

export function exportHtmlToPdf(html: string, pdfPath: string): PdfExportResult {
  const absPdf = resolve(pdfPath);
  mkdirSync(dirname(absPdf), { recursive: true });

  const chrome = findChromeExecutable();
  if (!chrome) {
    const htmlPath = absPdf.replace(/\.pdf$/i, ".html");
    writeFileSync(htmlPath, html, "utf8");
    return {
      ok: true,
      outPath: htmlPath,
      format: "html",
      fallbackReason: "Chrome/Chromium binary not found; wrote self-contained HTML instead.",
    };
  }

  const tmpHtml = join(tmpdir(), `trimto-render-${process.pid}-${Date.now()}.html`);
  writeFileSync(tmpHtml, html, "utf8");
  try {
    execFileSync(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-pdf-header-footer",
        "--print-to-pdf-no-header",
        `--print-to-pdf=${absPdf}`,
        pathToFileURL(tmpHtml).href,
      ],
      { timeout: 30_000, stdio: "ignore" },
    );
    if (existsSync(absPdf)) {
      return { ok: true, outPath: absPdf, format: "pdf" };
    }
    throw new Error("Chrome exited without producing PDF file");
  } catch (err) {
    const htmlPath = absPdf.replace(/\.pdf$/i, ".html");
    writeFileSync(htmlPath, html, "utf8");
    return {
      ok: true,
      outPath: htmlPath,
      format: "html",
      fallbackReason: `PDF render failed (${err instanceof Error ? err.message : String(err)}); wrote HTML fallback.`,
    };
  } finally {
    try {
      unlinkSync(tmpHtml);
    } catch {
      // ignore temp cleanup failure
    }
  }
}
