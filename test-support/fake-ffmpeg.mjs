import { appendFile, writeFile } from "node:fs/promises";

const args = process.argv.slice(2);
if (
  process.env.FAKE_FFMPEG_FAIL_SUBSTRING &&
  args.some(arg => String(arg).includes(process.env.FAKE_FFMPEG_FAIL_SUBSTRING))
) {
  process.stderr.write("fake ffmpeg: requested failure\n");
  process.exit(7);
}

const outputIndex = args.indexOf("-y");
if (outputIndex < 0 || !args[outputIndex + 1]) {
  process.stderr.write("fake ffmpeg: missing -y output\n");
  process.exit(9);
}

await writeFile(args[outputIndex + 1], Buffer.from("FAKE_MPEG_TS\n"));
if (process.env.FAKE_FFMPEG_LOG) {
  await appendFile(
    process.env.FAKE_FFMPEG_LOG,
    `${JSON.stringify({ args })}\n`,
    "utf8"
  );
}
