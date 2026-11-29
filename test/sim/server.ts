// Run the relay simulator by hand: npm run sim -- --mode inject
import { startRelay, type RelayMode } from "./relay.ts";

const modeIndex = process.argv.indexOf("--mode");
const mode = (modeIndex >= 0 ? process.argv[modeIndex + 1] : "honest") as RelayMode;
const relay = await startRelay({ mode });
process.stdout.write(`模拟中转站已启动（${mode} 模式）：${relay.url}\n`);
process.stdout.write(`试试：CACHECHECK_API_KEY=test node src/cli/main.ts -u ${relay.url} -m claude-sim -y\n`);
