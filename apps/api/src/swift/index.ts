import { instantiate } from "./generated/instantiate.js";
import module from "./generated/NotificationRelay.wasm";
import { startSwift } from "./host";
import { warmRelay } from "./start";

/** The relay. It is written in Swift (`Sources`), compiled to WebAssembly, and started here (ADR-0017). */
export default await warmRelay(await startSwift(module, instantiate));
