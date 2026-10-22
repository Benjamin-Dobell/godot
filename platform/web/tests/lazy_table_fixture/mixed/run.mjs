import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const [main, mode] = process.argv.slice(2);
const fixture = await require(main)({ noInitialRun: true });
try {
	fixture._fixture_run_main_case(Number(mode));
	fixture._fixture_run_worker_case(Number(mode));
	await setTimeout(30);
	console.log('MIXED_INTEGRATION_PASS');
} finally {
	fixture._fixture_stop();
}
