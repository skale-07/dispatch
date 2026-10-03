/**
 * The name an uploaded PDF is stored under.
 *
 * A person's file name goes on the document's row as they wrote it, and
 * that is what they see. It cannot also be the storage key: storage
 * refuses a key with a letter outside plain ASCII ("Invalid key" — an
 * accent or a long dash in a file name stopped the upload outright), and
 * a "#" never reaches it at all, because everything after it is read as
 * the address's fragment and the key is silently cut short. Found by the
 * synthetic onboarding run, 2026-10-03.
 *
 * So the key is a plain rendering of the name: accents dropped, anything
 * else outside letters, digits, dot, dash and underscore replaced, and
 * always ".pdf" (uploads are checked to be PDFs before this is called).
 */
export function storageObjectName(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  const plain = stem
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 80);
  return `${plain || "document"}.pdf`;
}
