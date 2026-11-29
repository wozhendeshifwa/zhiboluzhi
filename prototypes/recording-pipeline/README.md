# Recording pipeline prototype

This prototype validates the narrow pipeline decision without pretending that
the real Bilibili room is live:

1. Generate two deterministic H.264/AAC FLV streams with FFmpeg.
2. Serve each stream over local HTTP.
3. Record both targets concurrently with FFmpeg stream copy into MPEG-TS
   fragments, which are safer than partially written MP4 files if the process
   exits unexpectedly.
4. Simulate one reconnect per session by recording a second fragment.
5. Merge each session without re-encoding and remux to MP4.
6. Verify container, streams, duration and a full decode pass.
7. Confirm successful work directories are cleaned.
8. Feed an invalid fragment through the same path and confirm two failed
   attempts leave the recovery files and state intact.

Install FFmpeg 9.1 (for example, `winget install Gyan.FFmpeg`) and run:

```powershell
npm run prototype:pipeline
```

The command creates a unique directory under the OS temp directory and prints
the final MP4 paths plus the retained corrupt-session path. It does not write to
the production `D:\直播录制` tree.

The real target remains `https://live.bilibili.com/59907`. A successful
synthetic run does not count as native live-stream acceptance.
