/**
 * The Python half of the resolver pool, kept as source text.
 *
 * It travels inside the server bundle, so a deploy needs no extra copy step
 * and there is no `.py` file to fall out of sync with the TypeScript that
 * drives it. The script is deliberately tiny: one JSON request per line in,
 * one JSON reply per line out, and the yt-dlp import happens once per process.
 *
 * Protocol:
 *   in   {"id": 1, "videoId": "dQw4w9WgXcQ"}
 *   out  {"ready": true, "version": "2026.10.26"}
 *   out  {"id": 1, "url": "https://…", "ext": "m4a"}
 *   out  {"id": 1, "error": "…"}
 */
export const RESOLVE_WORKER_SCRIPT = String.raw`
import json
import sys
import zipfile


def reply(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def main():
    if len(sys.argv) < 2:
        reply({"ready": False, "error": "usage: ytdlp-worker.py <path-to-yt-dlp>"})
        return 2

    binary = sys.argv[1]
    try:
        # The released yt-dlp is a zipapp with a shebang; importing straight out
        # of it skips the interpreter start and module graph on every resolve.
        if zipfile.is_zipfile(binary):
            sys.path.insert(0, binary)
        import yt_dlp
    except Exception as exc:
        reply({"ready": False, "error": "import failed: %s" % exc})
        return 2

    reply({"ready": True, "version": getattr(yt_dlp.version, "__version__", "unknown")})

    options = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
        "format": "bestaudio[ext=m4a]/bestaudio",
    }

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except Exception:
            continue
        request_id = request.get("id")
        video_id = request.get("videoId") or ""
        try:
            with yt_dlp.YoutubeDL(options) as ydl:
                info = ydl.extract_info(
                    "https://www.youtube.com/watch?v=%s" % video_id, download=False
                )
            reply({"id": request_id, "url": info.get("url") or "", "ext": info.get("ext") or ""})
        except Exception as exc:
            reply({"id": request_id, "error": str(exc)[:400]})
    return 0


if __name__ == "__main__":
    sys.exit(main())
`;
