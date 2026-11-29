import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const nonTextControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
export const invalidGb18030 = () => new Error("Text attachments must be valid UTF-8 or GB18030 (GBK) without NUL bytes. Save the file as UTF-8 and upload again.");

/** Convert a legacy Windows text file while retaining its original bytes for download. */
export async function writeGb18030AsUtf8(source: string, target: FileHandle, quota: number, signal?: AbortSignal) {
  const decoder = new TextDecoder("gb18030", {fatal: true});
  const input = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes = 0;
  const write = async (chunk?: Buffer) => {
    signal?.throwIfAborted();
    let text: string;
    try { text = decoder.decode(chunk, {stream: chunk !== undefined}); }
    catch { throw invalidGb18030(); }
    if (nonTextControls.test(text)) throw invalidGb18030();
    if (!text) return;
    bytes += Buffer.byteLength(text);
    if (bytes > quota) throw new Error("File size or session quota exceeded.");
    await target.writeFile(text, "utf8");
  };
  try {
    const prefix = Buffer.alloc(3);
    await input.read(prefix, 0, prefix.length, 0);
    if (prefix.equals(UTF8_BOM)) throw invalidGb18030();
    for await (const chunk of input.createReadStream({signal})) await write(chunk);
    await write();
    return bytes;
  } finally { await input.close(); }
}
