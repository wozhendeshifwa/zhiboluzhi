import { writeFile } from "node:fs/promises";

const args = process.argv.slice(2);
const outputIndex = args.indexOf("-y");
if (outputIndex < 0 || !args[outputIndex + 1]) {
  process.stderr.write("fake slow ffmpeg: missing -y output\n");
  process.exit(9);
}
const qMarkerIndex = args.indexOf("--q-marker");
const qMarker = qMarkerIndex >= 0 ? args[qMarkerIndex + 1] : null;

await writeFile(args[outputIndex + 1], Buffer.from("INTERRUPTED_TS\n"));
if (process.env.FAKE_FFMPEG_PID_PATH) {
  await writeFile(process.env.FAKE_FFMPEG_PID_PATH, `${process.pid}\n`, "utf8");
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", async chunk => {
  if (!String(chunk).includes("q")) {
    return;
  }
  if (qMarker) {
    await writeFile(qMarker, "quit\n", "utf8");
  }
  process.exit(0);
});
process.stdin.resume();
setInterval(() => {}, 1000);
