import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  CATEGORIES,
  DOWNLOADS_DIR,
  INVOICE_NAME_RE,
  LOG_FILE,
  TRASH_DIR,
  type Category,
} from "./config.ts";

export type MoveOptions = {
  dryRun: boolean;
};

function stamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export async function log(msg: string, dryRun: boolean): Promise<void> {
  const line = `[${stamp()}] ${dryRun ? "[DRY-RUN] " : ""}${msg}\n`;
  process.stdout.write(line);
  await appendFile(LOG_FILE, line);
}

export async function ensureCategoryFolders(): Promise<void> {
  for (const folder of CATEGORIES) {
    await mkdir(join(DOWNLOADS_DIR, folder), { recursive: true });
  }
}

/** Validate invoice name; salvage to kebab+date-ish or return null if unusable. */
export function validateInvoiceName(name: string): string | null {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const candidate = INVOICE_NAME_RE.test(cleaned)
    ? cleaned
    : (() => {
        const salvage = cleaned
          .replace(/_+/g, "-")
          .replace(/-+/g, "-")
          .replace(/^-|-$/g, "");
        return INVOICE_NAME_RE.test(salvage) ? salvage : null;
      })();
  if (!candidate) return null;
  // Reject nonsense years (model invention sentinel)
  if (candidate.endsWith("-00")) return null;
  return candidate;
}

export function getUniquePath(dir: string, base: string, ext: string): string {
  const withExt = ext ? `${base}.${ext}` : base;
  let target = join(dir, withExt);
  if (!existsSync(target)) return target;

  // Title Case names ("Some Report") get " 2"; kebab names get "-2".
  const sep = base.includes(" ") ? " " : "-";
  let counter = 2;
  while (true) {
    const candidate = ext
      ? join(dir, `${base}${sep}${counter}.${ext}`)
      : join(dir, `${base}${sep}${counter}`);
    if (!existsSync(candidate)) return candidate;
    counter++;
  }
}

export async function contentHash(filepath: string): Promise<string> {
  const buf = await Bun.file(filepath).arrayBuffer();
  return createHash("sha256").update(new Uint8Array(buf)).digest("hex");
}

type FileEntry = { path: string; hash: string; mtimeMs: number };

/** Content-hash dedupe among top-level candidates; trash older dupes (keep newest). */
export async function dedupeByHash(
  files: string[],
  opts: MoveOptions,
): Promise<string[]> {
  const entries: FileEntry[] = [];
  for (const path of files) {
    try {
      const [hash, st] = await Promise.all([contentHash(path), stat(path)]);
      entries.push({ path, hash, mtimeMs: st.mtimeMs });
    } catch {
      /* skip unreadable */
    }
  }

  const byHash = new Map<string, FileEntry[]>();
  for (const e of entries) {
    const list = byHash.get(e.hash) ?? [];
    list.push(e);
    byHash.set(e.hash, list);
  }

  const survivors = new Set<string>();
  for (const group of byHash.values()) {
    group.sort((a, b) => b.mtimeMs - a.mtimeMs);
    survivors.add(group[0]!.path);
    for (const dupe of group.slice(1)) {
      await log(`Would trash dupe: ${basename(dupe.path)}`, opts.dryRun);
      if (!opts.dryRun) {
        const dest = join(TRASH_DIR, basename(dupe.path));
        const unique = existsSync(dest)
          ? join(TRASH_DIR, `${Date.now()}-${basename(dupe.path)}`)
          : dest;
        await rename(dupe.path, unique);
        await log(`Trashed dupe: ${basename(dupe.path)}`, false);
      }
    }
  }

  return files.filter((f) => survivors.has(f) && existsSync(f));
}

export async function moveClassified(
  filepath: string,
  category: Category,
  name: string,
  opts: MoveOptions,
): Promise<string | null> {
  const ext = extname(filepath).slice(1).toLowerCase();
  let finalName = name;

  if (category === "Invoices") {
    const valid = validateInvoiceName(name);
    if (!valid) {
      await log(
        `Invoice name invalid (${name}); leaving ${basename(filepath)} alone`,
        opts.dryRun,
      );
      return null;
    }
    finalName = valid;
  }

  const destDir = join(DOWNLOADS_DIR, category);
  if (!opts.dryRun) {
    await mkdir(destDir, { recursive: true });
  }

  const target = getUniquePath(destDir, finalName, ext);
  const rel = `${category}/${basename(target)}`;

  if (opts.dryRun) {
    await log(`Would move: ${basename(filepath)} -> ${rel}`, true);
    return target;
  }

  await rename(filepath, target);
  await log(`Moved: ${basename(filepath)} -> ${rel}`, false);
  return target;
}

const MONTHS = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"] as const;
const MONTH_WORD =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DATE_LABEL =
  /(issue date|date of issue|invoice date|receipt date|payment date|date paid|paid on|billing date|statement date|^\s*date\b)/i;

/** Days (as 2-digit strings) in `line` for the given month index + 2-digit year, month-word formats only. */
function daysInLine(line: string, mon: number, yy: string): string[] {
  const out: string[] = [];
  const yearRe = `(?:20)?${yy}`;
  const mdy = new RegExp(`\\b${MONTH_WORD}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+${yearRe}\\b`, "gi");
  const dmy = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_WORD}\\.?,?\\s+${yearRe}\\b`, "gi");
  for (const m of line.matchAll(mdy)) {
    if (MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase() as never) === mon) out.push(m[2]!);
  }
  for (const m of line.matchAll(dmy)) {
    if (MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase() as never) === mon) out.push(m[1]!);
  }
  return out
    .map((d) => Number(d))
    .filter((d) => d >= 1 && d <= 31)
    .map((d) => String(d).padStart(2, "0"));
}

/**
 * Model sometimes returns vendor-mon-yy (no day). Fill the day from the
 * extracted text: a labeled issue/receipt/payment date first, else a single
 * unambiguous day for that month/year. Returns null when it can't be sure.
 */
export function fillMissingInvoiceDay(name: string, text: string): string | null {
  // Already vendor-dd-mon-yy (e.g. twilio-01-nov-26): don't treat "-01" as part of the vendor.
  if (validateInvoiceName(name)) return null;
  const m = name
    .toLowerCase()
    .match(/^([a-z0-9]+(?:-[a-z0-9]+)*)-(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)-([0-9]{2})$/);
  if (!m || !text) return null;
  const [, vendor, monStr, yy] = m;
  const mon = MONTHS.indexOf(monStr as never);
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (!DATE_LABEL.test(line)) continue;
    const days = daysInLine(line, mon, yy!);
    if (days.length) return `${vendor}-${days[0]}-${monStr}-${yy}`;
  }
  const all = new Set(lines.flatMap((l) => daysInLine(l, mon, yy!)));
  if (all.size === 1) return `${vendor}-${[...all][0]}-${monStr}-${yy}`;
  return null;
}
