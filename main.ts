// Pump.fun Paper Sprint (6h) entry: early-launch tiered paper-trading bot.
// Run by the grader as `node /bot/main.ts`; strategy in strategy.ts, the
// protocol shim vendored byte for byte from the kit's sdk/ts in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
