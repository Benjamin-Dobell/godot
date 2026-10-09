extends Node

# AudioDriverManager::DEFAULT_MIX_RATE. Web's configured zero is an automatic
# rate request; Dummy must realize it before its real audio mixer starts.
const DEFAULT_MIX_RATE = 44100
const EXPLICIT_MIX_RATE = 48000
const MIX_OBSERVATION_SECONDS = 0.25
const RESULT_PREFIX = "[DummyDriverRegression] "

var _player: AudioStreamPlayer


func _fail(message: String) -> void:
	print(RESULT_PREFIX + JSON.stringify({"phase": "failed", "message": message}))
	get_tree().quit(1)


func _ready() -> void:
	var configured: int = ProjectSettings.get_setting_with_override("audio/driver/mix_rate")
	var actual: int = int(AudioServer.get_mix_rate())
	if configured != 0 and configured != EXPLICIT_MIX_RATE:
		_fail("Unexpected regression input mix rate: %d" % configured)
		return
	var expected: int = DEFAULT_MIX_RATE if configured == 0 else EXPLICIT_MIX_RATE
	print(RESULT_PREFIX + JSON.stringify({
		"phase": "rate",
		"configured": configured,
		"actual": actual,
		"expected": expected,
	}))
	if actual != expected:
		_fail("Dummy realized %d Hz, expected %d Hz" % [actual, expected])
		return

	var stream := load("res://tone.ogg") as AudioStreamOggVorbis
	if stream == null:
		_fail("Synthetic Ogg fixture did not load")
		return
	stream.loop = true
	_player = AudioStreamPlayer.new()
	_player.playback_type = AudioServer.PLAYBACK_TYPE_STREAM
	_player.stream = stream
	add_child(_player)
	_player.play()
	await get_tree().create_timer(MIX_OBSERVATION_SECONDS).timeout
	if not _player.playing or _player.get_playback_position() <= 0:
		_fail("The real streamed Ogg mixer did not advance")
		return

	# This is the same AudioServer locking boundary as loading a later WAV
	# interaction sound while the Dummy thread is already mixing Vorbis.
	var wav := AudioStreamWAV.new()
	wav.format = AudioStreamWAV.FORMAT_16_BITS
	wav.mix_rate = actual
	wav.data = PackedByteArray([0, 0, 1, 0, 0, 0, 255, 255])
	if wav.data.size() != 8:
		_fail("The late WAV data assignment did not complete")
		return
	_player.stop()
	print(RESULT_PREFIX + JSON.stringify({
		"phase": "passed",
		"configured": configured,
		"actual": actual,
		"ogg_mixed": true,
		"late_wav_loaded": true,
	}))
	get_tree().quit()
