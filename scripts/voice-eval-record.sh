#!/usr/bin/env bash
# Records the VOX-1 dictation script (packages/orchestrator/src/voice/eval/script.json) with your
# microphone, one line at a time, as 16 kHz mono 16-bit WAVs: 01.wav … 20.wav.
#   scripts/voice-eval-record.sh            # your voice → eval/audio (the real AC1/AC2 fixture)
#   scripts/voice-eval-record.sh --synth    # macOS `say` instead (pipeline smoke only; not for AC1)
# Talk the way you would to a colleague: the "um"s and "no wait"s are the point.
# Needs ffmpeg (brew install ffmpeg). macOS asks once for microphone access for your terminal.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
script="$here/packages/orchestrator/src/voice/eval/script.json"
mode="${1:-}"
out="$here/packages/orchestrator/src/voice/eval/audio"
[[ "$mode" == "--synth" ]] && out="$out-synthetic"
mkdir -p "$out"
command -v ffmpeg >/dev/null || { echo "ffmpeg is needed: brew install ffmpeg" >&2; exit 1; }

node -e 'for (const u of require(process.argv[1]).utterances) console.log(`${u.id}\t${u.say}`)' "$script" |
while IFS=$'\t' read -r id say; do
  file="$out/$id.wav"
  if [[ "$mode" == "--synth" ]]; then
    say -o "$out/$id.aiff" "$say"
    ffmpeg -loglevel error -y -i "$out/$id.aiff" -ar 16000 -ac 1 -sample_fmt s16 "$file"
    rm "$out/$id.aiff"
    echo "$id ✓ (synthetic)"
    continue
  fi
  echo
  echo "[$id/20] Say:  $say"
  read -r -p "  Press Enter, talk, then press Enter again to stop… " </dev/tty
  ffmpeg -loglevel error -y -f avfoundation -i ":default" -ar 16000 -ac 1 -sample_fmt s16 "$file" </dev/null &
  pid=$!
  read -r </dev/tty
  kill -INT "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  echo "  saved $file"
done
echo
echo "Done: $out"
