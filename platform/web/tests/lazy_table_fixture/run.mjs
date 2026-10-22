import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const createFixture = require(process.argv[2]);
const fixture = await createFixture({ noInitialRun: true });
try {
	fixture._fixture_run_main();
	fixture._fixture_run_worker(1);
	// Worker completion returns to the pool on the main event loop. Allow that
	// message to run before creating the second C pthread in the same Worker.
	await setTimeout(30);
	fixture._fixture_run_worker(2);
	await setTimeout(30);
	fixture._fixture_finish_main();
	fixture._fixture_load_late();
	let expectedFailure;
	try {
		fixture._fixture_assert_debug_null();
	} catch (error) {
		expectedFailure = error;
	}
	assert(expectedFailure, 'a corrupt filled lazy slot must trigger the debug helper assertion');
	assert.match(String(expectedFailure), /lazy|table/i);
	console.log('LAZY_DEBUG_NULL_ASSERTION ' + String(expectedFailure));
	console.log('LAZY_INTEGRATION_PASS');
} finally {
	fixture._fixture_terminate_workers();
}
