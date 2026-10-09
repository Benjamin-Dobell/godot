# Dummy audio driver regression

This fixture uses the actual selected `Dummy` driver. It checks the resolved rate,
streams a synthetic Ogg through the real mixer, and then assigns WAV data across
the audio locking boundary that blocked the game.

The canonical project requests automatic rate `0`, including its Web override.
It must resolve to `AudioDriverManager::DEFAULT_MIX_RATE` (`44100`). A separately
authored copy with both rate settings changed to `48000` must retain `48000`.
Those settings are regression inputs; they do not alter a gameplay project.

The tone is generated from a deterministic 440 Hz sine, without external music:

```sh
ffmpeg -hide_banner -loglevel error -nostdin -n -fflags +bitexact \
  -f lavfi -i sine=frequency=440:sample_rate=44100 -t 1 -ac 2 \
  -c:a vorbis -strict experimental -flags +bitexact -map_metadata -1 \
  -serial_offset 0 tone.ogg
```

The fixture SHA256 is
`58867379d4c8db674ed9f0f4336bfdfa72aea5d8c77c41b36c5ff7499ad84d41`.

Use a fresh export and evidence directory for each case/template. The browser
runner needs the package.json of an existing installation of Puppeteer:

```sh
node prepare.mjs /absolute/artifact-parent /absolute/debug-template.zip /absolute/release-template.zip
GODOT=/absolute/V8/Godot /absolute/V8/Godot --headless --audio-driver Dummy \
  --path /absolute/prepared/case --export-debug "Web debug" /absolute/fresh/export/index.html
node verify.mjs /absolute/fresh/export /absolute/node/package.json /absolute/new/evidence
```

Use `--export-release "Web release"` for the release cases. Preparation copies
only authored fixture sources into fresh directories, with the two real rate
inputs and the supplied immutable templates. Normal Godot import/export creates
resource metadata; do not hand-edit it.

The runner passes `--audio-driver Dummy` to actual `Engine.startGame`, uses no
Debugger or Profiler, and preserves its explicit browser profile and evidence.
An old Web template with the zero-rate bug must report `phase=failed` and exit 1
for the automatic case. Fixed debug/release templates must pass both cases.

For native qualification, use a V8 candidate containing the fix:

```sh
GODOT=/Applications/Godot47.app/Contents/MacOS/Godot /absolute/candidate --headless --audio-driver Dummy --path /absolute/fixture
```

Do not use the engine doctest runner for this task: its startup erases test
directories. Do not remove fixture copies, imports, exports, or evidence.
