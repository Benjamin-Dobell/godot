import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

class AudioNodeFixture {
	constructor() {
		this.gain = { value: 1 };
		this.outputs = new Set();
	}

	connect(destination) {
		this.outputs.add(destination);
		return destination;
	}

	disconnect() {
		this.outputs.clear();
	}
}

function loadAudioLibrary() {
	const context = createContext({
		autoAddDeps() {},
		mergeInto() {},
		LibraryManager: { library: {} },
	});
	const libraryPath = new URL("../js/libs/library_godot_audio.js", import.meta.url);
	runInContext(readFileSync(libraryPath, "utf8"), context, { filename: libraryPath.pathname });
	runInContext("globalThis.GodotAudio = _GodotAudio.$GodotAudio;", context);
	const audio = context.GodotAudio;
	audio.buses = [];
	audio.ctx = {
		destination: new AudioNodeFixture(),
		createGain: () => new AudioNodeFixture(),
	};
	return audio;
}

test("appending sample buses preserves native indices and the Master output", () => {
	const audio = loadAudioLibrary();
	audio.set_sample_bus_count(1);
	const master = audio.Bus.getBus(0);
	assert.equal(master.getSend(), null);
	assert.equal(master.getOutputNode().outputs.has(audio.ctx.destination), true);

	for (let index = 1; index <= 3; index++) {
		// AudioServer::add_bus normalizes an append to -1 and passes it to AudioDriverWeb.
		audio.add_sample_bus(-1);
		assert.equal(audio.Bus.getCount(), index + 1);
		assert.equal(audio.Bus.getBus(0), master);
		const added = audio.Bus.getBus(index);
		assert.notEqual(added, master);
		audio.set_sample_bus_send(index, 0);
		assert.equal(added.getSend(), master);
		assert.equal(added.getOutputNode().outputs.has(master.getInputNode()), true);
		assert.equal(master.getSend(), null);
		assert.equal(master.getOutputNode().outputs.has(audio.ctx.destination), true);
	}
});
